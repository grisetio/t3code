import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";

import { __resetDesktopPrimaryAuthForTests } from "./desktopAuth";
import * as PrimaryEnvironmentHttpLayer from "./httpLayer";

function createSignal<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("primary environment HTTP layer", { concurrent: false }, () => {
  afterEach(() => {
    __resetDesktopPrimaryAuthForTests();
    Reflect.deleteProperty(globalThis, "window");
    vi.unstubAllGlobals();
  });

  it.effect("uses cookie credentials for browser primary environments", () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          href: "http://127.0.0.1:3773/settings",
          origin: "http://127.0.0.1:3773",
        },
      },
    });

    return Effect.gen(function* () {
      yield* HttpClient.get("http://127.0.0.1:3773/api/auth/session");

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).toBe("include");
      expect(request.headers.get("authorization")).toBeNull();
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect.each([200, 401])(
    "retries a rejected desktop bearer once when the retry returns %i",
    (status) => {
      const getToken = vi.fn().mockResolvedValueOnce("old").mockResolvedValueOnce("fresh");
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(new Response(null, { status }));
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentBearerToken: getToken } });
      return Effect.gen(function* () {
        const response = yield* HttpClient.get("http://127.0.0.1:3773/api/connect/link-state");
        expect(response.status).toBe(status);
        expect(getToken.mock.calls).toEqual([[], [{ rejectedToken: "old" }]]);
        expect(
          fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("authorization")),
        ).toEqual(["Bearer old", "Bearer fresh"]);
      }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
    },
  );

  it.effect(
    "rechecks the desktop token after a signed-out session probe and preserves the response body",
    () => {
      const getToken = vi
        .fn()
        .mockResolvedValueOnce("old")
        .mockResolvedValueOnce("fresh")
        .mockResolvedValueOnce("new");
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ authenticated: false }))
        .mockResolvedValueOnce(Response.json({ authenticated: true }))
        .mockResolvedValueOnce(Response.json({ authenticated: true }));
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentBearerToken: getToken } });
      return Effect.gen(function* () {
        const probe = HttpClient.get("http://127.0.0.1:3773/api/auth/session");
        expect(yield* (yield* probe).json).toEqual({ authenticated: true });
        expect(yield* (yield* probe).json).toEqual({ authenticated: true });
        expect(getToken.mock.calls).toEqual([[], [{ rejectedToken: "old" }], []]);
        expect(new Headers(fetchMock.mock.calls[2]?.[1].headers).get("authorization")).toBe(
          "Bearer new",
        );
      }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
    },
  );

  it.effect("uses bearer auth without cookies for desktop-managed primaries", () => {
    const requested = createSignal<void>();
    const bearerToken = createSignal<string>();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app" },
        desktopBridge: {
          getLocalEnvironmentBootstrap: () => ({
            label: "Local environment",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            bootstrapToken: "desktop-bootstrap-token",
          }),
          getLocalEnvironmentBearerToken: () => {
            requested.resolve(undefined);
            return bearerToken.promise;
          },
        } as unknown as DesktopBridge,
      },
    });

    return Effect.gen(function* () {
      const requestFiber = yield* HttpClient.get(
        "http://127.0.0.1:3773/api/connect/link-state",
      ).pipe(Effect.forkChild);
      yield* Effect.promise(() => requested.promise);
      expect(fetchMock).not.toHaveBeenCalled();
      bearerToken.resolve("desktop-bearer-token");
      yield* Fiber.join(requestFiber);

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).not.toBe("include");
      expect(request.headers.get("authorization")).toBe("Bearer desktop-bearer-token");
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });
});
