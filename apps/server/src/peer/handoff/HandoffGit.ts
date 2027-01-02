// oxlint-disable effecttsgo/node-builtin-import -- Effect's Digest takes a whole file at once; a bundle is hashed as it is read.
import type { WorktreeSubmodules, RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  MAX_HANDOFF_SUBAGENT_BRANCHES,
  DelegatedCheckoutPackMetadata,
  type DelegatedCheckoutSyncMode,
  HandoffMirrorBundleRef,
} from "@t3tools/contracts/orchestratorMcp";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectFileBackedSetting } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { branchNameFromHeadRef } from "../../vcs/gitRefs.ts";
import { EXCLUDE_NUL_FILES, isNulFileFailure } from "../../vcs/gitNulFiles.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { isSafeAutoCloneUrl, withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { removeLinkedWorktree } from "../../vcs/worktreeRemoval.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { MAX_DIRECT_HANDOFF_BUNDLE_BYTES } from "@t3tools/contracts/assets";
import type { OrchestrationV2DelegatedFrom } from "@t3tools/contracts/orchestrationV2";
import type { HandoffGitMirror } from "../../config.ts";
import * as NodeCrypto from "node:crypto";
import * as Duration from "effect/Duration";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

/** What an upload carries on any route and to any peer, so the most a pack holds unless told more. */
export const MAX_HANDOFF_BUNDLE_BYTES = 50 * 1024 * 1024;
/** The mirror refuses a push whose pack is over 256 MiB, and the pack is a little more than the bundle. */
export const MAX_MIRROR_BUNDLE_BYTES = 240 * 1024 * 1024;

const MIRROR_REMOTE = "t3-handoff-mirror";
const MIRROR_BUNDLE_PATH = "bundle.git";
const MIRROR_REQUEST_TIMEOUT_MS = 15_000;
/** A transfer that stalls ends well before this, by `http.lowSpeedTime`. */
const MIRROR_TRANSFER_TIMEOUT_MS = 30 * 60_000;
/** How a mirror that did not answer is tried again; tests need not wait. */
export const MirrorRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/handoff/HandoffGit/MirrorRetrySchedule",
  { defaultValue: () => Schedule.exponential(Duration.seconds(1)) },
);

/** For each submodule, so a repository with many of them still arrives. */
const SUBMODULE_CHECKOUT_TIMEOUT_MS = 120_000;
const MAX_SUBMODULE_DEPTH = 16;

const LFS_POINTER_MAX_BYTES = 1024;
// 250 SHA-256 ids are about 16,000 characters, well under Windows' 32,767-character command line.
const LFS_GREP_BATCH = 250;

const isLfsPointer = (blob: string) =>
  /(?:^|\n)version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\r?(?:\n|$)/.test(blob) &&
  /(?:^|\n)oid sha256:[0-9a-f]{64}\r?(?:\n|$)/.test(blob) &&
  /(?:^|\n)size [0-9]+\r?(?:\n|$)/.test(blob);

const NON_INTERACTIVE_ENV: NodeJS.ProcessEnv = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};

const isTimeoutError = Schema.is(VcsProcessTimeoutError);

/** The work a thread hands off: its branch tip and the working tree on top of it. */
export interface HandoffPackage {
  /** The git bundle: commits not on any remote, plus the snapshot commit. */
  readonly bundlePath: string;
  readonly bundleBytes: number;
  /** The branch the work is on, or null for a detached checkout. */
  readonly branch: string | null;
  /** The branch tip. The thread's committed work ends here. */
  readonly tip: string;
  /** A commit on top of `tip` holding the working tree, untracked files included. */
  readonly snapshot: string;
  /** The remote commit the bundle builds on, for a peer to fetch when it lacks it. */
  readonly baseRemoteUrl: string | null;
  /** Whether the work holds Git LFS pointers; the files they stand for come from the remote. */
  readonly lfs: boolean;
  /** The other checkouts asked for, in order: what the bundle holds of each. */
  readonly extras: ReadonlyArray<HandoffExtra>;
}

/**
 * Another checkout's work in the same bundle. `commit` is its branch tip, or a commit on top
 * holding its uncommitted work; null when it has nothing the remote or the thread lacks, or
 * `left` says why it stays behind.
 */
export interface HandoffExtra {
  readonly branch: string;
  readonly cwd?: string;
  readonly commit: string | null;
  readonly uncommitted: boolean;
  /** Work outside the main thread's history that the peer can fetch from the remote. */
  readonly pushedCommit?: string;
  readonly separateIndex?: boolean;
  readonly lfs?: boolean;
  readonly left?: string;
}

/** Branches a move makes there for work that came from a subagent's own checkout. */
export const MOVED_BRANCH_PREFIX = "t3code/moved/";

/** `cwd` has no commit to hand off. */
export class HandoffNotARepositoryError extends Schema.TaggedError<HandoffNotARepositoryError>()(
  "HandoffNotARepositoryError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `${this.cwd} is not a git checkout with a commit.`;
  }
}

/** The unpushed work is more than the way to the other machine carries. */
export class HandoffTooLargeError extends Schema.TaggedError<HandoffTooLargeError>()(
  "HandoffTooLargeError",
  { bundleBytes: Schema.Number, maxBundleBytes: Schema.Number },
) {
  override get message(): string {
    return `The unpushed work is ${Math.ceil(this.bundleBytes / 1024 / 1024)} MiB, over the ${this.maxBundleBytes / 1024 / 1024} MiB a handoff to that machine carries. Push the branch, then hand off again.`;
  }
}

/**
 * The Git mirror could not carry a bundle. Git's own output names the mirror's address, so it is
 * read for the reason and then dropped.
 */
export class HandoffMirrorError extends Schema.TaggedError<HandoffMirrorError>()(
  "HandoffMirrorError",
  {
    step: Schema.String,
    repoSlug: Schema.String,
    reason: Schema.Literals([
      "unauthorized",
      "not-found",
      "too-large",
      "rejected",
      "untrusted",
      "missing",
      "mismatch",
      "timed-out",
      "unavailable",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unauthorized":
        return `The handoff Git mirror refused this machine's token for ${this.repoSlug}. The token needs read and write access.`;
      case "not-found":
        return `The handoff Git mirror has no repository named ${this.repoSlug}.`;
      case "too-large":
        return "The handoff Git mirror refused the work as too large. Push the branch, then hand off again.";
      case "rejected":
        return `The handoff Git mirror refused to change the handoff's ref in ${this.repoSlug}.`;
      case "untrusted":
        return "This machine does not trust the handoff Git mirror's TLS certificate.";
      case "missing":
        return `The handoff Git mirror here does not hold this work in ${this.repoSlug}. Check that both machines use the same mirror, then hand off again.`;
      case "mismatch":
        return "The work on the handoff Git mirror is not what the other machine sent. Hand off again.";
      case "timed-out":
        return "The handoff Git mirror took too long. Check that it is running, then hand off again.";
      case "unavailable":
        return "The handoff Git mirror did not answer. Check that it is running and reachable, then hand off again.";
    }
  }
}

/** The checkout here lacks the commits the bundle builds on, even after fetching. */
export class HandoffMissingBaseError extends Schema.TaggedError<HandoffMissingBaseError>()(
  "HandoffMissingBaseError",
  {},
) {
  override get message(): string {
    return "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again.";
  }
}

/** A carried subagent branch is checked out in another worktree here, at another commit. */
export class HandoffBranchCheckedOutError extends Schema.TaggedError<HandoffBranchCheckedOutError>()(
  "HandoffBranchCheckedOutError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.`;
  }
}

/** The branch here has commits the handed-off work lacks. */
export class HandoffBranchDivergedError extends Schema.TaggedError<HandoffBranchDivergedError>()(
  "HandoffBranchDivergedError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} here has commits the handed-off work lacks. Reconcile the branches, then hand off again.`;
  }
}

/**
 * A git step failed, or left something other than what the handoff needs.
 * `step` says which; the git failure, when there is one, is the cause.
 */
export class HandoffGitStepError extends Schema.TaggedError<HandoffGitStepError>()(
  "HandoffGitStepError",
  {
    step: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? `git ${this.step} failed.`;
  }
}

export type HandoffGitError =
  | HandoffNotARepositoryError
  | HandoffTooLargeError
  | HandoffMirrorError
  | HandoffMissingBaseError
  | HandoffBranchCheckedOutError
  | HandoffBranchDivergedError
  | HandoffGitStepError;

/**
 * Moves a thread's git work as one bundle: commits no remote has, plus a snapshot commit of
 * the working tree. Applying it touches only the checkout it creates, moves an existing
 * branch only forward, and undoes what it did when a step fails.
 */
export class HandoffGit extends Context.Service<
  HandoffGit,
  {
    readonly packDelegatedCheckout: (input: {
      readonly cwd: string;
      readonly mode: DelegatedCheckoutSyncMode;
      readonly outDir: string;
      readonly maxBundleBytes?: number;
    }) => Effect.Effect<
      {
        readonly bundlePath: string;
        readonly checkout: Omit<
          DelegatedCheckoutPackMetadata,
          "bundleAttachmentId" | "mirrorBundle"
        >;
      },
      HandoffGitError
    >;
    readonly applyDelegatedCheckout: (input: {
      readonly repoRoot: string;
      readonly worktreesRoot: string;
      readonly checkoutId: string;
      readonly bundlePath: string;
      readonly checkout: DelegatedCheckoutPackMetadata;
      readonly fenced: boolean;
      readonly submodules?: WorktreeSubmodules | null;
    }) => Effect.Effect<
      { readonly worktreePath: string; readonly gitDirName: string },
      HandoffGitError
    >;
    readonly removeDelegatedCheckout: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly checkoutId: string;
      readonly gitDirName: string | null;
      readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
    }) => Effect.Effect<void, HandoffGitError>;
    /** Whether `cwd` is a git checkout with a commit, which `pack` needs. */
    readonly canPack: (cwd: string) => Effect.Effect<boolean>;
    /**
     * The remote `pack` builds the bundle on, with its address as configured, so commits it
     * has are left out: the peer must get the repository from exactly this address. Null when
     * none applies and the bundle carries all.
     */
    readonly baseRemote: (
      cwd: string,
    ) => Effect.Effect<{ readonly name: string; readonly url: string } | null, HandoffGitError>;
    /**
     * Packages `cwd`'s branch and working tree into a bundle in `outDir`. Refuses when a
     * separate repository among `trackedFolders` has uncommitted changes the bundle leaves behind.
     */
    readonly pack: (input: {
      readonly cwd: string;
      readonly handoffId: string;
      readonly outDir: string;
      readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
      /** A new subagent checkout, or a branch carried by a previous move. */
      readonly extras?: ReadonlyArray<Pick<HandoffExtra, "branch" | "cwd">>;
      /** What the way to the other machine carries. Extras that do not fit are left behind. */
      readonly maxBundleBytes?: number;
    }) => Effect.Effect<HandoffPackage, HandoffGitError>;
    /** Whether the mirror serves this repository to this machine's token. */
    readonly mirrorServes: (
      mirror: HandoffGitMirror,
      repoSlug: string,
    ) => Effect.Effect<boolean, HandoffGitError>;
    /** Puts a bundle on the mirror under `ref`, replacing what an earlier attempt left there. */
    readonly sendToMirror: (input: {
      readonly mirror: HandoffGitMirror;
      readonly bundle: HandoffMirrorBundleRef;
      readonly bundlePath: string;
    }) => Effect.Effect<{ readonly sha256: string; readonly sizeBytes: number }, HandoffGitError>;
    /** Writes the bundle under `ref` into `outDir` and returns its path once its size and hash match. */
    readonly fetchFromMirror: (input: {
      readonly mirror: HandoffGitMirror;
      readonly bundle: HandoffMirrorBundleRef;
      readonly sha256: string;
      readonly sizeBytes: number;
      readonly outDir: string;
    }) => Effect.Effect<string, HandoffGitError>;
    /** Removes exactly `ref` from the mirror. One already gone is no failure. */
    readonly deleteFromMirror: (input: {
      readonly mirror: HandoffGitMirror;
      readonly bundle: HandoffMirrorBundleRef;
    }) => Effect.Effect<void, HandoffGitError>;
    /**
     * Applies a package in `repoRoot`: a new worktree at `worktreePath` on its
     * branch, with the working tree as it was. Nothing is left behind on failure.
     * The returned path has the move's id appended when `worktreePath` was taken.
     */
    readonly apply: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly handoffId: string;
      readonly bundlePath: string;
      readonly branch: string | null;
      readonly tip: string;
      readonly snapshot: string;
      /** Project's saved worktreeSubmodules setting; null falls back to repoRoot's HEAD:t3.json. */
      readonly submodules?: WorktreeSubmodules | null | undefined;
      /** True when the move arrived over a non-full-access peer link. */
      readonly fenced?: boolean | undefined;
      /** Commits the bundle also holds, each to become a new branch here. */
      readonly extras?:
        | ReadonlyArray<{ readonly branch: string; readonly commit: string }>
        | undefined;
    }) => Effect.Effect<
      /** `undo` takes the checkout and the branch change back out, for a caller that fails later. */
      {
        readonly worktreePath: string;
        readonly branch: string | null;
        readonly undo: Effect.Effect<void>;
      },
      HandoffGitError
    >;
  }
>()("t3/peer/handoff/HandoffGit") {}

export const delegatedWorktreeName = (id: string) => `delegated-${id}`;

const isCheckout = Schema.is(DelegatedCheckoutPackMetadata);
const isRepoSlug = Schema.is(HandoffMirrorBundleRef.fields.repoSlug);

/** The name the mirror serves a repository under, or undefined when it cannot have one. */
export const mirrorRepoSlug = (repositoryKey: string) =>
  repositoryKey.split("/").slice(-1).find(isRepoSlug);

/** The one ref a thread's move uses, so both machines derive it instead of trusting the other. */
export const threadMirrorRef = (handoffId: string) => `refs/handoff/thread/${handoffId}/bundle`;

/**
 * The one ref a delegated checkout uses. It is named by its content, not by the launch's request
 * id: that id is rewritten on the way there. Each pack writes a fresh id into its bundle, so two
 * launches never share a ref, even from one commit.
 */
export const delegatedMirrorRef = (
  from: Pick<OrchestrationV2DelegatedFrom, "environmentId" | "threadId">,
  bundleSha256: string,
) =>
  `refs/handoff/delegated/${NodeCrypto.createHash("sha256")
    .update(JSON.stringify([from.environmentId, from.threadId, bundleSha256]))
    .digest("hex")
    .slice(0, 32)}/bundle`;

/**
 * Whether a bundle another machine names is this operation's, in a repository this checkout is of.
 * A fork's two machines may name it by either of its repositories.
 */
export const isMirrorBundleOf = (
  bundle: HandoffMirrorBundleRef,
  identity: RepositoryIdentity | null,
  ref: string,
) =>
  bundle.ref === ref &&
  identity !== null &&
  [identity.canonicalKey, identity.origin?.canonicalKey].some(
    (key) => key !== undefined && mirrorRepoSlug(key) === bundle.repoSlug,
  );

/** Git reports an HTTP refusal only in its message. */
const mirrorFailureReason = (stderr: string): HandoffMirrorError["reason"] => {
  if (
    /\b(?:returned error:|HTTP) 40[13]\b|could not read (?:Username|Password)|Authentication failed/.test(
      stderr,
    )
  )
    return "unauthorized";
  if (/\breturned error: 404\b|\brepository '[^']*' not found/.test(stderr)) return "not-found";
  if (/\b(?:returned error:|HTTP) 413\b|pack exceeds maximum allowed size/.test(stderr))
    return "too-large";
  if (
    /\bSSL certificate problem|certificate verification failed|certificate subject name/.test(
      stderr,
    )
  )
    return "untrusted";
  if (/couldn't find remote ref/.test(stderr)) return "missing";
  if (/\[remote rejected\]/.test(stderr)) return "rejected";
  return "unavailable";
};

const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
};

