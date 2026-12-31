import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerConfig from "../config.ts";
import * as ArbiterAdmission from "./ArbiterAdmissionService.ts";

const storeFailed = (cause: ArbiterAdmission.ArbiterAdmissionStoreError) =>
  Effect.logError("The host arbiter's request failed", { cause }).pipe(
    Effect.andThen(Effect.fail(new EnvironmentHttpInternalServerError({ message: cause.message }))),
  );

/** Called by the host's memory arbiter with its own token. No session or address stands in for it. */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "arbiter",
  Effect.fnUntraced(function* (handlers) {
    const { arbiterToken } = yield* ServerConfig.ServerConfig;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;

    const requireArbiter = Effect.fnUntraced(function* () {
      const { headers } = yield* HttpServerRequest.HttpServerRequest;
      if (
        arbiterToken === undefined ||
        !(yield* ArbiterAdmission.verifyArbiterBearerToken(headers.authorization, arbiterToken))
      ) {
        return yield* new EnvironmentHttpUnauthorizedError({
          message: "Only the host arbiter's token is accepted here.",
        });
      }
    });

    return handlers
      .handle(
        "closeAdmission",
        Effect.fn("environment.arbiter.closeAdmission")(function* (args) {
          yield* requireArbiter();
          return yield* arbiter
            .close(args.payload.generation)
            .pipe(Effect.catchTags({ ArbiterAdmissionStoreError: storeFailed }));
        }),
      )
      .handle(
        "openAdmission",
        Effect.fn("environment.arbiter.openAdmission")(function* (args) {
          yield* requireArbiter();
          return yield* arbiter
            .open(args.payload.generation)
            .pipe(Effect.catchTags({ ArbiterAdmissionStoreError: storeFailed }));
        }),
      )
      .handle(
        "turns",
        Effect.fn("environment.arbiter.turns")(function* () {
          yield* requireArbiter();
          return yield* arbiter.turns.pipe(
            Effect.catchTags({ ArbiterAdmissionStoreError: storeFailed }),
          );
        }),
      );
  }),
);
