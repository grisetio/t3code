import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  type OrchestrationV2ProviderFailure,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import { makeAntigravityAcpAdapterFlavor } from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { makeAntigravityAcpRuntime } from "./AntigravityAcpSupport.ts";
import {
  makeAntigravityTurnUsageFallback,
  watchAntigravityPromptOutcome,
} from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;
const CHECKPOINT = 23;

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
// An unparsable reset timestamp must not hide the reset delay, nor a retry delay outrank it.
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorPayload(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const RETIRED_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]",
);
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
// The harness renders a gateway failure with its HTTP status line in place of a gRPC status.
const BAD_GATEWAY_ERROR = Buffer.concat([
  errorPayload(
    "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
  ),
  Buffer.from("\nThe model is currently unreachable."),
]);
const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
const CLASSIC_VERIFICATION_URL =
  "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture&flowName=GlifWebSignIn";
const verificationError = (url: string | undefined, compact = false) => {
  const response = {
    error: {
      code: 403,
      details: [
        { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata: { validation_url: url },
          reason: "VALIDATION_REQUIRED",
        },
      ],
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${body}\n`,
  );
};
// Vertex Claude rejects a resumed history whose saved thinking block lost its signature.
const MISSING_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);
const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
const NOT_FOUND_ERROR = errorPayload(
  "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
);
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message", then the HTTP body.
const STATUS_NOT_FOUND_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x37]),
  Buffer.from(
    'NOT_FOUND (code 404): Requested entity was not found.\u001a\u0080\u0001HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
  ),
]);
// Antigravity 1.5 states the quota reset only as a Go duration in its message.
const STATUS_QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
  ),
]);
// Antigravity 1.5 can attach the quota details only as the HTTP JSON body, pretty-printed or compact.
const jsonQuotaError = (metadata: Record<string, string>, compact = false) => {
  const response = {
    error: {
      code: 429,
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata,
          reason: "QUOTA_EXHAUSTED",
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
      ],
      message: "Quota exhausted for test model.",
      status: "RESOURCE_EXHAUSTED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.\u001aHTTP 429 Too Many Requests\n\n${body}\n`,
  );
};
// Transport errors trimmed from Antigravity 1.5.27 when a network switch or drop breaks SSE.
// Protobuf field tag 0x32 ('2') follows the message string directly in the native step blob.
const NETWORK_BANNER_EOF_ERROR = Buffer.from(
  'There was a network issue connecting to the server, please try again.\u0012agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
);
const REQUEST_EOF_ERROR = Buffer.from(
  'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF2&419c72e6-5854-4d01-8691-a181bc37a8e0-1',
);
const STREAM_UNEXPECTED_EOF_ERROR = Buffer.from(
  "API error (attempt 1): stream reading error: unexpected EOF2'778b0295-6b4e-4b03-b65f-932f3d10dc43-72",
);
const STREAM_IDLE_TIMEOUT_ERROR = Buffer.from(
  "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded2(5a73b415-4a99-488e-8134-6f9bbc556d6f-213",
);
const UNKNOWN_INTERNAL_ERROR = errorPayload("unexpected planner state transition");
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;
const failureOf = <A extends { readonly completed?: true | undefined } | undefined>(outcome: A) =>
  outcome?.completed === true ? assert.fail("expected no completed outcome") : outcome;

describe("watchAntigravityPromptOutcome", () => {
  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(steps);
          return failureOf(yield* check(result, options));
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      // The first prompt creates the session log.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
        ]))?.failure,
        { class: "usage_limit", resetAt: "1970-01-01T00:04:42.000Z" },
      );
      for (const compact of [false, true]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [
              ERROR_MESSAGE,
              jsonQuotaError(
                { quotaResetDelay: "3600s", quotaResetTimeStamp: "2026-11-09T01:05:00Z" },
                compact,
              ),
            ],
          ]),
          reusable({
            class: "usage_limit",
            message: "You have reached your Antigravity quota for this period.",
            code: "RESOURCE_EXHAUSTED",
            retryable: true,
            resetAt: "2026-11-09T01:05:00.000Z",
          }),
        );
        // The quota reset delay outranks the retry delay here too.
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({ quotaResetDelay: "3600s" }, compact)],
          ]))?.failure?.resetAt,
          "1970-01-01T01:00:00.000Z",
        );
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({}, compact)],
          ]))?.failure?.resetAt,
          "1970-01-01T00:00:42.000Z",
        );
      }
      // The earlier error step is outside this turn.
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, QUOTED_NOTICE],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 },
          },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, RATE_LIMIT_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "Resource has been exhausted (e.g. check quota).",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T00:00:42.000Z",
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
        ]))?.failure,
        {
          class: "provider_error",
          message: "Bad Gateway: Failed to connect to backend API",
          retryable: true,
        },
      );
      // A prompt the watchdog retired keeps an absolute reset time but drops a relative one.
      assert.deepEqual(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RATE_LIMIT_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure?.resetAt,
        undefined,
      );
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RETIRED_QUOTA_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure?.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      // A 404 after the turn already reached the model is a transient edge error, not a bad model.
      for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "provider_error",
              message: "Requested entity was not found.",
              code: "NOT_FOUND",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // A 404 before the model answered is an unknown or unentitled model.
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR],
        ]))?.failure?.retryable,
        false,
      );
      // Mid-turn Go transport drops (EOF, network switches, stream idle timeouts) are retryable
      // transport errors and auto-resume once the turn has already reached the model.
      for (const error of [
        NETWORK_BANNER_EOF_ERROR,
        REQUEST_EOF_ERROR,
        STREAM_UNEXPECTED_EOF_ERROR,
      ]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "transport_error",
              message: "There was a network issue connecting to Antigravity. Retry this turn.",
              code: "NETWORK_ERROR",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // Before the model answered, the turn is not auto-resumed.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, REQUEST_EOF_ERROR],
        ]),
        reusable({
          class: "transport_error",
          message: "There was a network issue connecting to Antigravity. Retry this turn.",
          code: "NETWORK_ERROR",
          retryable: true,
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, STREAM_IDLE_TIMEOUT_ERROR],
        ]),
        {
          ...reusable({
            class: "transport_error",
            message:
              "Antigravity timed out waiting for a response from the server. Retry this turn.",
            code: "STREAM_IDLE_TIMEOUT",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      // Unrecognized non-HTTP errors still fall back to a generic non-auto-resuming provider error.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, UNKNOWN_INTERNAL_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Antigravity stopped this turn because of an error.",
          code: null,
          retryable: null,
        }),
      );
      // A prompt-steer reads its own final step, but the model answering earlier in the turn counts.
      const steered = (
        beforeSteer: ReadonlyArray<readonly [number, Uint8Array]>,
        afterSteer: ReadonlyArray<readonly [number, Uint8Array]>,
      ) =>
        Effect.gen(function* () {
          const turnStart = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(beforeSteer);
          const check = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
            turnStart,
          );
          appendSteps(afterSteer);
          return failureOf(yield* check({ stopReason: "end_turn" }));
        });
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "provider_error",
            message: "Requested entity was not found.",
            code: "NOT_FOUND",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      assert.equal(
        (yield* steered(
          [[USER_INPUT, input]],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ))?.failure?.retryable,
        false,
      );
      const errorBeforeSteer = [
        [USER_INPUT, input],
        [PLANNER_RESPONSE, reply],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ] as const;
      assert.isUndefined(
        yield* steered(errorBeforeSteer, [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.isUndefined(yield* steered(errorBeforeSteer, []));
      // Google account verification errors surface the verified continuation link on both
      // pretty-printed and compact HTTP bodies, while rejecting untrusted or malformed URLs.
      for (const [url, compact, accepted] of [
        [VERIFICATION_URL, false, true],
        [CLASSIC_VERIFICATION_URL, true, true],
        [undefined, false, false],
        [
          "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
          false,
          false,
        ],
        ["https://accounts.google.com/v3/signin/continue?plt=fixture\u0007", false, false],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, verificationError(url, compact)],
          ]),
          reusable({
            class: "permission_error",
            message: "Verify your Google account, then retry this turn.",
            code: "VALIDATION_REQUIRED",
            retryable: false,
            ...(accepted && url !== undefined ? { verificationUrl: url } : {}),
          }),
        );
      }
      assert.isUndefined(yield* turn([[PLANNER_RESPONSE, verificationError(VERIFICATION_URL)]]));
      // A saved thinking block without a valid signature fails every later prompt.
      for (const error of [MISSING_SIGNATURE_ERROR, INVALID_SIGNATURE_ERROR]) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure?.code, "INVALID_THINKING_SIGNATURE");
        assert.deepInclude(outcome, { threadDisposition: "broken" });
      }
      // A completed tool keeps its usage, and the turn still fails.
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
          },
        ))?.failure?.class,
        "usage_limit",
      );
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      assert.deepEqual(
        yield* turn([], { stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "marks a retired prompt completed only for a final DONE planner response without tool calls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "b8c4a0d2-3d17-42b0-9a14-0e7d6c5b4a32";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const finalPlannerPayload = protoField(20, protoField(1, Buffer.from("All done.")));
        const toolCallPlannerPayload = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running command.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );
        let nextIndex = 0;
        const runRetired = (steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>) =>
          Effect.gen(function* () {
            const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              for (const [type, status, format, payload] of steps) {
                insert.run(nextIndex++, type, status, format, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" }, { retired: true });
          });

        assert.deepEqual(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Continue")],
            [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
          ]),
          { completed: true },
        );
        const checkpointIndex = nextIndex;
        assert.deepEqual(
          yield* runRetired([
            [CHECKPOINT, 3, 0, Buffer.alloc(0)],
            [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
          ]),
          { completed: true, compactedCheckpointIndex: checkpointIndex },
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Run command")],
            [PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload],
          ]),
          "a DONE planner response that issued tool calls has not finished the turn",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Still thinking")],
            [PLANNER_RESPONSE, 2, 0, finalPlannerPayload],
          ]),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a checkpoint the turn wrote, with or without a failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (steps: ReadonlyArray<readonly [number, Uint8Array]>) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(steps);
          return yield* check({ stopReason: "end_turn" });
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");
      const checkpoint = Buffer.from("summary");

      // A clean end_turn that compacted reports the checkpoint and no failure.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [CHECKPOINT, checkpoint],
          [PLANNER_RESPONSE, reply],
        ]),
        { compactedCheckpointIndex: 2 },
      );
      // An earlier turn's checkpoint is not reported again.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // A turn that compacted and then failed reports both.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [CHECKPOINT, checkpoint],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        {
          ...reusable({
            class: "provider_error",
            message: "Request contains an invalid argument.",
            code: "INVALID_ARGUMENT",
            retryable: false,
          }),
          compactedCheckpointIndex: 7,
        },
      );

      // A silent prompt whose reply finished after compacting completes and reports the checkpoint.
      const silentSessionId = "0d6a3c1e-8f0b-4b8e-9c55-3b8f6f0a2c11";
      const silent = yield* watchAntigravityPromptOutcome(profileDirectory, silentSessionId);
      const database = new NodeSqlite.DatabaseSync(
        path.join(conversations, `${silentSessionId}.db`),
      );
      try {
        database.exec(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
        insert.run(0, USER_INPUT, 3, input);
        insert.run(1, CHECKPOINT, 3, checkpoint);
        insert.run(2, PLANNER_RESPONSE, 3, reply);
      } finally {
        database.close();
      }
      assert.deepEqual(yield* silent({ stopReason: "end_turn" }, { retired: true }), {
        completed: true,
        compactedCheckpointIndex: 1,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const varint = (value: number) => {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Buffer.from(bytes);
};
const protoNumber = (field: number, value: number) =>
  Buffer.concat([varint(field << 3), varint(value)]);
const protoField = (field: number, body: Uint8Array) =>
  Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);

/** The native session log: one finished model reply is a step and a generation with one response id. */
const makeSessionLog = Effect.fn("makeSessionLog")(function* (
  profileDirectory: string,
  sessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
  yield* fs.makeDirectory(conversations, { recursive: true });
  const file = path.join(conversations, `${sessionId}.db`);
  const appendReply = (id: string, inputTokens: number, outputTokens: number, target = file) => {
    const usage = Buffer.concat([
      protoNumber(2, inputTokens),
      protoNumber(3, outputTokens),
      protoField(11, Buffer.from(id)),
    ]);
    const database = new NodeSqlite.DatabaseSync(target);
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_format INTEGER, step_payload BLOB); CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)",
      );
      const insert = database.prepare(
        "INSERT INTO steps SELECT coalesce(max(idx), -1) + 1, ?, 3, ?, 0, ? FROM steps",
      );
      insert.run(USER_INPUT, null, Buffer.from("Continue"));
      insert.run(
        PLANNER_RESPONSE,
        protoField(9, usage),
        protoField(20, protoField(1, Buffer.from("Done."))),
      );
      database
        .prepare("INSERT INTO gen_metadata SELECT coalesce(max(idx), -1) + 1, ? FROM gen_metadata")
        .run(
          protoField(
            1,
            Buffer.concat([protoField(4, usage), protoField(19, Buffer.from("Gemini 3 Pro"))]),
          ),
        );
    } finally {
      database.close();
    }
  };
  return { file, appendReply };
});

