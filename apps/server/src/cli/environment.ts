import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ENVIRONMENT_NAME_MAX_LENGTH,
  type HostCapabilities,
  normalizeEnvironmentTags,
  parseEnvironmentTagInput,
} from "@t3tools/contracts/environment";
import {
  PeerLinkError,
  peerLinkFailureKind,
  type PeerLinkSummary,
  type PeerLinkBackResult,
} from "@t3tools/contracts/peerLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveServerEnvironmentLabel } from "../environment/ServerEnvironmentLabel.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import {
  authLocationFlags,
  baseDirFlag,
  type CliAuthLocationFlags,
  resolveCliAuthConfig,
} from "./config.ts";
import { readSettingsObject, resolveSettingsPaths, updateSettingsFile } from "./theme.ts";

/** A refused or unreachable link is an expected outcome: print its message, not a stack. */
const asUserError = <A, E, R>(effect: Effect.Effect<A, E | PeerLinkError, R>) =>
  effect.pipe(
    Effect.catchIf(Schema.is(PeerLinkError), (error) =>
      Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
    ),
  );

const layerPeerLinks = PeerLinks.layer.pipe(
  Layer.provide(Layer.mergeAll(ServerSecretStore.layer, SqlitePersistence.layerCliConfig)),
  Layer.provideMerge(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
  Layer.provide(
    ServerSettings.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSecretStore.layer,
          SqlitePersistence.layerCliConfig,
          ManagedPolicy.layer,
        ),
      ),
    ),
  ),
);

/**
 * Links live in this environment's database and secret store, so these
 * commands work whether or not its server is running.
 */
const runWithPeerLinks = Effect.fn("environment.runWithPeerLinks")(function* <A, E>(
  flags: CliAuthLocationFlags,
  run: (links: PeerLinks.PeerLinks["Service"]) => Effect.Effect<A, E>,
  options?: { readonly quietLogs?: boolean },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, options);
  return yield* PeerLinks.PeerLinks.pipe(
    Effect.flatMap(run),
    asUserError,
    Effect.provide(
      layerPeerLinks.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(
          Layer.succeed(References.MinimumLogLevel, options?.quietLogs ? "Error" : config.logLevel),
        ),
      ),
    ),
  );
});

/**
 * Links, and asks linked environments to link back. The pairing code for a link back is minted in
 * this environment's database, and the linked one signs in with it at this environment's server,
 * which must be running at the address given or at one of its own.
 */
/**
 * This process serves nothing. A peer can only dial what the running server bound, and the port
 * this process resolved is whichever one was free.
 */
const layerRunningServerEndpoints = Layer.effect(
  DirectEndpoints.DirectEndpoints,
  Effect.gen(function* () {
    const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const networkInterfaces = yield* HostProcess.NetworkInterfaces;
    const resolve = Effect.fn("environment.runningServerEndpoints")(function* () {
      const running = yield* readLiveServerRuntimeState(serverRuntimeStatePath).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      if (Option.isNone(running)) return [];
      const { host, port } = running.value;
      return DirectEndpoints.resolveBoundEndpoints({
        platform,
        host,
        port,
        interfaces: networkInterfaces(),
      });
    });
    return DirectEndpoints.DirectEndpoints.of({
      resolve,
      resolveAvailable: resolve,
      subscribeChanges: Effect.succeed(Stream.never),
    });
  }),
);

const runWithLinkBack = Effect.fn("environment.runWithLinkBack")(function* <A, E>(
  flags: CliAuthLocationFlags,
  run: (
    links: PeerLinks.PeerLinks["Service"],
    pairing: PeerClientPairing.PeerClientPairing["Service"],
  ) => Effect.Effect<A, E>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel);
  return yield* Effect.all([PeerLinks.PeerLinks, PeerClientPairing.PeerClientPairing]).pipe(
    Effect.flatMap(([links, pairing]) => run(links, pairing)),
    asUserError,
    Effect.provide(
      PeerClientPairing.layer.pipe(
        Layer.provide(layerRunningServerEndpoints),
        Layer.provideMerge(layerPeerLinks),
        Layer.provide(EnvironmentAuth.layerRuntime),
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
      ),
    ),
  );
});

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const encodeLinks = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.toEncoded(Schema.Unknown))),
);

