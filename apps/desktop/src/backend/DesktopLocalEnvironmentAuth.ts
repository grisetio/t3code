import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";

import * as DesktopBackendPool from "./DesktopBackendPool.ts";

// Each /oauth/token attempt may take 10 s, so a backend busy after ready needs several attempts.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);

const isTransientBearerBootstrapError = (error: RemoteEnvironmentRequestError): boolean => {
  switch (error._tag) {
    case "RemoteEnvironmentAuthFetchError":
    case "RemoteEnvironmentAuthTimeoutError":
      return true;
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status);
    default:
      return false;
  }
};

export class DesktopLocalEnvironmentAuthBackendNotConfiguredError extends Schema.TaggedError<DesktopLocalEnvironmentAuthBackendNotConfiguredError>()(
  "DesktopLocalEnvironmentAuthBackendNotConfiguredError",
  {},
) {
  override get message(): string {
    return "Local backend is not configured.";
  }
}

export class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<DesktopLocalEnvironmentAuthSessionBootstrapError>()(
  "DesktopLocalEnvironmentAuthSessionBootstrapError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to create the local desktop bearer session.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    readonly getBearerToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
    readonly refreshBearerToken: (
      rejectedToken: string,
    ) => Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const tokenRef = yield* Ref.make(
    Option.none<{
      readonly token: string;
      readonly expiresAtEpochMs: number;
      readonly refreshAtEpochMs: number;
      readonly backendKey: string;
    }>(),
  );
  const mutex = yield* Semaphore.make(1);

  const getBearerToken = Effect.fn("desktop.localEnvironmentAuth.getBearerToken")(
    function* (options?: { readonly rejectedToken?: string }) {
      const instances = yield* pool.list;
      const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
      if (primary === undefined || !(yield* primary.waitForReady(Duration.infinity))) {
        return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
      }
      return yield* Effect.gen(function* () {
        // A restart during retry can change both the origin and the rotating credential.
        if (!(yield* primary.waitForReady(Duration.infinity))) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const configOption = yield* primary.currentConfig;
        if (Option.isNone(configOption)) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const config = configOption.value;
        const secret = config.bootstrap.desktopBootstrapSecret;
        const backendKey = `${config.httpBaseUrl.href}\0${secret ?? config.bootstrap.desktopBootstrapToken ?? ""}`;
        const cached = Option.getOrUndefined(yield* Ref.get(tokenRef));
        const now = yield* Clock.currentTimeMillis;
        if (
          cached &&
          cached.backendKey === backendKey &&
          now < cached.refreshAtEpochMs &&
          options?.rejectedToken !== cached.token
        ) {
          return cached.token;
        }
        yield* Ref.set(tokenRef, Option.none());
        const credential =
          secret === undefined
            ? config.bootstrap.desktopBootstrapToken
            : yield* currentDesktopBootstrapToken(secret, now).pipe(
                Effect.provideService(Mac.Mac, mac),
              );
        if (!credential) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const issuedAtEpochMs = yield* Clock.currentTimeMillis;
        const session = yield* bootstrapRemoteBearerSession({
          httpBaseUrl: config.httpBaseUrl.href,
          credential,
          clientMetadata: {
            label: "T3 Code Desktop",
            deviceType: "desktop",
          },
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
        const ttlMs = Math.max(0, session.expires_in * 1_000);
        const skewMs = Math.min(5 * 60_000, Math.floor(ttlMs / 2));
        const expiresAtEpochMs = issuedAtEpochMs + ttlMs;
        yield* Ref.set(
          tokenRef,
          Option.some({
            token: session.access_token,
            expiresAtEpochMs,
            refreshAtEpochMs: expiresAtEpochMs - skewMs,
            backendKey,
          }),
        );
        return session.access_token;
      }).pipe(
        Effect.retry({
          while: (error) =>
            error._tag !== "DesktopLocalEnvironmentAuthBackendNotConfiguredError" &&
            isTransientBearerBootstrapError(error),
          schedule: Schedule.spaced(BOOTSTRAP_TRANSIENT_RETRY_INTERVAL),
        }),
        Effect.timeout(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT),
        Effect.mapError((cause) =>
          cause._tag === "DesktopLocalEnvironmentAuthBackendNotConfiguredError"
            ? cause
            : new DesktopLocalEnvironmentAuthSessionBootstrapError({ cause }),
        ),
        mutex.withPermits(1),
      );
    },
  );

  return DesktopLocalEnvironmentAuth.of({
    getBearerToken: getBearerToken(),
    refreshBearerToken: Effect.fn("desktop.localEnvironmentAuth.refreshBearerToken")(
      (rejectedToken) => getBearerToken({ rejectedToken }),
    ),
  });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
