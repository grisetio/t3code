import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

import { readDesktopPrimaryBearerToken, refreshDesktopPrimaryBearerToken } from "./desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "./target";

function isSameOriginBrowserPrimary(): boolean {
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !window.location.origin.startsWith("http")
  ) {
    return false;
  }

  return new URL(resolvePrimaryEnvironmentHttpUrl("/")).origin === window.location.origin;
}

const signedOut = Schema.is(Schema.Struct({ authenticated: Schema.Literal(false) }));

function withPrimaryBearerToken(client: HttpClient.HttpClient): HttpClient.HttpClient {
  return HttpClient.transform(client, (original, request) =>
    Effect.gen(function* () {
      const loadToken = (load: () => Promise<string | null>) =>
        Effect.tryPromise({
          try: load,
          catch: (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause }),
            }),
        });
      const token = yield* loadToken(readDesktopPrimaryBearerToken);
      if (!token) return yield* original;
      const send = (bearer: string) =>
        client.execute(HttpClientRequest.bearerToken(request, bearer));
      const response = yield* send(token);
      // The session probe reports a refused token in a 200 body. Effect caches its bytes for the API decoder.
      const refused =
        response.status === 401 ||
        (response.status === 200 &&
          request.method === "GET" &&
          new URL(request.url).pathname === "/api/auth/session" &&
          signedOut(yield* response.json));
      if (!refused) return response;
      const refreshed = yield* loadToken(() => refreshDesktopPrimaryBearerToken(token));
      return refreshed ? yield* send(refreshed) : response;
    }),
  );
}

export function layerForCurrentOrigin() {
  return Layer.unwrap(
    Effect.sync(() => {
      const layerBase = layerRemoteHttpClient(globalThis.fetch);
      if (isSameOriginBrowserPrimary()) {
        return Layer.merge(
          layerBase,
          Layer.succeed(FetchHttpClient.RequestInit, { credentials: "include" }),
        );
      }

      const layerBearerClient = Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, withPrimaryBearerToken),
      ).pipe(Layer.provide(layerBase));

      return Layer.merge(
        layerBearerClient,
        Layer.succeed(FetchHttpClient.RequestInit, { credentials: "omit" }),
      );
    }),
  );
}

export const layer = layerForCurrentOrigin();