/** One line of what a peer last said of its machine, such as `linux x64; gpu cuda; runtimes docker`. */
const describeMachine = (link: PeerLinkSummary) => {
  const capabilities: HostCapabilities = link.hostCapabilities ?? {};
  const parts = [
    ...(link.platform === undefined ? [] : [`${link.platform.os} ${link.platform.arch}`]),
    ...(capabilities.guiSession === undefined
      ? []
      : [capabilities.guiSession ? "desktop session" : "no desktop session"]),
    ...[
      ["gpu", capabilities.gpu],
      ["virtualization", capabilities.virtualization],
      ["runtimes", capabilities.runtimes],
    ].flatMap(([name, values]) =>
      values !== undefined && typeof values !== "string" && values.length > 0
        ? [`${name} ${values.join(", ")}`]
        : [],
    ),
    ...(capabilities.deviceApproval === undefined
      ? []
      : [`device approval ${capabilities.deviceApproval}`]),
  ];
  return parts.length === 0 ? "" : `\n  ${parts.join("; ")}`;
};

const formatLinks = (links: ReadonlyArray<PeerLinkSummary>) =>
  links.length === 0
    ? "No linked environments.\n"
    : `${links
        .map(
          (link) =>
            `${link.label} (${link.environmentId})\n  ${link.status}, access ${link.access}, expires ${DateTime.formatIso(link.expiresAt)}\n  ${link.urls.join(", ")}${describeMachine(link)}${link.tags === undefined || link.tags.length === 0 ? "" : `\n  tags: ${link.tags.join(", ")}`}${link.lastError === null ? "" : `\n  last error: ${link.lastError}`}`,
        )
        .join("\n\n")}\n`;

const LINK_BACK_UNSUPPORTED = {
  link_access: (label: string) =>
    `Only a full-access link can ask ${label} to link back. Link it with --access full-access first.`,
  version: (label: string) =>
    `${label} runs a T3 Code version that cannot link back. Update it, then try again.`,
  refused: (label: string) => `${label} refused to link back here.`,
  unreachable: (label: string) => `${label} did not answer.`,
  no_reachable_address: (label: string, urlFlag: string) =>
    `This environment has no https or Tailscale address ${label} could reach. Pass one with ${urlFlag}.`,
} as const;

/** Says how a link back went, and whether it leaves the other environment linked here. */
const describeLinkBack = (label: string, result: PeerLinkBackResult, urlFlag = "--url") => {
  switch (result.kind) {
    case "linked":
      return {
        linked: true,
        text:
          result.alreadyLinked === true
            ? `${label} already links here; that link was left as it is.`
            : `${label} now links here.`,
      };
    case "unsupported":
      return { linked: false, text: LINK_BACK_UNSUPPORTED[result.reason](label, urlFlag) };
    case "failed":
      return {
        linked: false,
        text: `${label} could not link back: ${FAILURE_KIND_LABELS[result.failure]}${result.detail === null ? "" : `: ${result.detail}`}`,
      };
  }
};

export class EnvironmentLinkBackError extends Schema.TaggedError<EnvironmentLinkBackError>()(
  "EnvironmentLinkBackError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const reciprocalAccessFlag = Flag.Literals("reciprocal-access", AuthMcpClientAccess.literals).pipe(
  Flag.withDescription(
    "After linking, have the other environment link back here with this access. Needs --access full-access.",
  ),
  Flag.optional,
);

const ownUrlFlag = (name: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(
      "Where the other environment can reach this one (https, or a Tailscale address). Defaults to this machine's own.",
    ),
    Flag.atLeast(0),
  );

