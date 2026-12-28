import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as EnvironmentRouter from "../routing/EnvironmentRouterService.ts";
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
 * The calling link's session, renewed as `/mcp` renews it, so a link that is only checked
 * still stays linked. While a managed policy switches links off, no use renews it.
 */
const linkCaller = Effect.fnUntraced(function* (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  issuer: PeerClientPairing.PeerClientPairingIssuer["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  yield* noStore;
  // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
  if (request.headers.origin !== undefined) {
    return yield* new EnvironmentHttpForbiddenError({
      message: "This route does not accept browser requests.",
    });
  }
  const caller = yield* auth
    .authenticateMcpClient(request, { renew: issuer.disabled === undefined })
    .pipe(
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
  const { linkExpiresAt } = caller;
  if (linkExpiresAt !== undefined) {
    yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.succeed(
        HttpServerResponse.setHeader(
          response,
          McpInvocationContext.LINK_EXPIRES_AT_HEADER,
          DateTime.formatIso(linkExpiresAt),
        ),
      ),
    );
  }
  return caller;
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
          const caller = yield* linkCaller(auth, issuer);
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
          const caller = yield* linkCaller(auth, issuer);
          return yield* issuer
            .metadata(caller)
            .pipe(Effect.catchTags({ PeerClientPairingRefused: refused }));
        }),
      )
      .handle(
        "reciprocal",
        Effect.fn("environment.peerLink.reciprocal")(function* (args) {
          const caller = yield* linkCaller(auth, issuer);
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
        const caller = yield* linkCaller(auth, issuer);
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
