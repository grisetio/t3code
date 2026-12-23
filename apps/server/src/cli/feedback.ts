import {
  AgentOutcomeRecordError,
  AgentOutcomeRecordInput,
  AuthOrchestrationOperateScope,
  WS_METHODS,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readFeedbackReports } from "../feedback/FeedbackList.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";

import {
  FEEDBACK_CLI_CLIENT_LABEL,
  FEEDBACK_OFF_MESSAGE,
  FeedbackInput,
  FeedbackOffError,
  FeedbackSubmitResult,
} from "../feedback/FeedbackReport.ts";
import {
  authLocationFlags,
  type CliAuthLocationFlags,
  projectLocationFlags,
  resolveCliAuthConfig,
} from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadToolFailedError,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

/** The server hides the feedback tools from every session while the setting is off. */
const feedbackOff = ({ tool }: { readonly tool: string }) =>
  Effect.fail(new ThreadToolFailedError({ tool, detail: FEEDBACK_OFF_MESSAGE }));

class FeedbackListError extends Schema.TaggedError<FeedbackListError>()("FeedbackListError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const firstLine = (error: { readonly _tag: string; readonly message?: unknown }) =>
  (typeof error.message === "string" && error.message.trim() !== ""
    ? error.message
    : error._tag
  ).split("\n")[0];

/** Reads this machine's database and settings directly, whether or not its server runs. */
const listReports = Effect.fn("cli.feedback.listReports")(function* (flags: CliAuthLocationFlags) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
  });
  return yield* Effect.gen(function* () {
    // Settings first, from the file alone, so Off never opens the database.
    const { agentFeedback } = yield* ServerSettings.readServerSettingsFromDisk;
    if (agentFeedback.mode === "off") return yield* new FeedbackOffError({});
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(dbPath))) return [];
    // Read-only: no setup, no migrations, no writes, whether or not a server runs.
    return yield* readFeedbackReports.pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    );
  }).pipe(
    Effect.provide(ManagedPolicy.layer.pipe(Layer.provideMerge(ServerConfig.layer(config)))),
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
});

const feedbackListCommand = Command.make("list", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("List recent feedback reports saved on this machine, newest first."),
  Command.withHandler(
    Effect.fn("cli.feedback.list")(
      function* (flags) {
        const reports = yield* listReports(flags);
        if (flags.json) return yield* printJson(reports);
        for (const report of reports) {
          yield* Console.log(
            [
              report.createdAt,
              report.threadId ?? "-",
              report.kind,
              report.subject || "-",
              report.userRequested ? "approved" : "unprompted",
              report.sent ? "sent" : "local",
            ].join("  "),
          );
          yield* Console.log(`  expected: ${report.expected}`);
          yield* Console.log(`  actual: ${report.actual}`);
          if (report.workaround) yield* Console.log(`  workaround: ${report.workaround}`);
          if (report.trace) {
            const { turns, textTurns, entries } = report.trace;
            const turnLabel = turns === 1 ? "turn" : "turns";
            const entryLabel = entries.length === 1 ? "entry" : "entries";
            yield* Console.log(
              `  trace: outline of ${turns} ${turnLabel} (${entries.length} ${entryLabel}), text of ${textTurns}`,
            );
          }
        }
      },
      // Every failure is one line on stderr; the runtime does not log it again.
      Effect.catch((error) => {
        const detail =
          error._tag === "FeedbackOffError"
            ? error.message
            : `Could not read this machine's feedback reports: ${firstLine(error)}`;
        return Console.error(detail).pipe(
          Effect.andThen(Effect.fail(new FeedbackListError({ detail }))),
        );
      }),
    ),
  ),
);

const isOutcomeRecordError = Schema.is(AgentOutcomeRecordError);
const decodeOutcome = Schema.decodeUnknownEffect(AgentOutcomeRecordInput);