export class EnvironmentLinkUsageError extends Schema.TaggedError<EnvironmentLinkUsageError>()(
  "EnvironmentLinkUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class EnvironmentLinkBatchError extends Schema.TaggedError<EnvironmentLinkBatchError>()(
  "EnvironmentLinkBatchError",
  { failed: Schema.Number, total: Schema.Number },
) {
  override get message(): string {
    return `${this.failed} of ${this.total} environments were not linked.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** Pairings a batch opens at once, so a fleet is not signed in to all at the same moment. */
const LINK_BATCH_CONCURRENCY = 4;

const FAILURE_KIND_LABELS = {
  unreachable: "unreachable",
  code_refused: "code refused",
  wrong_environment: "wrong environment answered",
  other: "failed",
} as const;

/**
 * How a result line names its entry: the address's origin, since a username,
 * password, path or query in it may be a credential and stdout is kept in logs.
 */
const linkBatchEntryName = (entry: { readonly line: number; readonly url: string }) => {
  const parsed = URL.parse(entry.url);
  return parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")
    ? parsed.origin
    : `line ${entry.line}`;
};

/** One `<url> <pairing-code>` per line; blank lines and `#` comments are skipped. */
const parseLinkBatch = (text: string) =>
  text.split(/\r?\n/).flatMap((raw, index) => {
    const fields = raw.trim().split(/\s+/);
    if (raw.trim().length === 0 || raw.trim().startsWith("#")) return [];
    const [url, pairingCode] = fields;
    return [
      url !== undefined && pairingCode !== undefined && fields.length === 2
        ? { line: index + 1, url, pairingCode }
        : { line: index + 1, url: url ?? "", pairingCode: null },
    ];
  });

const linkBatch = Effect.fn("environment.linkBatch")(function* (
  links: PeerLinks.PeerLinks["Service"],
  text: string,
  access: AuthMcpClientAccess,
) {
  const entries = parseLinkBatch(text);
  if (entries.length === 0) {
    return yield* new EnvironmentLinkUsageError({
      detail: "Nothing to link: expected lines of `<url> <pairing-code>`.",
    });
  }
  // Results never include a pairing code, only where it was sent.
  const outcomes = yield* Effect.forEach(
    entries,
    (entry) =>
      entry.pairingCode === null
        ? Effect.succeed({
            linked: false,
            text: `line ${entry.line}: failed: expected \`<url> <pairing-code>\``,
          })
        : links.linkUnlessLinked({ url: entry.url, pairingCode: entry.pairingCode, access }).pipe(
            Effect.map(({ link, alreadyLinked }) => ({
              linked: true,
              text: alreadyLinked
                ? `${linkBatchEntryName(entry)}: already linked as ${link.label} (${link.environmentId}), left as it is`
                : `${linkBatchEntryName(entry)}: linked ${link.label} (${link.environmentId}) with ${link.access} access`,
            })),
            Effect.catch((error) =>
              Effect.succeed({
                linked: false,
                text: `${linkBatchEntryName(entry)}: ${FAILURE_KIND_LABELS[peerLinkFailureKind(error)]}: ${error.message}`,
              }),
            ),
          ),
    { concurrency: LINK_BATCH_CONCURRENCY },
  );
  const failed = outcomes.filter((outcome) => !outcome.linked).length;
  yield* Console.log(
    `${outcomes.map((outcome) => outcome.text).join("\n")}\n\n${outcomes.length - failed} of ${outcomes.length} linked.\n`,
  );
  if (failed > 0) {
    return yield* new EnvironmentLinkBatchError({ failed, total: outcomes.length });
  }
});

const readLinkBatch = Effect.fn("environment.readLinkBatch")(function* (from: string) {
  if (from === "-") {
    return yield* Stdio.Stdio.pipe(
      Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(yield* expandHomePath(from));
});

const environmentLinkCommand = Command.make("link", {
  ...authLocationFlags,
  url: Argument.String("url").pipe(
    Argument.withDescription(
      "Where the other environment answers: its T3 Connect, Tailscale, LAN or loopback address.",
    ),
    Argument.optional,
  ),
  alternateUrl: Flag.String("url").pipe(
    Flag.withDescription(
      "Another address for the same environment. An encrypted one is used instead of a plain http LAN address.",
    ),
    Flag.atLeast(0),
  ),
  pairingCode: Flag.String("pairing-code").pipe(
    Flag.withDescription("A pairing code from the other environment (`t3 pair` there)."),
    Flag.optional,
  ),
  from: Flag.String("from").pipe(
    Flag.withDescription(
      "Link several environments: a file with one `<url> <pairing-code>` per line, or - for stdin. Environments already linked are left as they are.",
    ),
    Flag.optional,
  ),
  access: Flag.Literals("access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription(
      "What this environment's agents may do there: read-only, or the broadest runtime mode.",
    ),
    Flag.withDefault("approval-required" as const),
  ),
  reciprocalAccess: reciprocalAccessFlag,
  reciprocalUrl: ownUrlFlag("reciprocal-url"),
}).pipe(
  Command.withDescription(
    "Link another T3 Code environment, so agents here can work there. It shows up there under Clients in Settings → Sharing & access, where it can be revoked.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.from)) {
        if (
          Option.isSome(flags.url) ||
          Option.isSome(flags.pairingCode) ||
          flags.alternateUrl.length > 0
        ) {
          return yield* new EnvironmentLinkUsageError({
            detail: "--from takes its addresses and pairing codes from the file.",
          });
        }
        if (Option.isSome(flags.reciprocalAccess)) {
          return yield* new EnvironmentLinkUsageError({
            detail: "--reciprocal-access links one environment back; it does not take --from.",
          });
        }
        const text = yield* readLinkBatch(flags.from.value);
        return yield* runWithPeerLinks(flags, (links) => linkBatch(links, text, flags.access));
      }
      if (Option.isNone(flags.url) || Option.isNone(flags.pairingCode)) {
        return yield* new EnvironmentLinkUsageError({
          detail: "Give an address and --pairing-code, or --from <file>.",
        });
      }
      const url = flags.url.value;
      const pairingCode = flags.pairingCode.value;
      const linkThere = Effect.fn("environment.linkThere")(function* (
        links: PeerLinks.PeerLinks["Service"],
      ) {
        const linked = yield* links.link({
          url,
          alternateUrls: flags.alternateUrl,
          pairingCode,
          access: flags.access,
        });
        yield* Console.log(
          `Linked ${linked.label} (${linked.environmentId}) with ${linked.access} access, until ${DateTime.formatIso(linked.expiresAt)}.\n`,
        );
        return linked;
      });
      if (Option.isNone(flags.reciprocalAccess)) {
        return yield* runWithPeerLinks(flags, (links) => linkThere(links).pipe(Effect.asVoid));
      }
      if (flags.access !== "full-access") {
        return yield* new EnvironmentLinkUsageError({
          detail: "--reciprocal-access requires --access full-access.",
        });
      }
      const reciprocalAccess = flags.reciprocalAccess.value;
      return yield* runWithLinkBack(flags, (links, pairing) =>
        Effect.gen(function* () {
          const linked = yield* linkThere(links);
          // The link there stands whatever the link back does.
          const back = yield* pairing.linkBack({
            environmentId: linked.environmentId,
            access: reciprocalAccess,
            urls: flags.reciprocalUrl,
          });
          const outcome = describeLinkBack(linked.label, back, "--reciprocal-url");
          yield* Console.log(`${outcome.text}\n`);
          if (!outcome.linked) {
            return yield* new EnvironmentLinkBackError({
              detail: `Linked ${linked.label}, but it did not link back.`,
            });
          }
        }),
      );
    }),
  ),
);

