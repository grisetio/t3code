import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";

// A response holds a credential or says what this machine is; neither belongs in a cache.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

const refused = (error: PeerClientPairing.PeerClientPairingRefused) =>
  Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message }));

/**
 * A link session is accepted on `/mcp` and here, nowhere else. These are routes and not MCP
 * tools so that no agent's tool list can hold them: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;

    /** The calling link's session. A passive read leaves its expiry where it was. */
    const linkCaller = Effect.fnUntraced(function* (options?: { readonly renew?: boolean }) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* noStore;
      // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
      if (request.headers.origin !== undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "This route does not accept browser requests.",
        });
      }
      return yield* auth.authenticateMcpClient(request, options).pipe(
        Effect.mapError((error) =>
          EnvironmentAuth.isServerAuthCredentialError(error)
            ? new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              })
            : new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
        ),
      );
    });

    return handlers
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const caller = yield* linkCaller();
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchTags({ PeerClientPairingRefused: refused }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      )
      .handle(
        "metadata",
        Effect.fn("environment.peerLink.metadata")(function* () {
          // Polled while a link is listed, so reading it never renews the link's session.
          const caller = yield* linkCaller({ renew: false });
          return yield* issuer
            .metadata(caller)
            .pipe(Effect.catchTags({ PeerClientPairingRefused: refused }));
        }),
      )
      .handle(
        "reciprocal",
        Effect.fn("environment.peerLink.reciprocal")(function* (args) {
          const caller = yield* linkCaller();
          return yield* issuer
            .reciprocate(caller, args.payload)
            .pipe(Effect.catchTags({ PeerClientPairingRefused: refused }));
        }),
      );
  }),
);