/** Records through the running server, which checks that the run is the thread's. */
const recordOutcome = Effect.fn("cli.feedback.recordOutcome")(function* (
  flags: CliAuthLocationFlags,
  input: AgentOutcomeRecordInput,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
  });
  return yield* Effect.gen(function* () {
    const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(running)) {
      return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
    }
    const { origin } = running.value;
    return yield* RunningServer.serverRpcClient(origin, [AuthOrchestrationOperateScope]).pipe(
      Effect.flatMap((client) => client[WS_METHODS.feedbackRecordOutcome](input)),
      Effect.timeout(RunningServer.REQUEST_TIMEOUT),
      Effect.mapError((cause) =>
        isOutcomeRecordError(cause)
          ? new ThreadUsageError({ detail: cause.message, cause })
          : new ThreadServerUnreachableError({ origin, cause }),
      ),
      // A server that predates this method answers with a defect.
      Effect.catchDefect((cause) =>
        Effect.fail(
          new ThreadUsageError({
            detail: `The T3 Code server at ${origin} could not record the outcome. Update T3 Code, then retry.`,
            cause,
          }),
        ),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config)))),
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
});

const feedbackOutcomeCommand = Command.make("outcome", {
  ...projectLocationFlags,
  thread: Flag.String("thread").pipe(
    Flag.withDescription("The thread that ran the workflow. Defaults to the calling thread."),
    Flag.optional,
  ),
  run: Flag.String("run").pipe(
    Flag.withDescription("The run the choice belongs to. Defaults to the thread's latest run."),
    Flag.optional,
  ),
  workflow: Flag.Literals("workflow", AgentOutcomeRecordInput.fields.workflow.literals).pipe(
    Flag.withDescription("The workflow that offered the options."),
  ),
  options: Flag.String("options").pipe(
    Flag.withDescription("A summary of the options that were offered."),
  ),
  picked: Flag.String("picked").pipe(Flag.withDescription("The option that was picked.")),
}).pipe(
  Command.withDescription(
    "Record which option was picked in a workflow. Kept on this machine and never sent; recording again for the same run replaces it.",
  ),
  Command.withHandler(({ baseDir, thread, run, workflow, options, picked }) =>
    Effect.gen(function* () {
      const threadId =
        Option.getOrUndefined(thread) ?? (yield* HostProcess.Environment).T3CODE_THREAD_ID;
      if (threadId === undefined || threadId.trim() === "") {
        return yield* new ThreadUsageError({
          detail: "Pass --thread, or run this from a T3 Code thread.",
        });
      }
      const input = yield* decodeOutcome({
        threadId,
        ...(Option.isSome(run) ? { runId: run.value } : {}),
        workflow,
        options,
        picked,
      }).pipe(
        Effect.mapError(
          (cause) => new ThreadUsageError({ detail: `Invalid outcome: ${cause.message}`, cause }),
        ),
      );
      yield* printJson(yield* recordOutcome({ baseDir }, input));
    }).pipe(reportThreadErrors),
  ),
);

export const feedbackCommand = Command.make("feedback", {
  ...projectLocationFlags,
  kind: Flag.Literals("kind", FeedbackInput.fields.kind.literals).pipe(
    Flag.withDescription("What went wrong."),
  ),
  subject: Flag.String("subject").pipe(
    Flag.withDescription("The T3 tool name, t3 command such as `t3 thread send`, or `general`."),
  ),
  expected: Flag.String("expected").pipe(Flag.withDescription("What you expected.")),
  actual: Flag.String("actual").pipe(Flag.withDescription("What happened instead.")),
  workaround: Flag.String("workaround").pipe(
    Flag.withDescription("What you did instead."),
    Flag.withDefault(""),
  ),
}).pipe(
  Command.withDescription(
    "Send feedback about T3 Code to the T3 team. Needs Agent feedback set to Automatic in Settings > Labs; to approve a report first, ask your agent in a thread.",
  ),
  Command.withHandler(({ baseDir, kind, subject, expected, actual, workaround }) =>
    withThreadTools(
      { baseDir, json: true, clientLabel: FEEDBACK_CLI_CLIENT_LABEL },
      Effect.fn("cli.feedback.submit")(function* (tools) {
        const report = yield* tools.call(
          "t3_feedback",
          { kind, subject, expected, actual, workaround },
          FeedbackSubmitResult,
        );
        yield* printJson(report);
      }),
    ).pipe(Effect.catchTags({ ThreadToolMissingError: feedbackOff }), reportThreadErrors),
  ),
  Command.withSubcommands([feedbackListCommand, feedbackOutcomeCommand]),
);