const environmentListCommand = Command.make("list", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("List linked environments and whether each answers now."),
  Command.withHandler((flags) =>
    runWithPeerLinks(
      flags,
      (links) =>
        Effect.gen(function* () {
          const listed = yield* links.listFresh;
          yield* Console.log(flags.json ? `${yield* encodeLinks(listed)}\n` : formatLinks(listed));
        }),
      { quietLogs: flags.json },
    ),
  ),
);

const environmentLinkBackCommand = Command.make("link-back", {
  ...authLocationFlags,
  environmentId: Argument.String("environment-id").pipe(
    Argument.withDescription("The linked environment's id, from `t3 environment list`."),
    Argument.withSchema(Schema.String.pipe(Schema.decodeTo(Schema.toType(EnvironmentId)))),
  ),
  access: Flag.Literals("access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription("What the other environment's agents may do here."),
  ),
  url: ownUrlFlag("url"),
}).pipe(
  Command.withDescription(
    "Have an environment this one links to at full access link back here, so its agents can work here too. The link there is left as it is.",
  ),
  Command.withHandler((flags) =>
    runWithLinkBack(flags, (links, pairing) =>
      Effect.gen(function* () {
        const back = yield* pairing.linkBack({
          environmentId: flags.environmentId,
          access: flags.access,
          urls: flags.url,
        });
        const stored = yield* links.get(flags.environmentId);
        const label = Option.isSome(stored) ? stored.value.label : flags.environmentId;
        const outcome = describeLinkBack(label, back);
        if (!outcome.linked) return yield* new EnvironmentLinkBackError({ detail: outcome.text });
        yield* Console.log(`${outcome.text}\n`);
      }),
    ),
  ),
);