const recorded = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens,
  reasoningTokens: 0,
  models: ["gemini-3-pro"],
});

describe("makeAntigravityTurnUsageFallback", () => {
  it.effect("counts every recorded reply for one turn, from this session's own database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const { file, appendReply } = yield* makeSessionLog(profileDirectory, sessionId);
      const usage = makeAntigravityTurnUsageFallback(profileDirectory);

      // The first prompt creates the database.
      yield* usage.begin(sessionId);
      appendReply("prompt-1", 1000, 100);
      yield* usage.reported(sessionId);
      assert.isUndefined(yield* usage.recover(sessionId));

      // A wake's reply is recorded before its turn starts.
      appendReply("wake", 200, 20);
      assert.deepEqual(yield* usage.recover(sessionId), recorded(200, 20));
      assert.isUndefined(yield* usage.recover(sessionId));

      // Rows between two turns belong to the next one.
      appendReply("between", 30, 3);
      yield* usage.begin(sessionId);
      appendReply("prompt-2", 400, 40);
      assert.deepEqual(yield* usage.recover(sessionId), recorded(430, 43));

      // Without a boundary, as after a restart, a wake cannot tell its own rows from older ones.
      const restarted = makeAntigravityTurnUsageFallback(profileDirectory);
      appendReply("wake-after-restart", 50, 5);
      assert.isUndefined(yield* restarted.recover(sessionId));
      appendReply("next-wake", 60, 6);
      assert.deepEqual(yield* restarted.recover(sessionId), recorded(60, 6));

      // A replaced database starts over, even with more rows than the boundary.
      const replacement = `${file}.new`;
      for (const id of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
        appendReply(id, 9000, 900, replacement);
      }
      yield* fs.rename(replacement, file);
      assert.isUndefined(yield* restarted.recover(sessionId));
      yield* usage.begin(sessionId);
      appendReply("after-replacement", 70, 7);
      assert.deepEqual(yield* usage.recover(sessionId), recorded(70, 7));
      assert.deepEqual(yield* restarted.recover(sessionId), recorded(70, 7));

      // Another session's database behind a link is never read.
      appendReply("linked", 80, 8);
      yield* fs.rename(file, `${file}.other`);
      yield* fs.symlink(`${file}.other`, file);
      assert.isUndefined(yield* usage.recover(sessionId));
      yield* usage.begin(sessionId);
      assert.isUndefined(yield* usage.recover(sessionId));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const layerSession = Layer.mergeAll(
    IdAllocator.layer,
    McpProviderSessions.layer,
    TestProviderHost.layer(),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  // The log holds one reply per turn, so a missed or repeated reply changes a turn's counts.
  it.effect("reports usage for a wake and for a turn that settles with its prompt open", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const { appendReply } = yield* makeSessionLog(profileDirectory, "mock-session-1");
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const instanceId = ProviderInstanceId.make("antigravity-usage-test");
      const selfInvocation = yield* resolveSelfInvocation();

      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const send = (update: EffectAcpSchema.SessionUpdate) =>
        sessionUpdate === undefined
          ? Effect.die("the adapter must handle session updates")
          : sessionUpdate({ sessionId: "mock-session-1", update });
      const reply = (text: string) =>
        send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }).pipe(
          Effect.andThen(send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 })),
        );
      const heldReplySent = yield* Deferred.make<void>();
      const answerHeldPrompt = yield* Deferred.make<void>();
      const heldPromptAnswered = yield* Deferred.make<void>();
      const promptUsage = {
        inputTokens: 700,
        cachedReadTokens: 30,
        outputTokens: 70,
        thoughtTokens: 7,
        totalTokens: 800,
      };
      const prompts = [
        Effect.gen(function* () {
          appendReply("prompt-1", 1000, 100);
          yield* reply("First answer.");
        }),
        // agy holds `session/prompt` open while a command it started still runs.
        Effect.gen(function* () {
          yield* send({
            sessionUpdate: "tool_call",
            toolCallId: "call_build",
            kind: "execute",
            title: "npm run build",
            rawInput: { CommandLine: "npm run build", WaitMsBeforeAsync: 10000 },
            status: "in_progress",
          });
          appendReply("prompt-2", 400, 40);
          yield* reply("The build runs in the background.");
          yield* Deferred.succeed(heldReplySent, undefined);
          yield* Deferred.await(answerHeldPrompt);
        }),
      ].values();

      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
        testHooks: {
          afterPromptWireSettled: () =>
            Effect.when(
              Deferred.succeed(heldPromptAnswered, undefined),
              Deferred.isDone(heldReplySent),
            ),
        },
        flavor: {
          ...makeAntigravityAcpAdapterFlavor({
            instanceId,
            selfInvocation,
            random,
            fileSystem: fs,
            path,
            host: yield* ProviderHost.ProviderHost,
            withProcess: (_stop, task) => task,
            defaultModel: Effect.undefined,
            profileDirectory,
            makeRuntime: (input) =>
              makeAntigravityAcpRuntime({
                ...input,
                childProcessSpawner,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: input.cwd,
                  env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.29" },
                },
              }).pipe(
                Effect.provideService(SecureRandom.SecureRandom, random),
                Effect.map((runtime): RuntimeService => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdate = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  prompt: (_payload, options) =>
                    Effect.gen(function* () {
                      if (options?.dispatched !== undefined) {
                        yield* Deferred.succeed(options.dispatched, undefined);
                      }
                      yield* prompts.next().value ?? Effect.die("unexpected prompt");
                      return { stopReason: "end_turn" as const, usage: promptUsage };
                    }),
                })),
              ),
          }),
          turnUsageFallback: makeAntigravityTurnUsageFallback(profileDirectory),
          // The held prompt answers while its turn settles, too late to count.
          executedModel: () =>
            Effect.when(
              Deferred.succeed(answerHeldPrompt, undefined).pipe(
                Effect.andThen(Deferred.await(heldPromptAnswered)),
              ),
              Deferred.isDone(heldReplySent),
            ).pipe(Effect.as(undefined)),
        },
      });
      const threadId = ThreadId.make("thread-antigravity-usage");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-usage"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const startTurn = (ordinal: number, continuation = false) =>
        session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal,
            ...(continuation
              ? { messageCreatedBy: "agent" as const, messageCreationSource: "provider" as const }
              : {}),
          }),
        );
      const settledUsage = Stream.fromQueue(events).pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.map((seen) => {
          const settled = [...seen].findLast((event) => event.type === "provider_turn.updated");
          return settled?.type === "provider_turn.updated"
            ? settled.providerTurn.turnTokenUsage
            : undefined;
        }),
      );

      // Prompt usage wins over the log, and the log's rows are accounted for.
      yield* startTurn(1);
      assert.deepEqual(yield* settledUsage, {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 730,
        cachedInputTokens: 30,
        outputTokens: 70,
        reasoningTokens: 7,
      });

      // The whole wake reply is recorded and buffered before its turn starts.
      appendReply("wake", 200, 20);
      yield* reply("The nightly job finished.");
      assert.lengthOf(offers, 1);
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      yield* TestClock.adjust("3 seconds");
      const partial = {
        usageScope: "main_agent",
        usageStatus: "partial",
        hasSubagents: false,
      } as const;
      assert.deepEqual(yield* settledUsage, { ...partial, ...recorded(200, 20) });

      yield* startTurn(3);
      yield* Deferred.await(heldReplySent);
      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(yield* settledUsage, { ...partial, ...recorded(400, 40) });
    }).pipe(Effect.provide(layerSession)),
  );
});
