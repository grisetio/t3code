/**
 * Picks the thread a `sudo` belongs to from the process chain the PAM module
 * reports. This only decides where a prompt is shown: the chain comes from
 * the same uid as every agent, and the phone's signature is what authorizes.
 */
import type { ProviderProcess } from "@t3tools/shared/ProviderProcesses";
import type { NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";

import type { Hello } from "./protocol.ts";

/** An unfinished run, and the node its cards hang from. */
export interface LiveRunIdentity {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
}

export interface LiveRun extends LiveRunIdentity {
  /** This run's command items, newest first. */
  readonly commands: ReadonlyArray<{
    readonly id: TurnItemId;
    readonly text: string;
    readonly explanation: string | null;
    /**
     * Epoch millis when the tool call returned; null while it runs. A
     * background command (Claude's `run_in_background`) returns before its
     * shell reaches sudo.
     */
    readonly finishedAt: number | null;
  }>;
  /**
   * The provider reports background work for this thread. Claude's background
   * commands keep running after their call finished, so any sudo could be theirs.
   */
  readonly backgroundWork: boolean;
}

/** A sudo the server spawned itself, such as the setup test or a helper call. */
export interface ServerSudo {
  readonly argv: ReadonlyArray<string>;
  readonly explanation: string;
}

export type Attribution =
  | { readonly type: "not_mine" }
  | {
      readonly type: "mine";
      readonly run: LiveRun | null;
      readonly explanation: string | null;
      /** The matched tool call's command line. */
      readonly command?: string;
      /**
       * The tool call whose own text runs this sudo, so clients can show the two as one row.
       * Unset when only a wrapper or script matched, or when several calls could be it.
       */
      readonly commandItemId?: TurnItemId;
      /** The driver of the provider process the sudo runs under, when one is registered. */
      readonly driver?: string;
      /** Set when the sudo is one this server spawned. */
      readonly serverSudo?: ServerSudo;
    };

const NOT_MINE: Attribution = { type: "not_mine" };

/**
 * Quoting differs between the text an agent's tool reports and the argv the
 * kernel holds (`zsh -lc 'sudo x'`, `bash -c '… eval '\''sudo x'\'' …'`), so
 * both sides compare as whitespace-separated tokens with quotes removed.
 */
function tokens(text: string): ReadonlyArray<string> {
  return text
    .replace(/['"\\]/g, "")
    .split(/\s+/)
    .filter(Boolean);
}

function containsSequence(haystack: ReadonlyArray<string>, needle: ReadonlyArray<string>) {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start + needle.length <= haystack.length; start++) {
    if (needle.every((token, index) => haystack[start + index] === token)) return true;
  }
  return false;
}

const sameTokens = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((token, index) => token === right[index]);

const basename = (path: string | undefined) => path?.split("/").at(-1);

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/**
 * The scripts a `sh -c` process runs: its command string and each `eval '…'` word in it
 * (Claude's wrapper). A finished call needs one of them to be its whole text, since a token
 * search would find a call like `pwd` or `true` inside any Claude wrapper.
 */
function shellScripts(argv: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> {
  if (!SHELLS.has(basename(argv[0])?.replace(/^-/, "") ?? "")) return [];
  const index = argv.findIndex((arg, position) => position > 0 && !arg.startsWith("-"));
  if (index === -1 || !argv.slice(1, index).some((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg))) {
    return [];
  }
  const script = argv[index]!;
  const evaluated = [...script.matchAll(/\beval\s+('(?:[^']|'\\'')*')/g)].map((match) => match[1]!);
  return [script, ...evaluated].map(tokens);
}

// A finished call stands in only for a sudo that follows it closely, so a
// later background sudo can't borrow an old call's text and reason.
const FINISHED_CALL_WINDOW_MS = 2_000;
// sudo options that take the next argument as their value.
const SUDO_VALUE_OPTIONS = new Set([
  "-C",
  "-D",
  "-R",
  "-T",
  "-U",
  "-g",
  "-h",
  "-p",
  "-r",
  "-t",
  "-u",
]);

/** The program sudo runs, or null for `sudo -s`, `sudo -i` and the like. */
export function sudoProgram(argv: ReadonlyArray<string>): string | null {
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") return basename(argv[index + 1]) ?? null;
    if (SUDO_VALUE_OPTIONS.has(arg)) index++;
    else if (!arg.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
      return basename(arg) ?? null;
    }
  }
  return null;
}

const memoize = <A, B>(compute: (input: A) => B) => {
  const results = new Map<A, B>();
  return (input: A): B => {
    const known = results.get(input);
    if (known !== undefined) return known;
    const result = compute(input);
    results.set(input, result);
    return result;
  };
};

/** argv[0] is whatever the spawner passed, a bare name or a resolved path. */
const sameArgv = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length &&
  basename(left[0]) === basename(right[0]) &&
  left.every((value, index) => index === 0 || value === right[index]);

interface ProcessIdentity {
  readonly pid: number;
  readonly startTime: number | null;
}

interface ChainInput {
  readonly hello: Pick<Hello, "argv" | "chain">;
  readonly server: ProcessIdentity;
  /** On Linux, `ProcessLauncher` spawns commands through a helper worker below the server. */
  readonly launcher?: ProcessIdentity | null;
  readonly serverSudos: ReadonlyArray<ServerSudo>;
}

interface AttributionInput extends ChainInput {
  /** Epoch millis when the sudo asked. */
  readonly now: number;
  readonly liveRuns: ReadonlyArray<LiveRun>;
  readonly providerProcesses: ReadonlyArray<ProviderProcess>;
}

const isProcessAt =
  (entry: Hello["chain"][number]) =>
  (process: ProcessIdentity): boolean =>
    process.pid === entry.pid &&
    (process.startTime === null || process.startTime === entry.startTime);

/**
 * What the process chain says before any live run is read. A sudo outside this server, or one the
 * server spawned itself, is settled: no live run changes it. Anything else could be a call's.
 */
export function classifyChain(
  input: ChainInput,
):
  | { readonly type: "settled"; readonly attribution: Attribution }
  | { readonly type: "open"; readonly belowServer: Hello["chain"] } {
  const { hello, server } = input;
  const serverIndex = hello.chain.findIndex((entry) => isProcessAt(entry)(server));
  // Everything an agent runs descends from this server.
  if (serverIndex === -1) return { type: "settled", attribution: NOT_MINE };
  const rawBelowServer = hello.chain.slice(0, serverIndex);
  const launcher = input.launcher ?? null;
  const directChild = rawBelowServer.at(-1);
  const belowServer =
    launcher !== null && directChild !== undefined && isProcessAt(directChild)(launcher)
      ? rawBelowServer.slice(0, -1)
      : rawBelowServer;
  if (belowServer.length > 0) return { type: "open", belowServer };
  const own = input.serverSudos.find((sudo) => sameArgv(sudo.argv, hello.argv));
  return {
    type: "settled",
    attribution:
      own === undefined
        ? NOT_MINE
        : { type: "mine", run: null, explanation: own.explanation, serverSudo: own },
  };
}

export function attribute(input: AttributionInput): Attribution {
  const found = attributeThread(input);
  if (found.type === "not_mine" || found.serverSudo !== undefined) return found;
  // Every agent sudo reaches here only through a provider process or a matched tool call; the
  // nearest registered process names the agent even when no thread could be told apart.
  const driver = input.hello.chain
    .map((entry) => input.providerProcesses.find(isProcessAt(entry)))
    .find((process) => process !== undefined)?.driver;
  return driver == null ? found : { ...found, driver };
}

function attributeThread(input: AttributionInput): Attribution {
  const chain = classifyChain(input);
  if (chain.type === "settled") return chain.attribution;
  const { hello } = input;
  const { belowServer } = chain;

  // A shell execs its last command, so a lone `sudo …` has no shell above it:
  // sudo's own argv is matched inside the command text, and an ancestor's argv
  // (the shell) must contain the command text.
  const levels = [hello.argv, ...belowServer.map((entry) => entry.argv)];
  type Command = LiveRun["commands"][number];
  type Level = { readonly level: number; readonly argv: ReadonlyArray<string> };
  // Every call is compared with every level, so each argv and each text is split once.
  const argvTokens = memoize((argv: ReadonlyArray<string>) => tokens(argv.join(" ")));
  const argvScripts = memoize(shellScripts);
  const textTokens = memoize(tokens);
  const runsCall = ({ level, argv }: Level, command: Command) => {
    const processTokens = argvTokens(argv);
    const commandTokens = textTokens(command.text);
    return level === 0
      ? containsSequence(commandTokens, processTokens)
      : containsSequence(processTokens, commandTokens);
  };
  // The nearest level whose matches all belong to one thread.
  const matchOneThread = (keep: (at: Level, command: Command) => boolean) => {
    for (const [level, argv] of levels.entries()) {
      if (argv === null) continue;
      const matches = input.liveRuns.flatMap((run) =>
        run.commands
          .filter((command) => keep({ level, argv }, command))
          .map((command) => ({ run, command })),
      );
      const first = matches[0];
      if (
        first !== undefined &&
        matches.every((match) => match.run.threadId === first.run.threadId)
      )
        return { level, matches, first };
    }
    return null;
  };
  const credit = (found: NonNullable<ReturnType<typeof matchOneThread>>): Attribution => {
    const { level, matches, first } = found;
    const explained = matches.find((match) => match.command.explanation !== null) ?? first;
    return {
      type: "mine",
      run: first.run,
      explanation: explained.command.explanation,
      command: explained.command.text,
      ...(level === 0 && matches.length === 1 ? { commandItemId: first.command.id } : {}),
    };
  };

  const running = matchOneThread(
    (at, command) => command.finishedAt === null && runsCall(at, command),
  );
  if (running !== null) return credit(running);
  // Finished calls only after every level missed, so an old `sudo x` item
  // can't take the place of the running script that runs it.
  const program = sudoProgram(hello.argv);
  const recent = matchOneThread(
    (at, command) =>
      command.finishedAt !== null &&
      input.now - command.finishedAt <= FINISHED_CALL_WINDOW_MS &&
      program !== null &&
      command.text.split(/[\s;&|()<>'"`\\]+/).some((word) => basename(word) === program) &&
      runsCall(at, command),
  );
  // A shell still running a finished call's text is that call's background
  // work, however long ago the call returned, so it outranks a recent call.
  const background = matchOneThread(
    ({ level, argv }, command) =>
      level > 0 &&
      command.finishedAt !== null &&
      argvScripts(argv).some((script) => sameTokens(script, textTokens(command.text))),
  );
  if (background !== null) {
    const newest = background.matches.reduce((left, right) =>
      (right.command.finishedAt ?? 0) > (left.command.finishedAt ?? 0) ? right : left,
    );
    // The recent rule found the same call through its own text, which links it.
    if (recent?.matches.length === 1 && recent.first.command.id === newest.command.id) {
      return credit(recent);
    }
    return {
      type: "mine",
      run: newest.run,
      explanation: newest.command.explanation,
      command: newest.command.text,
    };
  }
  if (recent !== null) return credit(recent);

  const providerProcessAt = (entry: (typeof belowServer)[number]) =>
    input.providerProcesses.find(isProcessAt(entry));
  for (const entry of belowServer) {
    const process = providerProcessAt(entry);
    if (process === undefined) continue;
    if (process.threadId === null) break;
    const run = input.liveRuns.find((candidate) => candidate.threadId === process.threadId);
    // A background command outlives the run that started it, so no live run is still the agent's.
    if (run === undefined) return { type: "mine", run: null, explanation: null };
    // A script between the call and sudo can hide the call's text from every
    // level. The thread's only running call is still the one that ran it,
    // unless background work could have; guessing could show the wrong reason.
    const running = run.commands.filter((command) => command.finishedAt === null);
    const only = running.length === 1 && !run.backgroundWork ? running[0] : undefined;
    return only === undefined
      ? { type: "mine", run, explanation: null }
      : { type: "mine", run, explanation: only.explanation, command: only.text };
  }

  // The server's integrated terminal and its other children are not agents.
  const child = belowServer.at(-1);
  return child !== undefined && providerProcessAt(child) !== undefined
    ? { type: "mine", run: null, explanation: null }
    : NOT_MINE;
}