const environmentUnlinkCommand = Command.make("unlink", {
  ...authLocationFlags,
  environmentId: Argument.String("environment-id").pipe(
    Argument.withDescription("The linked environment's id, from `t3 environment list`."),
    Argument.withSchema(Schema.String.pipe(Schema.decodeTo(Schema.toType(EnvironmentId)))),
  ),
}).pipe(
  Command.withDescription(
    "Forget a linked environment here, and end its session there when that environment answers.",
  ),
  Command.withHandler((flags) =>
    runWithPeerLinks(flags, (links) =>
      Effect.gen(function* () {
        const { removed, endedThere } = yield* links.unlink(flags.environmentId);
        yield* Console.log(
          !removed
            ? `No linked environment ${flags.environmentId}.\n`
            : endedThere
              ? `Forgot ${flags.environmentId} and ended its session there.\n`
              : `Forgot ${flags.environmentId}. It did not answer, so revoke it in that environment's Sharing & access to end its session there.\n`,
        );
      }),
    ),
  ),
);

export class EnvironmentNameUsageError extends Schema.TaggedError<EnvironmentNameUsageError>()(
  "EnvironmentNameUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/**
 * Writes `environmentName` in settings.json, so it works with the server stopped; a running
 * server reads the file as it is saved and renames itself on every connected client.
 */
const environmentNameCommand = Command.make("name", {
  baseDir: baseDirFlag,
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription("Use the machine's name again."),
    Flag.withDefault(false),
  ),
  name: Argument.String("name").pipe(
    Argument.withDescription("The new name. Leave it out to show the current one."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription("Show or change this environment's name on every device."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      const name = Option.map(flags.name, (value) => value.trim());
      if (flags.reset && Option.isSome(name)) {
        return yield* new EnvironmentNameUsageError({
          detail: "Pass a name or --reset, not both.",
        });
      }
      if (flags.reset) {
        yield* updateSettingsFile(settingsPath, ({ environmentName: _name, ...rest }) => rest);
        yield* Console.log("This environment uses its machine name again.\n");
        return;
      }
      if (Option.isNone(name)) {
        const { settings } = yield* readSettingsObject(settingsPath);
        const saved =
          typeof settings.environmentName === "string" ? settings.environmentName.trim() : "";
        if (saved.length > 0) {
          yield* Console.log(`${saved}\n`);
          return;
        }
        const machineName = yield* resolveServerEnvironmentLabel({ cwdBaseName: "" }).pipe(
          Effect.provide(ProcessRunner.layer),
        );
        yield* Console.log(`${machineName} (the machine name)\n`);
        return;
      }
      if (name.value.length === 0 || name.value.length > ENVIRONMENT_NAME_MAX_LENGTH) {
        return yield* new EnvironmentNameUsageError({
          detail: `Use a name of 1 to ${ENVIRONMENT_NAME_MAX_LENGTH} characters, or --reset for the machine name.`,
        });
      }
      yield* updateSettingsFile(settingsPath, (settings) => ({
        ...settings,
        environmentName: name.value,
      }));
      yield* Console.log(`Renamed this environment to ${name.value}.\n`);
    }),
  ),
);

export class EnvironmentTagsUsageError extends Schema.TaggedError<EnvironmentTagsUsageError>()(
  "EnvironmentTagsUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const readEnvironmentTags = Effect.fn("environment.readEnvironmentTags")(function* (
  settingsPath: string,
) {
  const { settings } = yield* readSettingsObject(settingsPath);
  const saved = settings.environmentTags;
  return Array.isArray(saved)
    ? normalizeEnvironmentTags(saved.filter((tag): tag is string => typeof tag === "string"))
    : [];
});