interface SubmoduleDeclaration {
  readonly name: string;
  readonly path: string;
  readonly url: string | null;
  readonly updateNone?: boolean;
  readonly invalidReason?: string;
}

interface PlannedSubmodule {
  readonly name: string;
  readonly path: string;
  readonly sha: string;
  readonly url: string;
  readonly trustedParent: boolean;
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const isGitMetadataSegment = (segment: string): boolean =>
  segment.replace(/[. ]+$/, "").toLowerCase() === ".git";

const normalizeSubmodulePath = (raw: string): string | null => {
  if (raw === "" || raw.startsWith("/") || raw.includes("\\") || CONTROL_CHARS.test(raw)) {
    return null;
  }
  const segments: Array<string> = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." || isGitMetadataSegment(segment)) return null;
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
};

const isSafeSubmoduleName = (name: string): boolean =>
  name !== "" &&
  !CONTROL_CHARS.test(name) &&
  !name.includes("\\") &&
  !name.startsWith("/") &&
  !name.endsWith("/") &&
  !name
    .split("/")
    .some(
      (segment) =>
        segment === "" || segment === "." || segment === ".." || isGitMetadataSegment(segment),
    );

const pathsOverlapCaseInsensitive = (a: string, b: string): boolean => {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la === lb || la.startsWith(`${lb}/`) || lb.startsWith(`${la}/`);
};

const escapesDirectory = (relativePath: string, sep: string, isAbsolute: boolean): boolean =>
  relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute;

const findSubmoduleOverlap = (
  submodules: ReadonlyArray<PlannedSubmodule>,
  parentPrefix: string,
): string | null => {
  const display = (subPath: string) =>
    parentPrefix === "" ? subPath : `${parentPrefix}/${subPath}`;
  for (let i = 0; i < submodules.length; i++) {
    const left = submodules[i]!;
    for (let j = i + 1; j < submodules.length; j++) {
      const right = submodules[j]!;
      if (pathsOverlapCaseInsensitive(left.name, right.name)) {
        return `Submodules ${display(left.path)} and ${display(right.path)} have overlapping Git metadata names (${left.name} and ${right.name}).`;
      }
      if (pathsOverlapCaseInsensitive(left.path, right.path)) {
        return `Submodules ${display(left.path)} and ${display(right.path)} have overlapping checkout paths.`;
      }
    }
  }
  return null;
};

const isSafeSubmoduleUrl = (url: string): boolean =>
  url !== "" && !url.startsWith("-") && !CONTROL_CHARS.test(url);

const isRelativeSubmoduleUrl = (rawUrl: string): boolean =>
  rawUrl.startsWith("./") || rawUrl.startsWith("../");

const resolveRelativeSubmoduleUrl = (
  baseUrl: string | null,
  rawUrl: string,
  pathService: Path.Path,
  repoRoot?: string,
): string | null => {
  if (!isRelativeSubmoduleUrl(rawUrl)) {
    return rawUrl;
  }
  if (baseUrl === null) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(baseUrl)) {
    try {
      const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
      return new URL(rawUrl, base).toString();
    } catch {
      return null;
    }
  }
  if (/^[^/\\]+:/.test(baseUrl) && !/^[a-zA-Z]:[/\\]/.test(baseUrl)) {
    const colon = baseUrl.indexOf(":");
    const hostPrefix = baseUrl.slice(0, colon + 1);
    const repoPath = baseUrl.slice(colon + 1);
    const absolute = repoPath.startsWith("/");
    const segments = repoPath.split("/").filter((segment) => segment !== "" && segment !== ".");
    for (const segment of rawUrl.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (segments.pop() === undefined && !absolute) return null;
      } else {
        segments.push(segment);
      }
    }
    if (absolute) return `${hostPrefix}/${segments.join("/")}`;
    return segments.length === 0 ? null : `${hostPrefix}${segments.join("/")}`;
  }
  const resolvedBase = repoRoot !== undefined ? pathService.resolve(repoRoot, baseUrl) : baseUrl;
  return pathService.resolve(resolvedBase, rawUrl);
};

const gitSubcommand = (args: ReadonlyArray<string>): string => {
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "-c" || args[index] === "--git-dir") {
      index++;
      continue;
    }
    if (args[index] === "--no-optional-locks") continue;
    return args[index] ?? "git";
  }
  return "git";
};

// If an inherited GIT_CONFIG_COUNT is malformed, gitConfigEnv drops entries; NO_HOOKS_ARGS keeps
// core.hooksPath=/dev/null enforced on argv and dropped submodule URLs fail closed.
const withGitConfigs = (
  baseEnv: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of entries) {
    Object.assign(env, VcsProcess.gitConfigEnv({ ...process.env, ...env }, key, value, platform));
  }
  return env;
};

const handoffRef = (handoffId: string, name: string) => `refs/t3code/handoff/${handoffId}/${name}`;

/**
 * The checkout holds what another machine sent, and a repository can keep its hooks in the
 * working tree (a relative `core.hooksPath`), so no hook may run on it.
 */
const NO_HOOKS_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false"];

/** A bundle is compressed already, and large enough to be streamed instead of held in memory. */
const MIRROR_STORAGE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.compression", "0"],
  ["core.bigFileThreshold", "1m"],
  ["fetch.unpackLimit", "1"],
  ["core.autocrlf", "false"],
  ["core.attributesFile", "/dev/null"],
];

const SUBMODULE_PROBE_BRANCH = "t3-handoff-init";

/** Git 2.55+ event-level switches that shut off hooks even from unseen conditional includes. */
const HOOK_EVENT_DISABLES: ReadonlyArray<readonly [string, string]> = [
  ["hook.post-checkout.enabled", "false"],
  ["hook.reference-transaction.enabled", "false"],
  ["hook.post-merge.enabled", "false"],
  ["hook.post-rewrite.enabled", "false"],
  ["hook.post-index-change.enabled", "false"],
];

