import {
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as EnvironmentRouter from "../routing/EnvironmentRouterService.ts";

// A response holds a credential or says what this machine is; neither belongs in a cache.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

const refused = (error: PeerClientPairing.PeerClientPairingRefused) =>
  Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message }));

const unauthorized = () =>
  Effect.fail(
    new EnvironmentHttpUnauthorizedError({
      message: "Only a linked environment's session is accepted here.",
    }),
  );

/** The calling link's session. A passive read leaves its expiry where it was. */
const linkCaller = Effect.fnUntraced(function* (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  options?: { readonly renew?: boolean },
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  yield* noStore;
  // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
  if (request.headers.origin !== undefined) {
    return yield* new EnvironmentHttpForbiddenError({
      message: "This route does not accept browser requests.",
    });
  }
  return yield* auth.authenticateMcpClient(request, options).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
      Effect.fail(
        new EnvironmentHttpInternalServerError({
          message: "The session could not be checked.",
        }),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, unauthorized),
  );
});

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

    return handlers
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const caller = yield* linkCaller(auth);
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchTags({ PeerClientPairingRefused: refused }),
            // A link revoked while its pairing was being minted.
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, unauthorized),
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
          // Any use of a link reads this; its own calls and a listing's session check renew it.
          const caller = yield* linkCaller(auth, { renew: false });
          return yield* issuer
            .metadata(caller)
            .pipe(Effect.catchTags({ PeerClientPairingRefused: refused }));
        }),
      )
      .handle(
        "reciprocal",
        Effect.fn("environment.peerLink.reciprocal")(function* (args) {
          const caller = yield* linkCaller(auth);
          return yield* issuer
            .reciprocate(caller, args.payload)
            .pipe(Effect.catchTags({ PeerClientPairingRefused: refused }));
        }),
      );
  }),
);

/** What this environment can take on now, for a linked one that routes work. */
export const layerRouting = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLinkRouting",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const router = yield* EnvironmentRouter.EnvironmentRouter;

    return handlers.handle(
      "routingState",
      Effect.fn("environment.peerLink.routingState")(function* () {
        const caller = yield* linkCaller(auth);
        return yield* issuer.requireLink(caller).pipe(
          Effect.andThen(router.localState),
          Effect.catchTags({
            PeerClientPairingRefused: refused,
            EnvironmentRoutingError: (cause) =>
              Effect.logError("Could not tell a linked environment what this one can take on.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(new EnvironmentHttpInternalServerError({ message: cause.message })),
                ),
              ),
          }),
        );
      }),
    );
  }),
);