const printTags = (tags: ReadonlyArray<string>) =>
  Console.log(tags.length === 0 ? "No tags.\n" : `${tags.join(" ")}\n`);

const environmentTagsListCommand = Command.make("list", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Show this environment's tags."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      yield* printTags(yield* readEnvironmentTags(settingsPath));
    }),
  ),
);

/**
 * Writes `environmentTags` in settings.json, so it works with the server stopped; a running
 * server reads the file as it is saved, and linked environments see the tags on their next read.
 */
const environmentTagsSetCommand = Command.make("set", {
  baseDir: baseDirFlag,
  tags: Argument.String("tag").pipe(
    Argument.withDescription("Tags such as `gpu` or `home-lab`, replacing the current ones."),
    Argument.atLeast(1),
  ),
}).pipe(
  Command.withDescription("Replace this environment's tags, so agents can pick it by them."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { tags, invalid } = parseEnvironmentTagInput(flags.tags.join(" "));
      if (invalid.length > 0) {
        return yield* new EnvironmentTagsUsageError({
          detail: `Not a tag: ${invalid.join(", ")}. Use lowercase letters, digits, ".", "_" or "-", starting with a letter or digit, up to 32 characters.`,
        });
      }
      const saved = normalizeEnvironmentTags(tags);
      if (saved.length < tags.length) {
        return yield* new EnvironmentTagsUsageError({
          detail: `Give at most ${saved.length} tags.`,
        });
      }
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      yield* updateSettingsFile(settingsPath, (settings) => ({
        ...settings,
        environmentTags: saved,
      }));
      yield* printTags(saved);
    }),
  ),
);

const environmentTagsClearCommand = Command.make("clear", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Remove all of this environment's tags."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      yield* updateSettingsFile(settingsPath, ({ environmentTags: _tags, ...rest }) => rest);
      yield* Console.log("Cleared this environment's tags.\n");
    }),
  ),
);

const environmentTagsCommand = Command.make("tags").pipe(
  Command.withDescription("Show or change the tags agents use to pick this environment."),
  Command.withSubcommands([
    environmentTagsListCommand,
    environmentTagsSetCommand,
    environmentTagsClearCommand,
  ]),
);

export const environmentCommand = Command.make("environment").pipe(
  Command.withDescription(
    "Name this environment, or link other T3 Code environments so agents here can work there.",
  ),
  Command.withSubcommands([
    environmentNameCommand,
    environmentTagsCommand,
    environmentLinkCommand,
    environmentLinkBackCommand,
    environmentListCommand,
    environmentUnlinkCommand,
  ]),
);