const make = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mirrorRetrySchedule = yield* MirrorRetrySchedule;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  // Per-repository claim lock: serializes branch updates and worktree creation per repo,
  // while network submodule clones run outside it on the already-claimed worktree. Each
  // repository's `worktree remove` acts only on its own worktrees.
  const repoLocks = yield* KeyedLock.make<string>();
  // Held while a move picks and claims its folder. One for all repos: projects with the same name
  // share a parent folder, and a symlink or letter case can spell one folder in two ways.
  const folderLock = yield* Semaphore.make(1);

  const git = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly stdin?: string;
      readonly allowNonZeroExit?: boolean;
      readonly onStdoutChunk?: (chunk: Uint8Array) => void;
      readonly timeoutMs?: number;
      readonly outputMode?: "error" | "truncate";
      readonly classifyFailure?: VcsProcess.VcsProcessInput["classifyFailure"];
    } = {},
  ) =>
    processes
      .run({
        operation: "HandoffGit",
        command: "git",
        cwd,
        args,
        timeoutMs: options.timeoutMs ?? 120_000,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options.onStdoutChunk === undefined ? {} : { onStdoutChunk: options.onStdoutChunk }),
        ...(options.outputMode === undefined ? {} : { outputMode: options.outputMode }),
        ...(options.classifyFailure === undefined
          ? {}
          : { classifyFailure: options.classifyFailure }),
        ...(options.allowNonZeroExit === undefined
          ? {}
          : { allowNonZeroExit: options.allowNonZeroExit }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGitStepError({
              step: gitSubcommand(args),
              cause,
            }),
        ),
        // The caller sees only the step; git's own reason goes to the log.
        Effect.tapError((error) =>
          Effect.logWarning("handoff-git.step-failed", { step: error.step, cause: error.cause }),
        ),
      );

  const out = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args).pipe(Effect.map((result) => result.stdout.trim()));

  const outPath = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args).pipe(Effect.map((result) => result.stdout.replace(/\r?\n$/, "")));

  const ok = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args, { allowNonZeroExit: true }).pipe(Effect.map((result) => result.exitCode === 0));

  const streamNullRecords = (
    cwd: string,
    args: ReadonlyArray<string>,
    onRecord: (record: string) => void,
    {
      separator = "\0",
      ...options
    }: { readonly env?: NodeJS.ProcessEnv; readonly separator?: string } = {},
  ) =>
    Effect.suspend(() => {
      const decoder = new TextDecoder("utf-8");
      let partial = "";
      return git(cwd, args, {
        ...options,
        onStdoutChunk: (chunk) => {
          const text = partial + decoder.decode(chunk, { stream: true });
          const parts = text.split(separator);
          partial = parts.pop() ?? "";
          for (const part of parts) {
            if (part !== "") onRecord(part);
          }
        },
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const tail = partial + decoder.decode();
            if (tail !== "") onRecord(tail);
          }),
        ),
      );
    });

  const listTreeGitlinks = (repoRoot: string, tree: string) =>
    Effect.suspend(() => {
      const gitlinks = new Map<string, string>();
      return streamNullRecords(repoRoot, ["ls-tree", "-r", "-z", "--full-tree", tree], (entry) => {
        if (!entry.startsWith("160000 ")) return;
        const tab = entry.indexOf("\t");
        if (tab === -1) return;
        const sha = entry.slice(0, tab).split(" ")[2];
        const entryPath = entry.slice(tab + 1);
        if (sha && entryPath) gitlinks.set(entryPath, sha);
      }).pipe(Effect.as(gitlinks));
    });

  const listIndexGitlinks = (repoRoot: string, env: NodeJS.ProcessEnv) =>
    Effect.suspend(() => {
      const staged = new Map<string, string>();
      const unmerged = new Set<string>();
      const unmergedFiles = new Set<string>();
      const skipped: Array<string> = [];
      let flagged = false;
      return streamNullRecords(
        repoRoot,
        ["ls-files", "-v", "--stage", "-z", "--full-name"],
        (record) => {
          // A copied index must not let assume-unchanged or skip-worktree hide edits.
          const entry = record.slice(2);
          const tab = entry.indexOf("\t");
          if (record[0] === "S" && !entry.includes("\ufffd")) skipped.push(entry.slice(tab + 1));
          else if (record[0] !== "H") flagged = true;
          if (tab === -1) return;
          const header = entry.slice(0, tab).split(" ");
          const sha = header[1];
          const stage = header[2];
          const entryPath = entry.slice(tab + 1);
          if (!sha || !entryPath) return;
          if (header[0] !== "160000") {
            if (stage !== "0") unmergedFiles.add(entryPath);
            return;
          }
          if (stage !== "0") unmerged.add(entryPath);
          else staged.set(entryPath, sha);
        },
        { env },
      ).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (flagged || skipped.length === 0) return flagged;
            // Paths the sparse rules leave out are absent by design, so they hide nothing. The
            // rules stay on disk once sparse checkout is off, and check-rules still reads them.
            const sparse = ["config", "--bool", "--default", "false", "core.sparseCheckout"];
            if ((yield* out(repoRoot, sparse)) !== "true") return true;
            const included = yield* git(repoRoot, ["sparse-checkout", "check-rules", "-z"], {
              env,
              stdin: `${skipped.join("\0")}\0`,
              outputMode: "truncate",
              allowNonZeroExit: true,
            });
            // Git before 2.41 has no check-rules.
            return included.exitCode !== 0 || included.stdout !== "";
          }).pipe(Effect.orElseSucceed(() => true)),
        ),
        Effect.map((flagged) => ({
          staged,
          unmerged: [...unmerged].sort(),
          unmergedFiles: [...unmergedFiles].sort(),
          flagged,
        })),
      );
    });

  const readGitmodules = Effect.fn("HandoffGit.readGitmodules")(function* (
    repoRoot: string,
    rev: string,
  ) {
    const entry = yield* git(repoRoot, ["ls-tree", "-z", "--full-tree", rev, "--", ".gitmodules"], {
      outputMode: "error",
    });
    if (entry.stdout === "") {
      return new Map<string, SubmoduleDeclaration>();
    }
    // Reject symlinked or non-blob .gitmodules.
    if (!entry.stdout.startsWith("100644 blob ") && !entry.stdout.startsWith("100755 blob ")) {
      return yield* new HandoffGitStepError({
        step: "config",
        detail: ".gitmodules must be a regular file.",
      });
    }
    const listed = yield* git(
      repoRoot,
      [
        "config",
        "--null",
        "--blob",
        `${rev}:.gitmodules`,
        "--get-regexp",
        "^submodule\\..*\\.(path|url|update)$",
      ],
      { allowNonZeroExit: true, outputMode: "error" },
    );
    if (listed.exitCode === 1 && listed.stdout === "") {
      return new Map<string, SubmoduleDeclaration>();
    }
    if (listed.exitCode !== 0) {
      return yield* new HandoffGitStepError({
        step: "config",
        detail: "Could not read .gitmodules.",
      });
    }
    const byName = new Map<string, { path?: string; url?: string; update?: string }>();
    for (const record of listed.stdout.split("\0")) {
      if (record === "") continue;
      const newline = record.indexOf("\n");
      if (newline === -1) continue;
      const match = /^submodule\.(.+)\.(path|url|update)$/.exec(record.slice(0, newline));
      if (match === null) continue;
      const [, name, field] = match;
      if (name === undefined || field === undefined) continue;
      const current = byName.get(name) ?? {};
      const value = record.slice(newline + 1);
      if (field === "path") current.path = value;
      else if (field === "url") current.url = value;
      else current.update = value;
      byName.set(name, current);
    }
    const byPath = new Map<string, SubmoduleDeclaration>();
    for (const [name, entryData] of byName) {
      if (entryData.path === undefined) continue;
      const normalized = normalizeSubmodulePath(entryData.path);
      if (normalized === null) {
        return yield* new HandoffGitStepError({
          step: "config",
          detail: `Submodule ${name} has an invalid path in .gitmodules.`,
        });
      }
      if (byPath.has(normalized)) {
        byPath.set(normalized, {
          name,
          path: normalized,
          url: null,
          invalidReason: `Submodule ${normalized} is declared more than once in .gitmodules.`,
        });
        continue;
      }
      if (!isSafeSubmoduleName(name)) {
        byPath.set(normalized, {
          name,
          path: normalized,
          url: null,
          invalidReason: `Submodule ${normalized} has an invalid name in .gitmodules.`,
        });
        continue;
      }
      if (entryData.url === undefined || !isSafeSubmoduleUrl(entryData.url)) {
        byPath.set(normalized, {
          name,
          path: normalized,
          url: null,
          invalidReason: `Submodule ${normalized} in .gitmodules is missing a valid URL.`,
        });
        continue;
      }
      byPath.set(normalized, {
        name,
        path: normalized,
        url: entryData.url,
        updateNone: entryData.update === "none",
      });
    }
    return byPath;
  });

  const requireValidDeclaration = (
    decl: SubmoduleDeclaration,
    displayPath: string,
  ): Effect.Effect<{ readonly name: string; readonly url: string }, HandoffGitStepError> =>
    decl.invalidReason !== undefined || decl.url === null
      ? Effect.fail(
          new HandoffGitStepError({
            step: "submodule",
            detail:
              decl.invalidReason ??
              `Submodule ${displayPath} in .gitmodules is missing a valid URL.`,
          }),
        )
      : Effect.succeed({ name: decl.name, url: decl.url });

  const resolveDeclaredUrl = (
    baseUrl: string | null,
    rawUrl: string,
    displayPath: string,
    repoRoot?: string,
  ): Effect.Effect<string, HandoffGitStepError> => {
    if (isRelativeSubmoduleUrl(rawUrl) && baseUrl === null) {
      return Effect.fail(
        new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule ${displayPath} uses a relative URL, but this repository has no remote configured.`,
        }),
      );
    }
    const resolved = resolveRelativeSubmoduleUrl(baseUrl, rawUrl, path, repoRoot);
    if (resolved === null || !isSafeSubmoduleUrl(resolved)) {
      return Effect.fail(
        new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule ${displayPath} has an invalid URL.`,
        }),
      );
    }
    return Effect.succeed(resolved);
  };

  const readConfiguredHookDisables = Effect.fn("HandoffGit.readConfiguredHookDisables")(function* (
    cwd: string,
    options?: {
      readonly gitDir?: string;
      readonly extraConfig?: ReadonlyArray<readonly [string, string]>;
    },
  ) {
    const listed = yield* git(
      cwd,
      [
        ...(options?.gitDir === undefined ? [] : ["--git-dir", options.gitDir]),
        ...(options?.extraConfig ?? []).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
        "config",
        "--null",
        "--get-regexp",
        "^hook\\..+\\.(command|event|enabled)$",
      ],
      { env: { GIT_CONFIG: undefined }, allowNonZeroExit: true, outputMode: "error" },
    );
    if (listed.exitCode === 1 && listed.stdout === "") {
      return [] as ReadonlyArray<readonly [string, string]>;
    }
    if (listed.exitCode !== 0) {
      return yield* new HandoffGitStepError({
        step: "config",
        detail: "Could not read Git hook configuration.",
      });
    }
    const names = new Set<string>();
    for (const record of listed.stdout.split("\0")) {
      if (record === "") continue;
      const newline = record.indexOf("\n");
      const key = newline === -1 ? record : record.slice(0, newline);
      const match = /^hook\.(.+)\.(command|event|enabled)$/.exec(key);
      if (match === null || match[1] === undefined) {
        return yield* new HandoffGitStepError({
          step: "config",
          detail: "Could not read Git hook configuration.",
        });
      }
      names.add(match[1]);
    }
    return [...names].map((name) => [`hook.${name}.enabled`, "false"] as const);
  });

  // Probe the submodule's future gitdir and remote URL before `clone --no-checkout` so
  // gitdir:/hasconfig: includeIf hooks are suppressed during clone; after clone we re-read
  // the real submodule config (including its actual default branch) before checkout.
  const readSubmoduleHookDisables = Effect.fn("HandoffGit.readSubmoduleHookDisables")(function* (
    parentDir: string,
    parentGitDir: string,
    subName: string,
    subUrl: string,
  ) {
    const segments = ["modules", ...subName.split("/")];
    let probePath = parentGitDir;
    let createdRoot: string | null = null;
    for (const segment of segments) {
      probePath = path.join(probePath, segment);
      if (
        createdRoot === null &&
        !(yield* fileSystem.exists(probePath).pipe(Effect.orElseSucceed(() => true)))
      ) {
        createdRoot = probePath;
      }
    }
    const readFromProbe = readConfiguredHookDisables(parentDir, {
      gitDir: probePath,
      extraConfig: [["remote.origin.url", subUrl]],
    });
    if (createdRoot === null) {
      return yield* readFromProbe;
    }
    const cleanupRoot = createdRoot;
    return yield* Effect.gen(function* () {
      yield* fileSystem
        .makeDirectory(path.join(probePath, "objects"), { recursive: true })
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "config", cause })));
      yield* fileSystem
        .makeDirectory(path.join(probePath, "refs"), { recursive: true })
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "config", cause })));
      yield* fileSystem
        .writeFileString(
          path.join(probePath, "HEAD"),
          `ref: refs/heads/${SUBMODULE_PROBE_BRANCH}\n`,
        )
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "config", cause })));
      return yield* readFromProbe;
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(cleanupRoot, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });

  /**
   * The blobs in `trees` that are Git LFS pointers. Pointer files are under 1024 bytes (the
   * spec's limit, and git-lfs's own cutoff), so only blobs that small are read: grepping the
   * whole tree costs seconds of CPU and gigabytes of memory on a repository with large binaries.
   */
  const lfsPointerBlobs = Effect.fn("HandoffGit.lfsPointerBlobs")(function* (
    repoRoot: string,
    trees: ReadonlyArray<string>,
    blobCache?: Map<string, boolean>,
  ) {
    const pointers = new Set<string>();
    const uncached = new Map<string, number>();
    for (const tree of new Set(trees)) {
      yield* streamNullRecords(
        repoRoot,
        ["ls-tree", "-r", "-l", "-z", "--full-tree", tree],
        (entry) => {
          const tab = entry.indexOf("\t");
          if (tab === -1) return;
          const [, type, oid, size] = entry.slice(0, tab).split(/ +/);
          if (type !== "blob" || oid === undefined || Number(size) >= LFS_POINTER_MAX_BYTES) return;
          const cached = blobCache?.get(oid);
          if (cached === true) {
            pointers.add(oid);
          } else if (cached === undefined) {
            uncached.set(oid, Number(size));
          }
        },
      );
    }
    if (uncached.size === 0) return pointers;

    // cat-file exits 0 even when it reports a blob missing, so check every reply, in input
    // order, against the id and size ls-tree gave.
    const entries = uncached.entries();
    let expected = entries.next();
    let partial = "";
    let invalid = false;
    yield* git(repoRoot, ["cat-file", "--batch", "--buffer"], {
      stdin: [...uncached.keys()].join("\n") + "\n",
      onStdoutChunk: (chunk) => {
        if (invalid) return;
        // Latin-1 keeps one character per byte, including across chunk boundaries.
        const data = partial + Buffer.from(chunk).toString("latin1");
        let offset = 0;
        while (offset < data.length) {
          if (expected.done) {
            invalid = true;
            return;
          }
          const [oid, size] = expected.value;
          const header = `${oid} blob ${size}\n`;
          const start = offset + header.length;
          const end = start + size;
          if (end >= data.length) break;
          if (!data.startsWith(header, offset) || data[end] !== "\n") {
            invalid = true;
            return;
          }
          if (isLfsPointer(data.slice(start, end))) pointers.add(oid);
          offset = end + 1;
          expected = entries.next();
        }
        partial = data.slice(offset);
      },
    });
    if (invalid || !expected.done) {
      return yield* new HandoffGitStepError({
        step: "cat-file",
        detail: "The checkout could not be checked for Git LFS files.",
      });
    }
    if (blobCache) {
      for (const oid of uncached.keys()) blobCache.set(oid, pointers.has(oid));
    }
    return pointers;
  });

  /** A submodule is cloned there under its own LFS settings, which a move does not vet. */
  const requireNoLfsPointers = (repoRoot: string, tree: string) =>
    lfsPointerBlobs(repoRoot, [tree]).pipe(
      Effect.flatMap((pointers) =>
        pointers.size === 0
          ? Effect.void
          : Effect.fail(
              new HandoffGitStepError({
                step: "lfs",
                detail: "Thread moves do not support Git LFS files inside submodules.",
              }),
            ),
      ),
    );

  const revList = Effect.fn("HandoffGit.revList")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    take: (oid: string) => void,
  ) {
    let partial = "";
    yield* git(cwd, ["rev-list", ...args], {
      onStdoutChunk: (chunk) => {
        const lines = (partial + Buffer.from(chunk).toString("ascii")).split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) take(line.trim());
      },
    });
    if (partial !== "") take(partial.trim());
  });

  const requireLfsOnRemote = Effect.fn("HandoffGit.requireLfsOnRemote")(function* (
    topLevel: string,
    tip: string,
    remote: string | null,
    trees: ReadonlyArray<string>,
    checkout?: { readonly index: string; readonly working: string },
    lfsCache?: Map<string, boolean>,
  ) {
    const pointers = yield* lfsPointerBlobs(topLevel, trees, lfsCache);
    if (pointers.size === 0) return false;

    // Pull hydrates the index. An unstaged rename would recreate the old path and leave
    // the new one as a pointer. Compare paths as well as blobs, even for a copy.
    let unstaged = false;
    if (checkout && checkout.index !== checkout.working) {
      let header = true;
      yield* streamNullRecords(
        topLevel,
        [
          "diff-tree",
          "-r",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          "-z",
          checkout.index,
          checkout.working,
        ],
        (record) => {
          if (header) {
            const [, , before = "", after = ""] = record.split(" ");
            if (before !== after && (pointers.has(before) || pointers.has(after))) unstaged = true;
          }
          header = !header;
        },
      );
    }
    if (remote !== null) {
      const bases: string[] = [];
      let pushed = true;
      yield* revList(topLevel, ["--boundary", tip, "--not", `--remotes=${remote}`], (line) => {
        pushed = false;
        if (line.startsWith("-")) bases.push(line.slice(1));
      });
      if (pushed) bases.push(tip);
      for (const base of bases) {
        if (pointers.size === 0) break;
        yield* streamNullRecords(
          topLevel,
          ["ls-tree", "-r", "-z", "--full-tree", "--format=%(objectname)", base],
          (blob) => pointers.delete(blob),
        );
      }
      // A restored file can be absent from every boundary tree but still in remote history.
      if (pointers.size > 0) {
        yield* revList(topLevel, ["--objects", "--no-object-names", `--remotes=${remote}`], (oid) =>
          pointers.delete(oid),
        );
      }
    }
    if (pointers.size > 0) {
      return yield* new HandoffGitStepError({
        step: "lfs",
        detail:
          "Git LFS files changed here are not on the remote yet. Commit and push them, then move again.",
      });
    }
    if (unstaged) {
      return yield* new HandoffGitStepError({
        step: "lfs",
        detail:
          "Stage the changes to Git LFS files before moving, so git lfs pull preserves the same files there.",
      });
    }
    return true;
  });

  const hasNonEmptyDirectory = (dir: string) =>
    fileSystem.readDirectory(dir).pipe(
      Effect.map((entries) => entries.length > 0),
      Effect.catch((error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(false) : Effect.succeed(true),
      ),
    );

  const verifyTreeGitlinks: (input: {
    readonly dir: string;
    readonly gitlinks: ReadonlyMap<string, string>;
    readonly declaredByPath: ReadonlyMap<string, SubmoduleDeclaration>;
    readonly tipGitlinks: ReadonlyMap<string, string> | null;
    readonly parentPrefix: string;
    readonly depth: number;
  }) => Effect.Effect<void, HandoffGitError> = Effect.fn("HandoffGit.verifyTreeGitlinks")(
    function* ({ dir, gitlinks, declaredByPath, tipGitlinks, parentPrefix, depth }) {
      for (const [subPath, sha] of gitlinks) {
        const subDir = path.join(dir, ...subPath.split("/"));
        const displayPath = parentPrefix === "" ? subPath : `${parentPrefix}/${subPath}`;
        const hasGit = yield* fileSystem
          .exists(path.join(subDir, ".git"))
          .pipe(Effect.orElseSucceed(() => true));
        const decl = declaredByPath.get(subPath);
        if (decl === undefined) {
          if (hasGit || (tipGitlinks !== null && tipGitlinks.get(subPath) !== sha)) {
            return yield* new HandoffGitStepError({
              step: "submodule",
              detail: `${displayPath} is an embedded git repository without a .gitmodules entry. Remove it or add it as a submodule, then move again.`,
            });
          }
        } else {
          yield* requireValidDeclaration(decl, displayPath);
          if (hasGit) {
            yield* verifyCleanSubmodule(
              subDir,
              displayPath,
              parentPrefix === "" ? sha : null,
              depth,
            );
            continue;
          }
        }
        if (yield* hasNonEmptyDirectory(subDir)) {
          return yield* new HandoffGitStepError({
            step: "status",
            detail: `Submodule ${displayPath} is not initialized but contains files that would be left behind. Remove or move them, then move again.`,
          });
        }
      }
    },
  );

  const verifyCleanSubmodule: (
    dir: string,
    displayPath: string,
    expectedSha: string | null,
    depth: number,
  ) => Effect.Effect<void, HandoffGitError> = Effect.fn("HandoffGit.verifyCleanSubmodule")(
    function* (dir, displayPath, expectedSha, depth) {
      if (depth > MAX_SUBMODULE_DEPTH) {
        return yield* new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule nesting at ${displayPath} is too deep to move.`,
        });
      }
      if (expectedSha !== null) {
        const head = yield* git(dir, ["rev-parse", "--verify", "HEAD"], {
          allowNonZeroExit: true,
        });
        if (head.exitCode !== 0 || head.stdout.trim() !== expectedSha) {
          return yield* new HandoffGitStepError({
            step: "status",
            detail: `Submodule ${displayPath} changed while preparing the move. Try moving again.`,
          });
        }
      }
      yield* requireNoLfsPointers(dir, "HEAD");
      const nestedGitlinks = yield* listTreeGitlinks(dir, "HEAD");
      if (nestedGitlinks.size > 0) {
        const nestedDeclared = yield* readGitmodules(dir, "HEAD");
        yield* verifyTreeGitlinks({
          dir,
          gitlinks: nestedGitlinks,
          declaredByPath: nestedDeclared,
          tipGitlinks: null,
          parentPrefix: displayPath,
          depth: depth + 1,
        });
      }
      const status = yield* git(
        dir,
        [
          "--no-optional-locks",
          "-c",
          // A stash header is not a change in the working tree.
          "status.showStash=false",
          "status",
          "--porcelain=v2",
          "-z",
          "--ignore-submodules=none",
          "--untracked-files=normal",
        ],
        { env: { GIT_OPTIONAL_LOCKS: "0" } },
      );
      if (status.stdout !== "" || status.stdoutTruncated) {
        return yield* new HandoffGitStepError({
          step: "status",
          detail: `Submodule ${displayPath} has uncommitted changes. Commit and push them in the submodule, then move again.`,
        });
      }
      // Require remote-tracking evidence for both full and shallow clones (excluding local
      // tags) so Skip/Top-level moves cannot record a source-only submodule commit.
      const unpushed = yield* git(dir, ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"], {
        allowNonZeroExit: true,
      });
      if (unpushed.exitCode !== 0 || unpushed.stdout.trim() !== "") {
        const headSha = expectedSha ?? (yield* out(dir, ["rev-parse", "--verify", "HEAD"]));
        return yield* new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule ${displayPath} is at commit ${headSha.slice(0, 12)}, which is not on any remote tracking branch. Push the submodule commits (or fetch/unshallow its remote branches), then move again.`,
        });
      }
    },
  );

  const requireCleanTrackedRepository = Effect.fn("HandoffGit.requireCleanTrackedRepository")(
    function* (folder: { readonly path: string; readonly name: string }, packedTopLevel: string) {
      const present = yield* fileSystem
        .exists(folder.path)
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "status", cause })));
      if (!present) return;
      const topLevel = yield* git(folder.path, ["rev-parse", "--show-toplevel"], {
        allowNonZeroExit: true,
      });
      if (topLevel.exitCode !== 0) return;
      if (topLevel.stdout.replace(/\r?\n$/, "") === packedTopLevel) return;
      const status = yield* git(
        folder.path,
        [
          "--no-optional-locks",
          "-c",
          // A stash header is not a change in the working tree.
          "status.showStash=false",
          "status",
          "--porcelain=v2",
          "-z",
          "--ignore-submodules=none",
          "--untracked-files=normal",
        ],
        { env: { GIT_OPTIONAL_LOCKS: "0" }, outputMode: "truncate" },
      );
      if (status.stdout !== "" || status.stdoutTruncated) {
        return yield* new HandoffGitStepError({
          step: "status",
          detail: `Tracked repository ${folder.name} has uncommitted changes that a move would leave behind. Commit and push them there, then move again.`,
        });
      }
    },
  );

  const noHooksEnvFor = (topLevel: string) =>
    readConfiguredHookDisables(topLevel).pipe(
      Effect.map((disables) =>
        withGitConfigs(
          {},
          [["core.hooksPath", "/dev/null"], ...HOOK_EVENT_DISABLES, ...disables],
          hostPlatform,
        ),
      ),
    );

  /**
   * `topLevel`'s working tree as a commit on top of `tip`, in a private index so the user's
   * staging is untouched. Ignored files stay behind unless the index tracks them.
   */
  const snapshotWorkingTree = Effect.fn("HandoffGit.snapshotWorkingTree")(function* (input: {
    readonly topLevel: string;
    readonly tip: string;
    readonly indexPath: string;
    readonly message: string;
    readonly extra?: boolean;
    readonly env: NodeJS.ProcessEnv;
  }) {
    const { topLevel, tip, indexPath } = input;
    const forceAddedPathsFile = `${indexPath}-force-added`;
    return yield* Effect.gen(function* () {
      // Split-index writes to the private index can expire the shared index the real one still needs.
      const env = withGitConfigs(
        { ...input.env, GIT_INDEX_FILE: indexPath, ...IDENTITY },
        [
          ["core.splitIndex", "false"],
          ["splitIndex.sharedIndexExpire", "never"],
        ],
        hostPlatform,
      );
      const tipTree = yield* out(topLevel, ["rev-parse", `${tip}^{tree}`]);
      const userIndex = yield* outPath(topLevel, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ]);
      let indexTree = tipTree;
      const stat = yield* fileSystem.stat(userIndex).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
        Effect.mapError((cause) => new HandoffGitStepError({ step: "index", cause })),
      );
      yield* (
        stat
          ? fileSystem.copyFile(userIndex, indexPath)
          : fileSystem.remove(indexPath, { force: true })
      ).pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "index", cause })));
      const indexGitlinks = yield* listIndexGitlinks(topLevel, env);
      if (indexGitlinks.unmerged.length > 0) {
        return yield* new HandoffGitStepError({
          step: "status",
          detail: `Submodule ${indexGitlinks.unmerged.join(", ")} has merge conflicts. Resolve them, then move again.`,
        });
      }
      if (indexGitlinks.unmergedFiles.length > 0) {
        return yield* new HandoffGitStepError({
          step: "status",
          detail: `Resolve the merge conflicts in ${indexGitlinks.unmergedFiles.join(", ")}, then move again.`,
        });
      }
      const forceAdded: Array<string> = [];
      yield* streamNullRecords(
        topLevel,
        ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard", "--full-name"],
        (entry) => forceAdded.push(entry),
        { env },
      );
      if (stat) {
        const written = yield* git(topLevel, [...NO_HOOKS_ARGS, "write-tree"], {
          env,
          allowNonZeroExit: true,
        });
        if (written.exitCode === 0) indexTree = written.stdout.trim();
        else if (input.extra)
          return yield* new HandoffGitStepError({
            step: "write-tree",
            detail: "Its staged changes could not be read.",
          });
      }
      const mtime = stat && Option.getOrUndefined(stat.mtime);
      if (mtime && !indexGitlinks.flagged) {
        // Keep unchanged entries' stat cache so add need not clean every large LFS asset.
        // Preserve Git's racy-file check even if copying or read-tree advanced the timestamp.
        yield* git(topLevel, [...NO_HOOKS_ARGS, "read-tree", "--reset", tip], { env });
        const seconds = (mtime.getTime() - 1) / 1000;
        yield* fileSystem
          .utimes(indexPath, seconds, seconds)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "index", cause })));
      } else {
        yield* git(topLevel, [...NO_HOOKS_ARGS, "read-tree", tip], { env });
      }
      if (indexTree !== tipTree) {
        // With core.filemode=false, add takes executable bits from the index, not the disk.
        const preserveModes =
          (yield* out(topLevel, ["config", "--bool", "--default", "true", "core.filemode"])) ===
          "false";
        const entries: string[] = [];
        const removed = new Map<string, string>();
        // Git's quoting keeps path bytes that are not valid UTF-8, which decoding -z output loses.
        yield* streamNullRecords(
          topLevel,
          [
            "-c",
            "core.quotePath=true",
            "diff-tree",
            "-r",
            "--raw",
            "--no-renames",
            "--no-abbrev",
            ...(preserveModes ? [] : ["--diff-filter=D"]),
            tipTree,
            indexTree,
          ],
          (record) => {
            const tab = record.indexOf("\t");
            const [before, mode, , oid] = record.slice(0, tab).split(" ");
            const entry = `${mode} ${oid}${record.slice(tab)}\n`;
            const executableChanged = (before === ":100755") !== (mode === "100755");
            // Gitlinks stay for the three-way submodule check below.
            if (mode === "000000") {
              if (before !== ":160000") removed.set(record.slice(tab + 1), entry);
            } else if (executableChanged && (mode === "100644" || mode === "100755")) {
              entries.push(entry);
            }
          },
          { separator: "\n" },
        );
        if (removed.size > 0) {
          // add --all honors ignore rules only for untracked paths, so reapply these deletions.
          // Files that are not ignored keep their entry, and with it their executable bit.
          yield* streamNullRecords(
            topLevel,
            [
              "-c",
              "core.quotePath=true",
              "ls-files",
              "--cached",
              "--ignored",
              "--exclude-standard",
              "--full-name",
            ],
            (ignored) => {
              const entry = removed.get(ignored);
              if (entry !== undefined) entries.push(entry);
            },
            { env, separator: "\n" },
          );
        }
        if (entries.length > 0) {
          yield* git(topLevel, [...NO_HOOKS_ARGS, "update-index", "--replace", "--index-info"], {
            env,
            stdin: entries.join(""),
          });
        }
      }
      // `:/` is the whole working tree, wherever in it the thread's checkout sits.
      const addAll = [...NO_HOOKS_ARGS, "add", "--all", "--", ":/"];
      let nulFile = false;
      yield* git(topLevel, addAll, {
        env,
        classifyFailure: (stderr) => {
          nulFile = isNulFileFailure(stderr, hostPlatform);
          return null;
        },
      }).pipe(
        Effect.catchIf(
          () => nulFile,
          () => git(topLevel, [...addAll, EXCLUDE_NUL_FILES], { env }),
        ),
      );
      // `add --all` skips ignored paths that HEAD lacks, even when the user force-added them.
      const onDisk = yield* Effect.filter(forceAdded, (entry) =>
        Effect.gen(function* () {
          // Git accepts a symlink as the leaf but rejects paths through one.
          let parent = topLevel;
          for (const segment of entry.split("/").slice(0, -1)) {
            parent = path.join(parent, segment);
            if ((yield* fileSystem.lstat(parent)).type !== "Directory") return false;
          }
          // A directory now at a force-added path would pull in every ignored file beneath it.
          return (yield* fileSystem.lstat(path.join(topLevel, entry))).type !== "Directory";
        }).pipe(Effect.orElseSucceed(() => false)),
      );
      if (onDisk.length > 0) {
        yield* fileSystem
          .writeFileString(forceAddedPathsFile, `${onDisk.join("\0")}\0`)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "add", cause })));
        yield* git(
          topLevel,
          [
            ...NO_HOOKS_ARGS,
            "add",
            "--force",
            `--pathspec-from-file=${forceAddedPathsFile}`,
            "--pathspec-file-nul",
          ],
          { env: { ...env, GIT_LITERAL_PATHSPECS: "1" } },
        );
      }
      const tree = (yield* git(topLevel, [...NO_HOOKS_ARGS, "write-tree"], { env })).stdout.trim();
      const snapshotGitlinks = yield* listTreeGitlinks(topLevel, tree);
      const tipGitlinks =
        snapshotGitlinks.size > 0 || indexGitlinks.staged.size > 0
          ? yield* listTreeGitlinks(topLevel, tip)
          : new Map<string, string>();
      // Three-way check: reject staged gitlink changes (including removals) that the working-tree
      // snapshot did not capture, while keeping ordinary unstaged pin bumps and deletions allowed.
      const allGitlinkPaths = new Set([
        ...tipGitlinks.keys(),
        ...indexGitlinks.staged.keys(),
        ...snapshotGitlinks.keys(),
      ]);
      for (const subPath of allGitlinkPaths) {
        const tipSha = tipGitlinks.get(subPath);
        const stagedSha = indexGitlinks.staged.get(subPath);
        const snapshotSha = snapshotGitlinks.get(subPath);
        if (stagedSha !== tipSha && stagedSha !== snapshotSha) {
          if (stagedSha === undefined) {
            return yield* new HandoffGitStepError({
              step: "status",
              detail: `Submodule ${subPath} is staged for removal while its directory remains. Remove the directory or commit the removal, then move again.`,
            });
          }
          return yield* new HandoffGitStepError({
            step: "status",
            detail: `Submodule ${subPath} has a staged commit change that differs from its working tree. Commit it or update the submodule checkout, then move again.`,
          });
        }
      }
      if (snapshotGitlinks.size > 0) {
        const declaredByPath = yield* readGitmodules(topLevel, tree);
        yield* verifyTreeGitlinks({
          dir: topLevel,
          gitlinks: snapshotGitlinks,
          declaredByPath,
          tipGitlinks,
          parentPrefix: "",
          depth: 0,
        });
      }
      const commitTree = (treeId: string, parent: string, message: string) =>
        git(topLevel, [...NO_HOOKS_ARGS, "commit-tree", treeId, "-p", parent, "-m", message], {
          env,
        }).pipe(Effect.map((result) => result.stdout.trim()));
      // The main checkout restores its index separately. On a branch, a distinct staged
      // version lives in the commit immediately before the working tree.
      const staged =
        indexTree === tipTree || (input.extra && indexTree === tree)
          ? null
          : yield* commitTree(indexTree, tip, "T3 Code handoff index");
      const uncommitted = tree !== tipTree || staged !== null;
      const snapshot =
        input.extra && !uncommitted
          ? tip
          : yield* commitTree(tree, input.extra ? (staged ?? tip) : tip, input.message);
      return { snapshot, staged, uncommitted, tipTree, indexTree, tree };
    }).pipe(
      Effect.ensuring(
        Effect.forEach([indexPath, `${indexPath}.lock`, forceAddedPathsFile], (file) =>
          fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );
  });

  const commonDirOf = (topLevel: string) =>
    outPath(topLevel, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

  /** What another checkout adds to the bundle: nothing when the remote or the thread has it. */
  const packExtra = Effect.fn("HandoffGit.packExtra")(function* (
    main: {
      readonly topLevel: string;
      readonly repository: string;
      readonly snapshot: string;
      readonly remote: string | null;
      readonly lfsCache: Map<string, boolean>;
    },
    extra: Pick<HandoffExtra, "branch" | "cwd">,
    indexName: string,
  ) {
    const nothing: HandoffExtra = { ...extra, commit: null, uncommitted: false };
    const { cwd, branch } = extra;
    if (cwd === undefined) {
      const ref = `refs/heads/${branch}`;
      const found = yield* git(main.topLevel, ["rev-parse", "--verify", "--quiet", ref], {
        allowNonZeroExit: true,
      });
      if (found.exitCode !== 0) return { ...nothing, left: "The branch no longer exists here." };
      const commit = found.stdout.trim();
      const lfs = yield* requireLfsOnRemote(
        main.topLevel,
        commit,
        main.remote,
        [commit],
        undefined,
        main.lfsCache,
      );
      return { ...nothing, commit, lfs };
    }
    if (
      !(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => false))) ||
      !(yield* ok(cwd, ["rev-parse", "--verify", "HEAD"]))
    ) {
      return { ...nothing, left: "The checkout is no longer available." };
    }
    const topLevel = yield* outPath(cwd, ["rev-parse", "--show-toplevel"]);
    if (topLevel === main.topLevel) return nothing;
    if ((yield* commonDirOf(topLevel)) !== main.repository) {
      return { ...nothing, left: "It is a checkout of another repository." };
    }
    const tip = yield* out(topLevel, ["rev-parse", "HEAD"]);
    const gitDir = yield* outPath(topLevel, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const taken = yield* snapshotWorkingTree({
      topLevel,
      tip,
      indexPath: path.join(gitDir, `t3-handoff-index-${indexName}`),
      message: "Uncommitted work when its thread moved",
      extra: true,
      env: yield* noHooksEnvFor(topLevel),
    });
    const commit = taken.snapshot;
    if (!taken.uncommitted) {
      if (yield* ok(main.topLevel, ["merge-base", "--is-ancestor", commit, main.snapshot])) {
        return nothing;
      }
      if (main.remote !== null) {
        const unpushed = yield* out(main.topLevel, [
          "rev-list",
          "-n",
          "1",
          commit,
          "--not",
          `--remotes=${main.remote}`,
        ]);
        if (unpushed === "") return { ...nothing, pushedCommit: commit };
      }
    }
    const lfs = yield* requireLfsOnRemote(
      topLevel,
      tip,
      main.remote,
      [taken.tipTree, taken.indexTree, taken.tree],
      undefined,
      main.lfsCache,
    );
    return {
      ...extra,
      commit,
      lfs,
      uncommitted: taken.uncommitted,
      separateIndex: taken.staged !== null,
    };
  });

  const canPack: HandoffGit["Service"]["canPack"] = (cwd) =>
    ok(cwd, ["rev-parse", "--verify", "HEAD"]).pipe(Effect.orElseSucceed(() => false));

  const pack = Effect.fn("HandoffGit.packBundle")(function* (
    input: Parameters<HandoffGit["Service"]["pack"]>[0],
    mode?: DelegatedCheckoutSyncMode,
  ) {
    if (!(yield* canPack(input.cwd))) {
      return yield* new HandoffNotARepositoryError({ cwd: input.cwd });
    }
    // Resolve the repository root first so every whole-tree check covers sibling directories too.
    const topLevel = yield* outPath(input.cwd, ["rev-parse", "--show-toplevel"]);
    const tip = yield* out(topLevel, ["rev-parse", "HEAD"]);
    for (const folder of input.trackedFolders ?? []) {
      yield* requireCleanTrackedRepository(folder, topLevel);
    }
    const branchName = yield* git(topLevel, ["symbolic-ref", "--quiet", "HEAD"], {
      allowNonZeroExit: true,
    });
    const branch = branchName.exitCode === 0 ? branchNameFromHeadRef(branchName.stdout) : null;
    const gitDir = yield* outPath(topLevel, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const packNoHooksEnv = yield* noHooksEnvFor(topLevel);
    const indexPath = path.join(gitDir, `t3-handoff-index-${input.handoffId}`);
    const committed =
      mode === "head" ? yield* out(topLevel, ["rev-parse", `${tip}^{tree}`]) : undefined;
    const { snapshot, staged, indexTree, tree, tipTree } =
      committed !== undefined
        ? { snapshot: tip, staged: null, indexTree: committed, tree: committed, tipTree: committed }
        : yield* snapshotWorkingTree({
            topLevel,
            tip,
            indexPath,
            message: `T3 Code handoff ${input.handoffId}`,
            env: packNoHooksEnv,
          });
    const base = yield* readPackBaseRemote(topLevel, branch);
    const remote = base?.name ?? null;
    const lfsCache: Map<string, boolean> = new Map();
    const lfsCleared =
      mode !== undefined &&
      remote !== null &&
      (yield* preflightDelegatedLfs({ topLevel, tip, remote, tipTree, indexTree, tree }));
    // Cleared work may hold pointers the remote has, but a delegated pack does not report `lfs`.
    const lfs = lfsCleared
      ? false
      : yield* requireLfsOnRemote(
          topLevel,
          tip,
          remote,
          [tipTree, indexTree, tree],
          { index: indexTree, working: tree },
          lfsCache,
        );
    const repository = yield* commonDirOf(topLevel);
    // One that cannot travel stays behind with its reason; the thread still moves.
    const asked: HandoffExtra[] = [];
    // Leave room for git commit-tree's -p arguments on Windows with SHA-256 repositories.
    const limit =
      hostPlatform === "win32" && tip.length === 64 ? 450 : MAX_HANDOFF_SUBAGENT_BRANCHES;
    let carried = 0;
    for (const extra of input.extras ?? []) {
      if (carried >= limit) {
        asked.push({
          ...extra,
          commit: null,
          uncommitted: false,
          left: `A move carries at most ${limit} subagent branches.`,
        });
        continue;
      }
      const packed = yield* packExtra(
        { topLevel, repository, snapshot, remote, lfsCache },
        extra,
        `${input.handoffId}-${asked.length}`,
      ).pipe(
        Effect.catch((error) =>
          Effect.succeed<HandoffExtra>({
            ...extra,
            commit: null,
            uncommitted: false,
            left: error.message.slice(0, 512),
          }),
        ),
      );
      if (packed.commit !== null) carried++;
      asked.push(packed);
    }
    // Git refuses an empty bundle. If HEAD is already published, include that
    // commit and its tree delta, using its parents as the prerequisites.
    const published =
      mode === "head" &&
      remote !== null &&
      (yield* out(topLevel, ["rev-list", "-1", tip, "--not", `--remotes=${remote}`])) === "";
    const bundlePath = path.join(input.outDir, `${input.handoffId}.bundle`);
    const bundle = Effect.fn("HandoffGit.bundle")(function* (extras: ReadonlyArray<HandoffExtra>) {
      const refs = [
        { ref: handoffRef(input.handoffId, "snapshot"), commit: snapshot },
        ...(staged === null ? [] : [{ ref: handoffRef(input.handoffId, "index"), commit: staged }]),
      ];
      // A single temporary commit keeps every branch tip reachable, including tips that
      // git bundle would otherwise omit because they have since been pushed.
      const parents = new Set(extras.flatMap(({ commit }) => (commit === null ? [] : [commit])));
      if (parents.size > 0) {
        const held = yield* git(
          topLevel,
          [
            ...NO_HOOKS_ARGS,
            "commit-tree",
            tree,
            ...[...parents].flatMap((id) => ["-p", id]),
            "-m",
            `T3 Code handoff branches ${input.handoffId}`,
          ],
          { env: { ...packNoHooksEnv, ...IDENTITY } },
        );
        refs.push({ ref: handoffRef(input.handoffId, "branches"), commit: held.stdout.trim() });
      }
      yield* Effect.forEach(
        refs,
        ({ ref, commit }) =>
          git(topLevel, [...NO_HOOKS_ARGS, "update-ref", ref, commit], { env: packNoHooksEnv }),
        { discard: true },
      ).pipe(
        Effect.andThen(
          // Only what the base remote lacks: the peer fetches the rest from it.
          git(
            topLevel,
            [
              "bundle",
              "create",
              bundlePath,
              ...refs.map(({ ref }) => ref),
              ...(remote === null
                ? []
                : published
                  ? [`${tip}^!`]
                  : ["--not", `--remotes=${remote}`]),
            ],
            {
              env:
                mode === "head" ? { ...packNoHooksEnv, GIT_INDEX_FILE: indexPath } : packNoHooksEnv,
            },
          ),
        ),
        Effect.ensuring(
          Effect.forEach(
            refs,
            ({ ref }) =>
              git(topLevel, [...NO_HOOKS_ARGS, "update-ref", "-d", ref], {
                env: packNoHooksEnv,
              }).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );
      return Number(
        (yield* fileSystem.stat(bundlePath).pipe(
          Effect.mapError(
            (cause) =>
              new HandoffGitStepError({
                step: "bundle",
                detail: "The bundle was not written.",
                cause,
              }),
          ),
        )).size,
      );
    });
    let extras = asked;
    let bundleBytes = yield* bundle(extras);
    // The thread's own work moves even when the subagents' work does not fit beside it.
    const maxBundleBytes = input.maxBundleBytes ?? MAX_HANDOFF_BUNDLE_BYTES;
    if (bundleBytes > maxBundleBytes && extras.some((extra) => extra.commit !== null)) {
      extras = extras.map((extra) =>
        extra.commit === null
          ? extra
          : {
              ...extra,
              commit: null,
              uncommitted: false,
              lfs: false,
              left: "It did not fit in the move beside the thread's own work.",
            },
      );
      bundleBytes = yield* bundle(extras);
    }
    if (bundleBytes > maxBundleBytes) {
      yield* fileSystem.remove(bundlePath, { force: true }).pipe(Effect.ignore);
      return yield* new HandoffTooLargeError({ bundleBytes, maxBundleBytes });
    }
    return {
      bundlePath,
      bundleBytes,
      branch: mode === undefined ? branch : null,
      staged,
      tip,
      snapshot,
      baseRemoteUrl: base?.url ?? null,
      lfs,
      extras,
    };
  });

  const readRemoteUrl = Effect.fn("HandoffGit.readRemoteUrl")(function* (
    repoRoot: string,
    name: string,
  ) {
    const remoteUrl = yield* git(repoRoot, ["remote", "get-url", name], {
      allowNonZeroExit: true,
    });
    return remoteUrl.exitCode === 0 && remoteUrl.stdout.trim() !== ""
      ? remoteUrl.stdout.trim()
      : null;
  });

  const readConfiguredRemote = Effect.fn("HandoffGit.readConfiguredRemote")(function* (
    repoRoot: string,
    branch: string | null,
  ) {
    if (branch === null) return null;
    const configured = yield* git(repoRoot, ["config", "--get", `branch.${branch}.remote`], {
      allowNonZeroExit: true,
    });
    const name = configured.exitCode === 0 ? configured.stdout.trim() : "";
    return name === "" ? null : name;
  });

  const readFirstRemote = Effect.fn("HandoffGit.readFirstRemote")(function* (
    repoRoot: string,
    names: ReadonlyArray<string | null>,
  ) {
    for (const name of names) {
      if (name === null) continue;
      const url = yield* readRemoteUrl(repoRoot, name);
      if (url !== null) return { name, url };
    }
    return null;
  });

  // `origin` first: the peer most likely has it. The branch's own remote covers a clone without one.
  const readPackBaseRemote = (repoRoot: string, branch: string | null) =>
    readConfiguredRemote(repoRoot, branch).pipe(
      Effect.flatMap((configured) => readFirstRemote(repoRoot, ["origin", configured])),
    );

  const baseRemote: HandoffGit["Service"]["baseRemote"] = Effect.fn("HandoffGit.baseRemote")(
    function* (cwd) {
      const head = yield* git(cwd, ["symbolic-ref", "--quiet", "HEAD"], { allowNonZeroExit: true });
      const branch = head.exitCode === 0 ? branchNameFromHeadRef(head.stdout) : null;
      return yield* readPackBaseRemote(cwd, branch);
    },
  );

  /** The branch's upstream remote, else `origin`. */
  const readBaseRemoteUrl = Effect.fn("HandoffGit.readBaseRemoteUrl")(function* (
    repoRoot: string,
    branch: string | null,
  ) {
    const remote = yield* readFirstRemote(repoRoot, [
      yield* readConfiguredRemote(repoRoot, branch),
      "origin",
    ]);
    return remote?.url ?? null;
  });

  const resolveDestinationSubmoduleMode = Effect.fn("HandoffGit.resolveDestinationSubmoduleMode")(
    function* (repoRoot: string, savedSetting: WorktreeSubmodules | null | undefined) {
      const projectFile =
        savedSetting != null
          ? null
          : // Read repoRoot's own HEAD so incoming bundle content cannot override destination policy.
            yield* git(repoRoot, ["show", `HEAD:${T3_PROJECT_FILE_NAME}`], {
              allowNonZeroExit: true,
            }).pipe(
              Effect.map((result) =>
                result.exitCode === 0 && !result.stdoutTruncated
                  ? parseT3ProjectFile(result.stdout)
                  : null,
              ),
              Effect.orElseSucceed(() => null),
            );
      return resolveProjectFileBackedSetting(
        "worktreeSubmodules",
        savedSetting ?? null,
        projectFile,
      ).value;
    },
  );

  const lstatIfExists = (targetPath: string) =>
    fileSystem.lstat(targetPath).pipe(
      Effect.map((info) => info as FileSystem.File.Info | null),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })),
    );

  // Mirror Git's submodule checkout and metadata path guards before probing or cloning:
  // reject symlinks anywhere in the checkout or metadata paths, non-empty checkout targets,
  // and metadata paths that collide with or sit inside another submodule's Git directory.
  const validateSubmoduleCheckoutPaths = Effect.fn("HandoffGit.validateSubmoduleCheckoutPaths")(
    function* (
      parentDir: string,
      parentGitDir: string,
      sub: PlannedSubmodule,
      displayPath: string,
    ) {
      const parentReal = yield* fileSystem
        .realPath(parentDir)
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
      let checkoutCursor = parentDir;
      let checkoutExists = true;
      for (const segment of sub.path.split("/")) {
        checkoutCursor = path.join(checkoutCursor, segment);
        const info = yield* lstatIfExists(checkoutCursor);
        if (info === null) {
          checkoutExists = false;
          break;
        }
        if (info.type !== "Directory") {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} has an unsafe checkout path.`,
          });
        }
      }
      if (checkoutExists) {
        const subReal = yield* fileSystem
          .realPath(checkoutCursor)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
        const relativeSub = path.relative(parentReal, subReal);
        if (escapesDirectory(relativeSub, path.sep, path.isAbsolute(relativeSub))) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} resolves outside the worktree.`,
          });
        }
        const entries = yield* fileSystem
          .readDirectory(checkoutCursor)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
        if (entries.length > 0) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} checkout directory is not empty.`,
          });
        }
      }

      const gitDirReal = yield* fileSystem
        .realPath(parentGitDir)
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
      const metaSegments = ["modules", ...sub.name.split("/")];
      let metaCursor = parentGitDir;
      for (let index = 0; index < metaSegments.length; index++) {
        metaCursor = path.join(metaCursor, metaSegments[index]!);
        const info = yield* lstatIfExists(metaCursor);
        if (info === null) break;
        if (info.type !== "Directory") {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} has an unsafe Git metadata path.`,
          });
        }
        if (index === metaSegments.length - 1) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} metadata path overlaps another submodule.`,
          });
        }
        // Reject placing a submodule gitdir inside an existing submodule's metadata directory
        // using Git's gitdir signature (HEAD file plus commondir file or objects+refs dirs) so
        // sibling names like `deps/objects` and `deps/library` are allowed.
        if (index > 0) {
          const headInfo = yield* lstatIfExists(path.join(metaCursor, "HEAD"));
          if (headInfo?.type === "File") {
            const commondirInfo = yield* lstatIfExists(path.join(metaCursor, "commondir"));
            const objectsInfo = yield* lstatIfExists(path.join(metaCursor, "objects"));
            const refsInfo = yield* lstatIfExists(path.join(metaCursor, "refs"));
            if (
              commondirInfo?.type === "File" ||
              (objectsInfo?.type === "Directory" && refsInfo?.type === "Directory")
            ) {
              return yield* new HandoffGitStepError({
                step: "submodule",
                detail: `Submodule ${displayPath} metadata path sits inside another submodule's Git directory.`,
              });
            }
          }
        }
        const metaReal = yield* fileSystem
          .realPath(metaCursor)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
        const relativeMeta = path.relative(gitDirReal, metaReal);
        if (escapesDirectory(relativeMeta, path.sep, path.isAbsolute(relativeMeta))) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} metadata path resolves outside the Git directory.`,
          });
        }
      }
    },
  );

  const checkOutAndVerifySubmodules: (
    parentDir: string,
    submodules: ReadonlyArray<PlannedSubmodule>,
    mode: Exclude<WorktreeSubmodules, "none">,
    fenced: boolean,
    hookDisables: ReadonlyArray<readonly [string, string]>,
    parentPrefix: string,
    depth: number,
  ) => Effect.Effect<void, HandoffGitError> = Effect.fn("HandoffGit.checkOutAndVerifySubmodules")(
    function* (parentDir, submodules, mode, fenced, hookDisables, parentPrefix, depth) {
      if (depth > MAX_SUBMODULE_DEPTH) {
        return yield* new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule nesting at ${parentPrefix} is too deep to check out.`,
        });
      }
      const overlap = findSubmoduleOverlap(submodules, parentPrefix);
      if (overlap !== null) {
        return yield* new HandoffGitStepError({ step: "submodule", detail: overlap });
      }
      const parentGitDir = yield* outPath(parentDir, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]);
      for (const sub of submodules) {
        const displayPath = parentPrefix === "" ? sub.path : `${parentPrefix}/${sub.path}`;
        const deadlineMs = (yield* Clock.currentTimeMillis) + SUBMODULE_CHECKOUT_TIMEOUT_MS;
        const timeoutFailure = (cause?: unknown) =>
          new HandoffGitStepError({
            step: "submodule",
            detail: `Checking out submodule ${displayPath} took too long. Check network speed or repository access on this machine, then move again.`,
            ...(cause === undefined ? {} : { cause }),
          });
        const remainingTimeout = Effect.gen(function* () {
          const ms = deadlineMs - (yield* Clock.currentTimeMillis);
          if (ms <= 0) return yield* timeoutFailure();
          return ms;
        });
        const failCheckout = (cause?: unknown) =>
          isTimeoutError(cause)
            ? timeoutFailure(cause)
            : new HandoffGitStepError({
                step: "submodule",
                detail: `Submodule ${displayPath} at commit ${sub.sha.slice(0, 12)} could not be checked out here. Push the submodule commits and check repository access on this machine, then move again.`,
                ...(cause === undefined ? {} : { cause }),
              });

        yield* validateSubmoduleCheckoutPaths(parentDir, parentGitDir, sub, displayPath);
        const subDir = path.join(parentDir, ...sub.path.split("/"));
        const modDir = path.join(parentGitDir, "modules", ...sub.name.split("/"));
        // Clone with `--no-checkout` and `--template=` into the worktree's own modules directory
        // so repoRoot/.git/config stays untouched and template hooks/config are skipped, then
        // read the actual submodule config (including its default branch) before checkout.
        const preSubHookDisables = Array.from(
          new Map([
            ...HOOK_EVENT_DISABLES,
            ...hookDisables,
            ...(yield* readSubmoduleHookDisables(parentDir, parentGitDir, sub.name, sub.url)),
          ]).entries(),
        );
        const cloneEnv = withGitConfigs(
          { ...NON_INTERACTIVE_ENV, GIT_PROTOCOL_FROM_USER: "0" },
          [
            ["core.hooksPath", "/dev/null"],
            ...preSubHookDisables,
            ["protocol.ext.allow", "never"],
            ["submodule.recurse", "false"],
            ["init.defaultBranch", SUBMODULE_PROBE_BRANCH],
            ["init.templateDir", ""],
          ],
          hostPlatform,
        );
        yield* fileSystem
          .makeDirectory(path.dirname(modDir), { recursive: true })
          .pipe(Effect.mapError((cause) => failCheckout(cause)));
        yield* git(
          parentDir,
          [
            ...NO_HOOKS_ARGS,
            "-c",
            `init.defaultBranch=${SUBMODULE_PROBE_BRANCH}`,
            "clone",
            "--quiet",
            "--no-checkout",
            "--template=",
            "--separate-git-dir",
            modDir,
            "--",
            sub.url,
            subDir,
          ],
          { env: cloneEnv, timeoutMs: yield* remainingTimeout },
        ).pipe(Effect.mapError((error) => failCheckout(error.cause ?? error)));

        const hasGit = yield* fileSystem
          .exists(path.join(subDir, ".git"))
          .pipe(Effect.orElseSucceed(() => false));
        if (!hasGit) return yield* failCheckout();

        const subHookDisables = Array.from(
          new Map([
            ...preSubHookDisables,
            ...(yield* readConfiguredHookDisables(subDir)),
          ]).entries(),
        );
        const subEnv = withGitConfigs(
          { ...NON_INTERACTIVE_ENV, GIT_PROTOCOL_FROM_USER: "0" },
          [
            ["core.hooksPath", "/dev/null"],
            ...subHookDisables,
            ["protocol.ext.allow", "never"],
            ["submodule.recurse", "false"],
          ],
          hostPlatform,
        );
        if (!(yield* ok(subDir, ["cat-file", "-e", `${sub.sha}^{commit}`]))) {
          yield* git(
            subDir,
            [...NO_HOOKS_ARGS, "fetch", "--quiet", "--no-tags", "origin", sub.sha],
            {
              env: subEnv,
              timeoutMs: yield* remainingTimeout,
            },
          ).pipe(Effect.mapError((error) => failCheckout(error.cause ?? error)));
          if (!(yield* ok(subDir, ["cat-file", "-e", `${sub.sha}^{commit}`]))) {
            return yield* failCheckout();
          }
        }
        // Reject LFS pointers before checkout so Git LFS smudge filters cannot contact an
        // untrusted `.lfsconfig` URL during checkout.
        yield* requireNoLfsPointers(subDir, sub.sha);
        yield* git(
          subDir,
          [...NO_HOOKS_ARGS, "checkout", "--quiet", "--detach", "--force", sub.sha],
          { env: subEnv, timeoutMs: yield* remainingTimeout },
        ).pipe(Effect.mapError((error) => failCheckout(error.cause ?? error)));

        const checkedHead = yield* git(subDir, ["rev-parse", "--verify", "HEAD"], {
          allowNonZeroExit: true,
        });
        if (checkedHead.exitCode !== 0 || checkedHead.stdout.trim() !== sub.sha) {
          return yield* failCheckout();
        }
        const indexRel = yield* git(subDir, ["rev-parse", "--git-path", "index"], {
          allowNonZeroExit: true,
        });
        const indexPathRel = indexRel.stdout.replace(/\r?\n$/, "");
        if (indexRel.exitCode !== 0 || indexPathRel === "") {
          return yield* failCheckout();
        }
        const hasIndex = yield* fileSystem
          .exists(path.resolve(subDir, indexPathRel))
          .pipe(Effect.orElseSucceed(() => false));
        if (!hasIndex) return yield* failCheckout();

        const subStatus = yield* git(
          subDir,
          [
            "--no-optional-locks",
            "-c",
            "status.showStash=false",
            "status",
            "--porcelain=v2",
            "-z",
            "--ignore-submodules=all",
            "--untracked-files=no",
          ],
          { allowNonZeroExit: true, env: { GIT_OPTIONAL_LOCKS: "0" } },
        );
        if (subStatus.exitCode !== 0 || subStatus.stdout !== "" || subStatus.stdoutTruncated) {
          return yield* failCheckout();
        }

        if (mode === "recursive") {
          const nestedGitlinks = yield* listTreeGitlinks(subDir, "HEAD");
          if (nestedGitlinks.size === 0) continue;
          const nestedDeclared = yield* readGitmodules(subDir, "HEAD");
          const nestedPlanned: Array<PlannedSubmodule> = [];
          for (const [nestedPath, nestedSha] of nestedGitlinks) {
            const decl = nestedDeclared.get(nestedPath);
            if (decl === undefined) continue;
            const nestedDisplay = `${displayPath}/${nestedPath}`;
            const valid = yield* requireValidDeclaration(decl, nestedDisplay);
            if (decl.updateNone === true) continue;
            if (fenced && !sub.trustedParent) {
              return yield* new HandoffGitStepError({
                step: "submodule",
                detail: `Submodule ${nestedDisplay} comes from a changed submodule commit, which requires a full-access link.`,
              });
            }
            const nestedUrl = yield* resolveDeclaredUrl(sub.url, valid.url, nestedDisplay);
            nestedPlanned.push({
              name: valid.name,
              path: nestedPath,
              sha: nestedSha,
              url: nestedUrl,
              trustedParent: sub.trustedParent,
            });
          }
          if (nestedPlanned.length > 0) {
            yield* checkOutAndVerifySubmodules(
              subDir,
              nestedPlanned,
              mode,
              fenced,
              subHookDisables,
              displayPath,
              depth + 1,
            );
          }
        }
      }
    },
  );

  const hashBundle = Effect.fn("HandoffGit.hashBundle")(function* (bundlePath: string) {
    const size = yield* fileSystem
      .stat(bundlePath)
      .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "stat", cause })));
    if (size.type !== "File" || Number(size.size) > MAX_DIRECT_HANDOFF_BUNDLE_BYTES)
      return yield* new HandoffTooLargeError({
        bundleBytes: Number(size.size),
        maxBundleBytes: MAX_DIRECT_HANDOFF_BUNDLE_BYTES,
      });
    const hash = NodeCrypto.createHash("sha256");
    let bundleByteSize = 0;
    yield* fileSystem.stream(bundlePath, { chunkSize: 1024 * 1024 }).pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          hash.update(chunk);
          bundleByteSize += chunk.byteLength;
        }),
      ),
      Effect.mapError((cause) => new HandoffGitStepError({ step: "read bundle", cause })),
    );
    return { bundleSha256: hash.digest("hex"), bundleByteSize };
  });

  /**
   * One command against the mirror. Its address and token go only through Git's environment, and
   * the token only to this one repository: the server refuses a request with two logins, so any
   * header configured here for the same address is cleared first.
   */
  const mirrorGit = (
    { url, token }: HandoffGitMirror,
    repoSlug: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options: { readonly gitDir?: string; readonly timeoutMs?: number } = {},
  ) => {
    const repositoryUrl = `${url}/${repoSlug}.git`;
    const header = `http.${repositoryUrl}.extraHeader`;
    const failure = (reason: HandoffMirrorError["reason"]) =>
      new HandoffMirrorError({ step: gitSubcommand(args), repoSlug, reason });
    return processes
      .run({
        operation: "HandoffGit",
        command: "git",
        cwd,
        args,
        env: withGitConfigs(
          {
            ...NON_INTERACTIVE_ENV,
            GIT_ALLOW_PROTOCOL: "https:http",
            ...(options.gitDir === undefined ? {} : { GIT_DIR: options.gitDir }),
          },
          [
            [`remote.${MIRROR_REMOTE}.url`, repositoryUrl],
            ["credential.helper", ""],
            ["http.followRedirects", "false"],
            ["http.lowSpeedLimit", "1000"],
            ["http.lowSpeedTime", "120"],
            [header, ""],
            ...(token === undefined
              ? []
              : [[header, `Authorization: Bearer ${Redacted.value(token)}`] as const]),
            ...MIRROR_STORAGE_CONFIG,
          ],
          hostPlatform,
        ),
        allowNonZeroExit: true,
        timeoutMs: options.timeoutMs ?? MIRROR_REQUEST_TIMEOUT_MS,
      })
      .pipe(
        Effect.mapError((cause) =>
          isTimeoutError(cause)
            ? failure("timed-out")
            : new HandoffGitStepError({ step: gitSubcommand(args), cause }),
        ),
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0,
          ({ stderr }) => failure(mirrorFailureReason(stderr)),
        ),
        Effect.tapError((error) =>
          Effect.logWarning("handoff-git.mirror-step-failed", {
            step: error.step,
            repoSlug,
            ...("reason" in error ? { reason: error.reason } : { cause: error.cause }),
          }),
        ),
        Effect.retry({
          times: 3,
          schedule: mirrorRetrySchedule,
          while: (error) => error._tag === "HandoffMirrorError" && error.reason === "unavailable",
        }),
      );
  };

  /** A bare repository that holds one bundle on its way to or from the mirror. */
  const mirrorRepository = (directory: string) =>
    fileSystem.makeTempDirectoryScoped({ directory, prefix: "mirror-" }).pipe(
      Effect.mapError((cause) => new HandoffGitStepError({ step: "init", cause })),
      Effect.tap((gitDir) =>
        git(directory, [
          "init",
          "--quiet",
          "--bare",
          "--template=",
          "--object-format=sha1",
          gitDir,
        ]),
      ),
      Effect.map((gitDir) => ({
        gitDir,
        run: (
          args: ReadonlyArray<string>,
          options: { readonly env?: NodeJS.ProcessEnv; readonly stdin?: string } = {},
        ) =>
          git(directory, [...NO_HOOKS_ARGS, ...args], {
            ...options,
            env: withGitConfigs(
              { ...options.env, GIT_DIR: gitDir, GIT_ATTR_NOSYSTEM: "1" },
              MIRROR_STORAGE_CONFIG,
              hostPlatform,
            ),
          }).pipe(Effect.map(({ stdout }) => stdout.trim())),
      })),
    );

  const mirrorServes: HandoffGit["Service"]["mirrorServes"] = Effect.fn("HandoffGit.mirrorServes")(
    function* (mirror, repoSlug) {
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-handoff-mirror-" })
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "ls-remote", cause })));
      return yield* mirrorGit(mirror, repoSlug, cwd, [
        "ls-remote",
        "--quiet",
        MIRROR_REMOTE,
        "refs/handoff/none",
      ]).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error._tag === "HandoffMirrorError" && error.reason === "not-found",
          () => Effect.succeed(false),
        ),
      );
    },
    Effect.scoped,
  );

  // The mirror takes no shallow push, and a whole history can be over its limit, so the bundle
  // travels as the only file of a commit without parents.
  const sendToMirror: HandoffGit["Service"]["sendToMirror"] = Effect.fn("HandoffGit.sendToMirror")(
    function* ({ mirror, bundle, bundlePath }) {
      const { bundleSha256: sha256, bundleByteSize: sizeBytes } = yield* hashBundle(bundlePath);
      const directory = path.dirname(bundlePath);
      const repository = yield* mirrorRepository(directory);
      const blob = yield* repository.run(["hash-object", "-w", "--no-filters", "--", bundlePath]);
      const tree = yield* repository.run(["mktree"], {
        stdin: `100644 blob ${blob}\t${MIRROR_BUNDLE_PATH}\n`,
      });
      const commit = yield* repository.run(["commit-tree", tree, "-m", "T3 Code handoff"], {
        env: IDENTITY,
      });
      yield* mirrorGit(
        mirror,
        bundle.repoSlug,
        directory,
        [
          ...NO_HOOKS_ARGS,
          "push",
          "--quiet",
          "--no-verify",
          MIRROR_REMOTE,
          `+${commit}:${bundle.ref}`,
        ],
        { gitDir: repository.gitDir, timeoutMs: MIRROR_TRANSFER_TIMEOUT_MS },
      );
      return { sha256, sizeBytes };
    },
    Effect.scoped,
  );

  const fetchFromMirror: HandoffGit["Service"]["fetchFromMirror"] = Effect.fn(
    "HandoffGit.fetchFromMirror",
  )(function* ({ mirror, bundle, sha256, sizeBytes, outDir }) {
    const mismatch = new HandoffMirrorError({
      step: "verify",
      repoSlug: bundle.repoSlug,
      reason: "mismatch",
    });
    const repository = yield* mirrorRepository(outDir);
    yield* mirrorGit(
      mirror,
      bundle.repoSlug,
      outDir,
      [...NO_HOOKS_ARGS, "fetch", "--quiet", "--no-tags", "--depth=1", MIRROR_REMOTE, bundle.ref],
      { gitDir: repository.gitDir, timeoutMs: MIRROR_TRANSFER_TIMEOUT_MS },
    );
    // Checked before the file is written: a small pack can hold a very large file.
    const entry = /^100644 blob [0-9a-f]+ +([0-9]+)\t(.+)$/.exec(
      yield* repository.run(["ls-tree", "-l", "FETCH_HEAD"]),
    );
    if (entry?.[2] !== MIRROR_BUNDLE_PATH || Number(entry[1]) !== sizeBytes) return yield* mismatch;
    yield* repository.run(["checkout", "--quiet", "FETCH_HEAD", "--", MIRROR_BUNDLE_PATH], {
      env: { GIT_WORK_TREE: outDir },
    });
    const bundlePath = path.join(outDir, MIRROR_BUNDLE_PATH);
    const hash = yield* hashBundle(bundlePath);
    if (hash.bundleSha256 !== sha256 || hash.bundleByteSize !== sizeBytes) return yield* mismatch;
    return bundlePath;
  }, Effect.scoped);

  const deleteFromMirror: HandoffGit["Service"]["deleteFromMirror"] = Effect.fn(
    "HandoffGit.deleteFromMirror",
  )(function* ({ mirror, bundle }) {
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-handoff-mirror-" })
      .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "init", cause })));
    const { gitDir } = yield* mirrorRepository(directory);
    // Git skips a ref the mirror no longer has, with a warning.
    yield* mirrorGit(
      mirror,
      bundle.repoSlug,
      directory,
      [...NO_HOOKS_ARGS, "push", "--quiet", "--no-verify", MIRROR_REMOTE, `:${bundle.ref}`],
      { gitDir },
    );
  }, Effect.scoped);

  /**
   * The most commits that fit next to the tip on a `git diff-tree --stdin` line. Git splits a line
   * after 999 bytes without an error, and a SHA-256 id takes 65.
   */
  const MAX_LFS_PREFLIGHT_BOUNDARIES = 14;

  const addDiffBlob = (
    blobs: Set<string>,
    mode: string | undefined,
    oid: string | undefined,
  ): void => {
    if (mode !== "160000" && oid !== undefined && !/^0+$/.test(oid)) blobs.add(oid);
  };

  /** Adds the blobs `to` holds where it differs from `from`, and with `both` the ones it replaced. */
  const collectChangedBlobs = Effect.fn("HandoffGit.collectChangedBlobs")(function* (
    cwd: string,
    diff: { readonly from: string; readonly to: string; readonly both: boolean },
    blobs: Set<string>,
  ) {
    let header = true;
    let malformed = 0;
    yield* streamNullRecords(
      cwd,
      ["diff-tree", "-r", "--raw", "--no-abbrev", "--no-renames", "-z", diff.from, diff.to],
      (record) => {
        if (header) {
          const entry = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [A-Z]$/.exec(record);
          if (entry === null) malformed++;
          else {
            if (diff.both) addDiffBlob(blobs, entry[1], entry[3]);
            addDiffBlob(blobs, entry[2], entry[4]);
          }
        }
        header = !header;
      },
    );
    if (malformed > 0 || !header) return yield* new HandoffGitStepError({ step: "diff-tree" });
  });

  /** Adds the blobs `tip` holds where it differs from every one of `bases`. */
  const collectMergedBlobs = Effect.fn("HandoffGit.collectMergedBlobs")(function* (
    cwd: string,
    diff: { readonly tip: string; readonly bases: ReadonlyArray<string> },
    blobs: Set<string>,
  ) {
    const count = diff.bases.length;
    // Each base has a colon, mode, id and status. The tip's mode and id follow those of the bases.
    const entryPattern = new RegExp(
      `^:{${count}}(?:\\d{6} ){${count}}(\\d{6})(?: [0-9a-f]{40,64}){${count}} ([0-9a-f]{40,64}) [A-Z]{${count}}$`,
    );
    let header = true;
    let malformed = false;
    let partial = "";
    yield* processes
      .run({
        operation: "HandoffGit",
        command: "git",
        cwd,
        args: [
          "diff-tree",
          "--stdin",
          "-c",
          "-r",
          "--raw",
          "--no-renames",
          "--no-abbrev",
          "--no-commit-id",
          "-z",
        ],
        stdin: `${[diff.tip, ...diff.bases].join(" ")}\n`,
        timeoutMs: 120_000,
        onStdoutChunk: (chunk) => {
          // Not "ascii": it clears the high bit, which turns some bytes of a UTF-8 path into NUL.
          const records = (partial + Buffer.from(chunk).toString("latin1")).split("\0");
          partial = records.pop() ?? "";
          for (const record of records) {
            if (header) {
              const entry = entryPattern.exec(record);
              if (entry === null) malformed = true;
              else addDiffBlob(blobs, entry[1], entry[2]);
            } else if (record === "") malformed = true;
            header = !header;
          }
        },
      })
      .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "diff-tree", cause })));
    if (malformed || !header || partial !== "") {
      return yield* new HandoffGitStepError({ step: "diff-tree" });
    }
  });

  /** The blobs small enough to be Git LFS pointers. Fails unless git describes each one once. */
  const pointerSizedBlobs = Effect.fn("HandoffGit.pointerSizedBlobs")(function* (
    cwd: string,
    blobs: ReadonlyArray<string>,
  ) {
    const small: string[] = [];
    let described = 0;
    let malformed = false;
    let partial = "";
    yield* processes
      .run({
        operation: "HandoffGit",
        command: "git",
        cwd,
        args: ["cat-file", "--batch-check", "--buffer"],
        stdin: `${blobs.join("\n")}\n`,
        timeoutMs: 120_000,
        onStdoutChunk: (chunk) => {
          const lines = (partial + Buffer.from(chunk).toString("ascii")).split("\n");
          partial = lines.pop() ?? "";
          for (const line of lines) {
            const [, oid, size] = /^([0-9a-f]+) blob (\d+)$/.exec(line) ?? [];
            if (oid === undefined || oid !== blobs[described]) {
              malformed = true;
              continue;
            }
            described++;
            if (Number(size) < LFS_POINTER_MAX_BYTES) small.push(oid);
          }
        },
      })
      .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "cat-file", cause })));
    if (malformed || described !== blobs.length || partial !== "") {
      return yield* new HandoffGitStepError({ step: "cat-file" });
    }
    return small;
  });

  /**
   * Whether a delegated pack can skip `requireLfsOnRemote`. That refuses only pointers the remote
   * lacks and pointers with unstaged changes, and both show up in the diffs from the commits the
   * remote has to the working tree. When one of those blobs may be a pointer, or a step fails, the
   * full check decides.
   */
  const preflightDelegatedLfs = Effect.fn("HandoffGit.preflightDelegatedLfs")(
    function* (input: {
      readonly topLevel: string;
      readonly tip: string;
      readonly remote: string;
      readonly tipTree: string;
      readonly indexTree: string;
      readonly tree: string;
    }) {
      const { topLevel, tip, remote, tipTree, indexTree, tree } = input;
      let unpublished = false;
      const boundaries: string[] = [];
      yield* revList(topLevel, ["--boundary", tip, "--not", `--remotes=${remote}`], (line) => {
        unpublished = true;
        if (line.startsWith("-")) boundaries.push(line.slice(1));
      });
      if (
        unpublished &&
        (boundaries.length === 0 || boundaries.length > MAX_LFS_PREFLIGHT_BOUNDARIES)
      ) {
        return false;
      }

      const blobs = new Set<string>();
      const collect = (from: string, to: string, both: boolean) =>
        from === to ? Effect.void : collectChangedBlobs(topLevel, { from, to, both }, blobs);
      yield* Effect.all(
        [
          // The remote has every boundary, so after a merge only files that match none are new.
          boundaries.length > 1
            ? collectMergedBlobs(topLevel, { tip, bases: boundaries }, blobs)
            : collect(boundaries[0] ?? tipTree, tipTree, false),
          collect(tipTree, indexTree, false),
          collect(indexTree, tree, true),
        ],
        { concurrency: 3, discard: true },
      );
      if (blobs.size === 0) return true;
      const small = yield* pointerSizedBlobs(topLevel, [...blobs]);
      for (let start = 0; start < small.length; start += LFS_GREP_BATCH) {
        const found = yield* git(
          topLevel,
          [
            "grep",
            "--quiet",
            "--fixed-strings",
            "-e",
            "/spec/v1",
            ...small.slice(start, start + LFS_GREP_BATCH),
            "--",
          ],
          { allowNonZeroExit: true },
        );
        if (found.exitCode === 0) return false;
        if (found.exitCode !== 1) return yield* new HandoffGitStepError({ step: "grep" });
      }
      return true;
    },
    Effect.tapError((error) =>
      Effect.logWarning("handoff-git.lfs-preflight-failed", {
        step: error.step,
        cause: error.cause,
      }),
    ),
    Effect.orElseSucceed(() => false),
  );

  const packDelegatedCheckout: HandoffGit["Service"]["packDelegatedCheckout"] = Effect.fn(
    "HandoffGit.packDelegatedCheckout",
  )(function* ({ cwd, mode, outDir, maxBundleBytes }) {
    const packed = yield* pack(
      {
        cwd,
        outDir,
        handoffId: yield* random.uuidV4(),
        ...(maxBundleBytes === undefined ? {} : { maxBundleBytes }),
      },
      mode,
    );
    const url =
      packed.baseRemoteUrl === null ? null : withoutRemoteUrlCredentials(packed.baseRemoteUrl);
    return {
      bundlePath: packed.bundlePath,
      checkout: {
        mode,
        headCommit: packed.tip,
        snapshotCommit: packed.snapshot,
        ...(packed.staged === null ? {} : { stagedCommit: packed.staged }),
        ...(url !== null && isSafeAutoCloneUrl(url) ? { baseRemoteUrl: url } : {}),
        ...(yield* hashBundle(packed.bundlePath)),
      },
    };
  });

  const boundExpansion = Effect.fn("HandoffGit.boundExpansion")(function* (
    cwd: string,
    commit: string,
  ) {
    let count = 0;
    let bytes = 0;
    yield* streamNullRecords(cwd, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit], (entry) => {
      count++;
      const size = /^\d+ blob [0-9a-f]+ +([0-9]+)\t/.exec(entry);
      if (size) bytes += Number(size[1]);
      else if (!entry.startsWith("160000 commit ")) bytes = Infinity;
    });
    if (count > 50_000 || bytes > 512 * 1024 * 1024) {
      return yield* new HandoffGitStepError({
        step: "ls-tree",
        detail: "The delegated checkout must expand to at most 50,000 files and 512 MiB.",
      });
    }
  });

  const apply = Effect.fn("HandoffGit.apply")(function* (
    input: Parameters<HandoffGit["Service"]["apply"]>[0],
    checkout?: DelegatedCheckoutPackMetadata,
  ) {
    const fetched = handoffRef(input.handoffId, "snapshot");
    const fetchedStaged = handoffRef(input.handoffId, "index");
    const fetchedBranches = handoffRef(input.handoffId, "branches");
    const extras = input.extras ?? [];
    const temporaryRefs = [fetched, fetchedStaged, ...(extras.length ? [fetchedBranches] : [])];
    const undo: Array<Effect.Effect<void>> = [];
    let rolledBack = false;
    let commonDir: string | null = null;
    // Read when it runs: the steps are pushed as the apply goes.
    const rollback = Effect.suspend(() => {
      if (rolledBack) return Effect.void;
      rolledBack = true;
      return Effect.forEach(undo.toReversed(), (step) => step, { discard: true });
    });
    return yield* Effect.gen(function* () {
      const repoRoot = yield* outPath(input.repoRoot, ["rev-parse", "--show-toplevel"]);
      const resolvedCommonDir = yield* outPath(repoRoot, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      commonDir = resolvedCommonDir;
      const hookDisables = yield* readConfiguredHookDisables(repoRoot);
      const noHooksEnv = withGitConfigs(
        checkout === undefined
          ? {}
          : { ...NON_INTERACTIVE_ENV, GIT_ALLOW_PROTOCOL: "https:http:ssh:file" },
        [
          ["core.hooksPath", "/dev/null"],
          ...HOOK_EVENT_DISABLES,
          ...hookDisables,
          ["submodule.recurse", "false"],
        ],
        hostPlatform,
      );
      // The bundle builds on commits the sender's base remote has; fetch them if missing.
      // This checkout may not track the branch yet, so try its other remotes after that one.
      const base = yield* git(repoRoot, ["bundle", "verify", input.bundlePath], {
        allowNonZeroExit: true,
      });
      if (base.exitCode !== 0) {
        const missing = Array.from(
          base.stderr.matchAll(/^error: ([0-9a-f]{64}|[0-9a-f]{40})(?:\s|$)/gm),
          (match) => match[1],
        );
        const remotes = (yield* out(repoRoot, ["remote"]))
          .split(/\r?\n/)
          .filter((name) => name !== "");
        const preferred = [
          ...new Set([yield* readConfiguredRemote(repoRoot, input.branch), "origin"]),
        ]
          .filter((name) => name !== null)
          .filter((name) => remotes.includes(name));
        const others = remotes.filter((name) => !preferred.includes(name)).map((name) => [name]);
        // The missing commits alone are a small fetch, and a remote still serves them after
        // their branch is deleted. Some servers refuse ids, so the whole remote comes next.
        const attempts = [preferred, ...others].flatMap((names) => [
          ...(missing.length === 0 ? [] : names.map((name) => ({ name, missing }))),
          ...names.map((name) => ({ name, missing: null })),
        ]);
        const silent = new Set<string>();
        let verified = false;
        for (const { name, missing } of attempts) {
          if (silent.has(name)) continue;
          yield* git(
            repoRoot,
            [
              ...NO_HOOKS_ARGS,
              "fetch",
              "--quiet",
              "--no-recurse-submodules",
              // Delegated checkouts update only this remote's own tracking branches, and no FETCH_HEAD.
              ...(checkout === undefined
                ? missing === null
                  ? []
                  : ["--no-tags"]
                : ["--no-tags", "--no-write-fetch-head", "--refmap="]),
              ...(missing === null ? [] : ["--stdin"]),
              name,
              ...(checkout === undefined || missing !== null
                ? []
                : [`refs/heads/*:refs/remotes/${name}/*`]),
            ],
            {
              allowNonZeroExit: true,
              env: noHooksEnv,
              ...(missing === null ? {} : { stdin: `${missing.join("\n")}\n` }),
            },
          ).pipe(
            // A remote that stops answering should not keep the others from being tried.
            Effect.catchIf(
              (error) => isTimeoutError(error.cause),
              () => Effect.sync(() => silent.add(name)),
            ),
          );
          verified = yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]);
          if (verified) break;
        }
        if (!verified) {
          return yield* new HandoffMissingBaseError();
        }
      }
      // Older senders bundle no index; their moves reset the index to the tip as before.
      let sourceSnapshot = fetched;
      let sourceIndex = fetchedStaged;
      let hasStaged: boolean;
      if (checkout === undefined) {
        hasStaged =
          (yield* git(repoRoot, ["bundle", "list-heads", input.bundlePath, fetchedStaged], {
            allowNonZeroExit: true,
          })).stdout.trim() !== "";
      } else {
        const heads = (yield* git(repoRoot, ["bundle", "list-heads", input.bundlePath], {
          outputMode: "error",
        })).stdout
          .trim()
          .split(/\r?\n/);
        const snapshot = heads.find((line) => line.endsWith("/snapshot"));
        const id = snapshot?.match(
          /^[0-9a-f]+ refs\/t3code\/handoff\/([0-9a-f-]+)\/snapshot$/,
        )?.[1];
        sourceSnapshot = handoffRef(id ?? "", "snapshot");
        sourceIndex = handoffRef(id ?? "", "index");
        hasStaged = checkout.stagedCommit !== undefined;
        if (
          !id ||
          heads.length !== (hasStaged ? 2 : 1) ||
          snapshot !== `${input.snapshot} ${sourceSnapshot}` ||
          (hasStaged && !heads.includes(`${checkout.stagedCommit} ${sourceIndex}`))
        ) {
          return yield* new HandoffGitStepError({
            step: "bundle",
            detail: "Unexpected delegated checkout refs.",
          });
        }
      }
      // Registered before fetch: a failing fetch can still leave the refs behind.
      undo.push(
        Effect.forEach(temporaryRefs, (ref) =>
          git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", ref], {
            env: noHooksEnv,
          }).pipe(Effect.ignore),
        ),
      );
      yield* git(
        repoRoot,
        [
          ...NO_HOOKS_ARGS,
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          ...(checkout === undefined ? [] : ["--no-write-fetch-head"]),
          input.bundlePath,
          // Forced: a try cut off mid-apply (a quit or crash) leaves this ref behind, and a
          // retry's new snapshot is not a fast-forward of it.
          `+${sourceSnapshot}:${fetched}`,
          ...(hasStaged ? [`+${sourceIndex}:${fetchedStaged}`] : []),
          ...(extras.length ? [`+${fetchedBranches}:${fetchedBranches}`] : []),
        ],
        {
          env: checkout === undefined ? noHooksEnv : { ...noHooksEnv, GIT_ALLOW_PROTOCOL: "file" },
        },
      );
      if ((yield* out(repoRoot, ["rev-parse", fetched])) !== input.snapshot) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The bundle does not hold the snapshot it was sent with.",
        });
      }
      // The snapshot is the working tree on top of the tip, and of nothing else.
      const lineage = yield* out(repoRoot, ["rev-list", "--parents", "-n", "1", fetched]);
      if (
        checkout?.mode === "head"
          ? (yield* out(repoRoot, ["rev-parse", `${fetched}^{tree}`])) !==
            (yield* out(repoRoot, ["rev-parse", `${input.tip}^{tree}`]))
          : lineage !== `${input.snapshot} ${input.tip}`
      ) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The snapshot was not made on the commit it was sent with.",
        });
      }
      const stagedCommit = hasStaged ? yield* out(repoRoot, ["rev-parse", fetchedStaged]) : null;
      if (
        stagedCommit !== null &&
        (yield* out(repoRoot, ["rev-list", "--parents", "-n", "1", stagedCommit])) !==
          `${stagedCommit} ${input.tip}`
      ) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The staged changes were not made on the commit they were sent with.",
        });
      }
      if (extras.length > 0) {
        const parents = yield* out(repoRoot, ["rev-list", "--parents", "-n", "1", fetchedBranches]);
        const sent = new Set(parents.split(" ").slice(1));
        for (const extra of extras) {
          if (
            !sent.has(extra.commit) ||
            !extra.branch.startsWith(MOVED_BRANCH_PREFIX) ||
            !(yield* ok(repoRoot, ["check-ref-format", `refs/heads/${extra.branch}`]))
          ) {
            return yield* new HandoffGitStepError({
              step: "fetch",
              detail: "The bundle does not hold the subagent work it was sent with.",
            });
          }
        }
      }

      if (checkout !== undefined) {
        const trees = new Set([input.snapshot, input.tip, ...(stagedCommit ? [stagedCommit] : [])]);
        yield* Effect.forEach(trees, (oid) => boundExpansion(repoRoot, oid), {
          concurrency: 3,
          discard: true,
        });
      }
      // Plan and validate submodules before touching any branch or creating the worktree.
      const snapshotGitlinks = yield* listTreeGitlinks(repoRoot, input.snapshot);
      let submoduleMode: WorktreeSubmodules = "none";
      const plannedSubmodules: Array<PlannedSubmodule> = [];
      if (snapshotGitlinks.size > 0) {
        const tipGitlinks = yield* listTreeGitlinks(repoRoot, input.tip);
        const declaredByPath = yield* readGitmodules(repoRoot, input.snapshot);
        submoduleMode = yield* resolveDestinationSubmoduleMode(repoRoot, input.submodules);
        const fenced = input.fenced === true;
        const trustedHeadModules = fenced
          ? yield* readGitmodules(repoRoot, "HEAD")
          : yield* readGitmodules(repoRoot, "HEAD").pipe(
              Effect.orElseSucceed(() => new Map<string, SubmoduleDeclaration>()),
            );
        const trustedHeadGitlinks = fenced
          ? yield* listTreeGitlinks(repoRoot, "HEAD")
          : new Map<string, string>();
        const baseRemoteUrl = yield* readBaseRemoteUrl(repoRoot, input.branch);
        const skippedUncommittedChanges: Array<string> = [];
        const updateNoneUncommittedChanges: Array<string> = [];

        for (const [subPath, snapshotSha] of snapshotGitlinks) {
          const decl = declaredByPath.get(subPath);
          if (decl === undefined) {
            if (tipGitlinks.get(subPath) !== snapshotSha) {
              return yield* new HandoffGitStepError({
                step: "submodule",
                detail: `${subPath} is an embedded git repository without a .gitmodules entry and cannot be moved.`,
              });
            }
            continue;
          }
          const valid = yield* requireValidDeclaration(decl, subPath);
          if (submoduleMode === "none") {
            if (tipGitlinks.get(subPath) !== snapshotSha) {
              skippedUncommittedChanges.push(subPath);
            }
            continue;
          }

          const headDecl = trustedHeadModules.get(subPath);
          const nameMatchesTrustedHead = headDecl !== undefined && headDecl.name === valid.name;
          let localConfiguredUpdate: string | null = null;
          if (nameMatchesTrustedHead) {
            const localUpdateResult = yield* git(
              repoRoot,
              ["config", "--local", "--includes", "--get", "--", `submodule.${valid.name}.update`],
              { allowNonZeroExit: true },
            );
            if (localUpdateResult.exitCode === 0 && localUpdateResult.stdout.trim() !== "") {
              localConfiguredUpdate = localUpdateResult.stdout.trim();
            }
          }
          const skipByUpdateNone =
            localConfiguredUpdate !== null
              ? localConfiguredUpdate === "none"
              : decl.updateNone === true;
          if (skipByUpdateNone) {
            if (tipGitlinks.get(subPath) !== snapshotSha) {
              updateNoneUncommittedChanges.push(subPath);
            }
            continue;
          }

          const resolvedSnapshotUrl = yield* resolveDeclaredUrl(
            baseRemoteUrl,
            valid.url,
            subPath,
            repoRoot,
          );
          const resolvedHeadUrl =
            headDecl !== undefined && headDecl.invalidReason === undefined && headDecl.url !== null
              ? resolveRelativeSubmoduleUrl(baseRemoteUrl, headDecl.url, path, repoRoot)
              : null;
          let localConfiguredUrl: string | null = null;
          if (nameMatchesTrustedHead) {
            const localUrlResult = yield* git(
              repoRoot,
              ["config", "--local", "--get", "--", `submodule.${valid.name}.url`],
              { allowNonZeroExit: true },
            );
            if (localUrlResult.exitCode === 0 && localUrlResult.stdout.trim() !== "") {
              localConfiguredUrl = localUrlResult.stdout.trim();
            }
          }

          const urlMatchesTrustedHead =
            resolvedHeadUrl !== null && resolvedHeadUrl === resolvedSnapshotUrl;
          const urlMatchesLocalConfig =
            nameMatchesTrustedHead &&
            localConfiguredUrl !== null &&
            localConfiguredUrl === resolvedSnapshotUrl;
          if (fenced && !urlMatchesTrustedHead && !urlMatchesLocalConfig) {
            return yield* new HandoffGitStepError({
              step: "submodule",
              detail: `Submodule ${subPath} was added or its URL changed, which requires a full-access link.`,
            });
          }

          const effectiveUrl =
            urlMatchesTrustedHead &&
            nameMatchesTrustedHead &&
            localConfiguredUrl !== null &&
            isSafeSubmoduleUrl(localConfiguredUrl)
              ? localConfiguredUrl
              : resolvedSnapshotUrl;
          plannedSubmodules.push({
            name: valid.name,
            path: subPath,
            sha: snapshotSha,
            url: effectiveUrl,
            trustedParent: !fenced || trustedHeadGitlinks.get(subPath) === snapshotSha,
          });
        }

        if (skippedUncommittedChanges.length > 0) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `This move changes submodule ${skippedUncommittedChanges.join(", ")}, but worktree submodules are set to Skip here. Enable submodules in project settings, then move again.`,
          });
        }
        if (updateNoneUncommittedChanges.length > 0) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `This move changes submodule ${updateNoneUncommittedChanges.join(", ")}, which is configured with update = none. Commit the submodule change or override its update setting, then move again.`,
          });
        }
        const plannedOverlap = findSubmoduleOverlap(plannedSubmodules, "");
        if (plannedOverlap !== null) {
          return yield* new HandoffGitStepError({ step: "submodule", detail: plannedOverlap });
        }
      }

      const { branch, worktreePath } = yield* repoLocks.withLock(
        resolvedCommonDir,
        Effect.gen(function* () {
          // A returning subagent branch follows the same fast-forward and rollback rules
          // as the thread's own branch. The thread's branch stays with a checkout that already
          // has it, whatever its commit there, and the moved work arrives detached.
          let targetBranch = input.branch;
          const branches = [
            ...extras,
            ...(input.branch === null ? [] : [{ branch: input.branch, commit: input.tip }]),
          ];
          for (const { branch: name, commit } of branches) {
            const ref = `refs/heads/${name}`;
            // A checkout can claim the branch without moving its tip. Check again on undo.
            const branchAvailable = Effect.gen(function* () {
              let available = true;
              yield* streamNullRecords(
                repoRoot,
                ["worktree", "list", "--porcelain", "-z"],
                (field) => {
                  if (field === `branch ${ref}`) available = false;
                },
              );
              return available;
            });
            const existing = yield* git(repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
              allowNonZeroExit: true,
            });
            const previous = existing.exitCode === 0 ? existing.stdout.trim() : null;
            if (!(yield* branchAvailable)) {
              if (name === targetBranch) {
                targetBranch = null;
                continue;
              }
              if (previous === commit) continue;
              return yield* new HandoffBranchCheckedOutError({ branch: name });
            }
            if (previous === commit) continue;
            const canAdvance =
              previous === null ||
              (yield* ok(repoRoot, ["merge-base", "--is-ancestor", previous, commit]));
            if (!canAdvance) {
              return yield* new HandoffBranchDivergedError({ branch: name });
            }
            // Register undo only for a successful compare-and-swap. A later change wins.
            const restore = previous === null ? ["-d", ref, commit] : [ref, previous, commit];
            yield* Effect.uninterruptible(
              git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", ref, commit, previous ?? ""], {
                env: noHooksEnv,
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    undo.push(
                      git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", ...restore], {
                        env: noHooksEnv,
                      }).pipe(Effect.when(branchAvailable), Effect.ignore),
                    );
                  }),
                ),
              ),
            );
          }
          const worktreePath = yield* folderLock.withPermit(
            Effect.gen(function* () {
              // Git keeps a worktree whose folder was deleted or is on an unplugged drive. Its path
              // is refused, and the removal below would drop that record with its only commit.
              const parent = path.dirname(input.worktreePath);
              yield* fileSystem.makeDirectory(parent, { recursive: true }).pipe(Effect.ignore);
              const realParent = yield* fileSystem
                .realPath(parent)
                .pipe(Effect.orElseSucceed(() => parent));
              const registered = new Set<string>();
              yield* streamNullRecords(
                repoRoot,
                ["worktree", "list", "--porcelain"],
                (line) => {
                  if (line.startsWith("worktree "))
                    registered.add(path.resolve(line.slice("worktree ".length)).toLowerCase());
                },
                { separator: "\n" },
              );
              const taken = (target: string) =>
                registered.has(path.join(realParent, path.basename(target)).toLowerCase())
                  ? Effect.succeed(true)
                  : fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
              // Chosen under the lock: another move of the same branch may have just taken the folder.
              // A delegated checkout keeps its exact path: its removal knows the worktree by that name.
              const worktreePath =
                checkout === undefined && (yield* taken(input.worktreePath))
                  ? `${input.worktreePath}-${input.handoffId.slice(0, 8)}`
                  : input.worktreePath;
              // The removal below is forced, so it must never meet a checkout that was already there.
              if (yield* taken(worktreePath)) {
                return yield* new HandoffGitStepError({
                  step: "worktree",
                  detail: "A checkout already sits where this one would go.",
                });
              }
              // Registered first: a failing checkout leaves the worktree behind.
              undo.push(
                git(repoRoot, [...NO_HOOKS_ARGS, "worktree", "remove", "--force", worktreePath], {
                  env: noHooksEnv,
                }).pipe(Effect.ignore),
              );
              // Create without checking out first so worktree-scoped includeIf hooks are read before
              // any checkout runs inside the new worktree.
              yield* git(
                repoRoot,
                [
                  ...NO_HOOKS_ARGS,
                  ...(targetBranch === null
                    ? ["worktree", "add", "--no-checkout", "--detach", worktreePath, input.tip]
                    : ["worktree", "add", "--no-checkout", worktreePath, targetBranch]),
                ],
                { env: noHooksEnv },
              );
              return worktreePath;
            }),
          );
          // The branch may have moved between the check above and the checkout.
          if ((yield* out(worktreePath, ["rev-parse", "HEAD"])) !== input.tip) {
            return yield* new HandoffGitStepError({
              step: "worktree",
              detail: "The branch moved while the handed-off work was being checked out.",
            });
          }
          return { branch: targetBranch, worktreePath };
        }).pipe(Effect.onError(() => rollback)),
      );

      // Re-read hooks in the new worktree before checking out so worktree-scoped includeIf
      // configs (gitdir:/onbranch:) are suppressed prior to the first checkout.
      const worktreeHookDisables = Array.from(
        new Map([
          ...HOOK_EVENT_DISABLES,
          ...hookDisables,
          ...(yield* readConfiguredHookDisables(worktreePath)),
        ]).entries(),
      );
      const worktreeNoHooksEnv = withGitConfigs(
        { GIT_LFS_SKIP_SMUDGE: "1" },
        [
          ["core.hooksPath", "/dev/null"],
          ...worktreeHookDisables,
          ["submodule.recurse", "false"],
          // LFS files land as pointers: no filter runs, so nothing is downloaded from an
          // address the sent `.lfsconfig` names, and a machine without git-lfs still checks out.
          ["filter.lfs.smudge", ""],
          ["filter.lfs.process", ""],
          ["filter.lfs.required", "false"],
        ],
        hostPlatform,
      );
      // The working tree as it was, untracked files included, then submodules, then
      // the index as the sender had it staged (or the tip) so the changes show as uncommitted.
      // A sparse checkout would otherwise leave out handed-off files outside its patterns.
      const snapshotHasFiles =
        (yield* git(worktreePath, ["ls-tree", "-z", "--name-only", input.snapshot])).stdout !== "";
      if (snapshotHasFiles) {
        yield* git(
          worktreePath,
          [
            ...NO_HOOKS_ARGS,
            "checkout",
            "--no-overlay",
            "--ignore-skip-worktree-bits",
            input.snapshot,
            "--",
            ".",
          ],
          { env: worktreeNoHooksEnv },
        );
      }
      if (submoduleMode !== "none" && plannedSubmodules.length > 0) {
        yield* checkOutAndVerifySubmodules(
          worktreePath,
          plannedSubmodules,
          submoduleMode,
          input.fenced === true,
          worktreeHookDisables,
          "",
          0,
        );
      }
      // By path, so the index is reset without writing the branch someone may have moved since.
      yield* git(
        worktreePath,
        [
          ...NO_HOOKS_ARGS,
          ...(snapshotHasFiles ? [] : ["-c", "core.sparseCheckout=false"]),
          "reset",
          "--quiet",
          stagedCommit ?? input.tip,
          "--",
          ".",
        ],
        { env: worktreeNoHooksEnv },
      );
      yield* Effect.forEach(temporaryRefs, (ref) =>
        git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", ref], {
          env: noHooksEnv,
        }).pipe(Effect.ignore),
      );
      return { worktreePath, branch, undo: repoLocks.withLock(resolvedCommonDir, rollback) };
      // An interrupted apply is taken back like a failed one.
    }).pipe(
      Effect.onError(() =>
        rolledBack
          ? Effect.void
          : commonDir === null
            ? rollback
            : repoLocks.withLock(commonDir, rollback),
      ),
    );
  });

  const applyDelegatedCheckout: HandoffGit["Service"]["applyDelegatedCheckout"] = Effect.fn(
    "HandoffGit.applyDelegatedCheckout",
  )(function* (input) {
    const { checkout, repoRoot, bundlePath, checkoutId } = input;
    if (!isCheckout(checkout) || !/^[a-zA-Z0-9-]+$/.test(checkoutId)) {
      return yield* new HandoffGitStepError({
        step: "metadata",
        detail: "Invalid delegated checkout metadata.",
      });
    }
    const hash = yield* hashBundle(bundlePath);
    if (
      hash.bundleSha256 !== checkout.bundleSha256 ||
      hash.bundleByteSize !== checkout.bundleByteSize
    )
      return yield* new HandoffGitStepError({
        step: "bundle",
        detail: "Delegated checkout bundle digest or size mismatch.",
      });
    const worktreePath = path.join(input.worktreesRoot, delegatedWorktreeName(checkoutId));
    const applied = yield* apply(
      {
        repoRoot,
        bundlePath,
        worktreePath,
        handoffId: checkoutId,
        tip: checkout.headCommit,
        snapshot: checkout.snapshotCommit,
        branch: null,
        fenced: input.fenced,
        submodules: input.submodules,
      },
      checkout,
    );
    const admin = yield* outPath(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.onError(() => applied.undo),
    );
    return { worktreePath, gitDirName: path.basename(admin) };
  });

  const removeDelegatedCheckout: HandoffGit["Service"]["removeDelegatedCheckout"] = Effect.fn(
    "HandoffGit.removeDelegatedCheckout",
  )(function* (input) {
    const { repoRoot, worktreePath, checkoutId, gitDirName } = input;
    const name = delegatedWorktreeName(checkoutId);
    const refused = new HandoffGitStepError({
      step: "worktree",
      detail: "The delegated checkout is no longer the owned worktree.",
    });
    if (
      path.basename(worktreePath) !== name ||
      (gitDirName !== null && path.basename(gitDirName) !== gitDirName)
    )
      return yield* refused;
    const common = yield* commonDirOf(repoRoot);
    const admin = path.join(common, "worktrees", gitDirName ?? name);
    const exists = yield* lstatIfExists(worktreePath);
    const adminInfo = yield* lstatIfExists(admin);
    if (!exists && !adminInfo) return;
    if (
      adminInfo?.type !== "Directory" ||
      (yield* lstatIfExists(path.dirname(admin)))?.type !== "Directory" ||
      (exists && (yield* lstatIfExists(path.join(worktreePath, ".git")))?.type !== "File")
    )
      return yield* refused;
    const canonicalComparisonPath = (value: string) =>
      fileSystem.realPath(value).pipe(
        Effect.catch(() =>
          fileSystem
            .realPath(path.dirname(value))
            .pipe(Effect.map((parent) => path.join(parent, path.basename(value)))),
        ),
        Effect.orElseSucceed(() => path.resolve(value)),
        Effect.map((resolved) => {
          const normalized = path.resolve(resolved);
          return hostPlatform === "win32" ? normalized.toLowerCase() : normalized;
        }),
      );
    const backlink = yield* fileSystem
      .readFileString(path.join(admin, "gitdir"))
      .pipe(Effect.mapError(() => refused));
    const expectedWorktree = yield* canonicalComparisonPath(worktreePath);
    const expectedAdmin = yield* canonicalComparisonPath(admin);
    const resolvedBacklink = yield* canonicalComparisonPath(path.resolve(admin, backlink.trim()));
    if (
      resolvedBacklink !== path.join(expectedWorktree, ".git") ||
      (exists &&
        (exists.type !== "Directory" ||
          (yield* canonicalComparisonPath(
            yield* outPath(worktreePath, ["rev-parse", "--absolute-git-dir"]),
          )) !== expectedAdmin))
    )
      return yield* refused;
    const env = yield* noHooksEnvFor(repoRoot);
    yield* repoLocks
      .withLock(
        common,
        removeLinkedWorktree({
          operation: "HandoffGit.removeDelegatedCheckout",
          cwd: repoRoot,
          worktreePath,
          force: true,
          execute: input.execute,
          run: (args, cwd) => git(cwd, [...NO_HOOKS_ARGS, ...args], { env }),
        }),
      )
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) => new HandoffGitStepError({ step: "worktree", cause })),
      );
  });

  return HandoffGit.of({
    canPack,
    baseRemote,
    pack: Effect.fn("HandoffGit.pack")((input) =>
      pack(input).pipe(Effect.map(({ staged: _staged, ...handoff }) => handoff)),
    ),
    apply,
    mirrorServes,
    sendToMirror,
    fetchFromMirror,
    deleteFromMirror,
    packDelegatedCheckout,
    applyDelegatedCheckout,
    removeDelegatedCheckout,
  });
});

export const layer = Layer.effect(HandoffGit, make);
