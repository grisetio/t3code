import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthRelayConfigureScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import { ThreadId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";
import * as Toolkit from "effect/ai/Toolkit";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  linkTo,
  type ServedPeer,
  servePeer,
  layerNoOwnAddresses,
} from "./PeerLinks.testkit.ts";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkClientPairing: true,
  linkPairingForLink: true,
});
const NoTools = Toolkit.make();

const serveBox = (descriptor: ExecutionEnvironmentDescriptor = box) =>
  servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
  );

/** The laptop: its links, its own clients, and what answers a client asking to pair with a link. */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
  const authContext = yield* Layer.build(layerEnvironmentAuth("t3-peer-link-here-auth-"));
  const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
  const pairing = yield* PeerClientPairing.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
    Layer.provide(layerNoOwnAddresses),
    Layer.provide(FetchHttpClient.layer),
    Layer.build,
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
    pairing: Context.get(pairing, PeerClientPairing.PeerClientPairing),
    /** A client paired with the laptop, such as a phone. */
    client: (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
      auth.issueSession({ scopes, label: "Phone" }),
  };
});

const metadata = { deviceType: "mobile" as const };

/** Asks the box's route directly, as anything holding `bearer` could, and answers its status. */
const askBox = (b: ServedPeer, bearer: string | undefined, headers: Record<string, string> = {}) =>
  HttpClient.execute(
    HttpClientRequest.post(`${b.url}/api/peer-link/client-pairing`).pipe(
      HttpClientRequest.setHeaders({
        ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        ...headers,
      }),
      HttpClientRequest.setBody(
        HttpBody.text(
          JSON.stringify({ scopes: AuthStandardClientScopes, clientLabel: "Phone" }),
          "application/json",
        ),
      ),
    ),
  ).pipe(
    Effect.map((response) => response.status),
    Effect.provide(FetchHttpClient.layer),
  );

const linkTokenOf = (a: Effect.Success<typeof makeLaptop>) =>
  a.links.resolve(box.environmentId).pipe(Effect.map((resolved) => resolved.token));

it.effect(
  "a full-access link gets a client one pairing, with no more than the client holds here",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox();
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "full-access");
        // Holds less than a pairing code grants, and one scope no pairing code grants.
        const held = [
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthAccessWriteScope,
          AuthRelayConfigureScope,
        ];
        const phone = yield* a.client(held);

        const result = yield* a.pairing.request({ environmentId: box.environmentId }, phone);
        if (result.type !== "credential") return yield* Effect.die(result);
        expect(result).toMatchObject({
          environmentId: box.environmentId,
          label: "Box",
          urls: [b.url],
        });
        // The box's Connections says where the pairing came from, and can revoke it.
        expect(yield* b.auth.listPairingLinks()).toMatchObject([{ label: "Phone · via Laptop" }]);

        const session = yield* b.auth.exchangeBootstrapCredentialForAccessToken(
          result.credential,
          undefined,
          metadata,
        );
        expect(new Set(session.scope.split(" "))).toEqual(
          new Set([
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthAccessWriteScope,
          ]),
        );
        expect(session.scope).not.toContain(AuthTerminalOperateScope);
        const again = yield* b.auth
          .exchangeBootstrapCredentialForAccessToken(result.credential, undefined, metadata)
          .pipe(Effect.flip);
        expect(again._tag).toBe("ServerAuthInvalidCredentialError");

        // One the client never redeems is gone within minutes.
        const unused = yield* a.pairing.request({ environmentId: box.environmentId }, phone);
        if (unused.type !== "credential") return yield* Effect.die(unused);
        yield* TestClock.adjust("3 minutes");
        const late = yield* b.auth
          .exchangeBootstrapCredentialForAccessToken(unused.credential, undefined, metadata)
          .pipe(Effect.flip);
        expect(late._tag).toBe("ServerAuthInvalidCredentialError");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["auto"] as const)(
  "a %s link cannot pair a client, even when the linking environment is bypassed",
  (access: AuthMcpClientAccess) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox();
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, access);
        const phone = yield* a.client(AuthStandardClientScopes);

        expect(yield* a.pairing.request({ environmentId: box.environmentId }, phone)).toEqual({
          type: "unsupported",
          reason: "link_access",
          environmentId: box.environmentId,
          label: "Box",
          urls: [b.url],
        });
        expect(yield* Ref.get(b.bearers)).toEqual([]);

        expect(yield* askBox(b, yield* linkTokenOf(a))).toBe(403);
        expect(yield* b.auth.listPairingLinks()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("only a full-access link's own session reaches the box's pairing route", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const linkToken = yield* linkTokenOf(a);

      // An outside agent approved at full access is not a link.
      const agent = yield* b.auth.issueMcpClientSession({
        label: "Outside agent",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      expect(yield* askBox(b, agent.token)).toBe(403);

      // An agent's thread credential, which a link-started agent holds too, is not a session.
      const registry = yield* McpSessionRegistry.layer.pipe(
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(box.environmentId),
            getDescriptor: Effect.succeed(box),
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.build,
      );
      const thread = yield* Context.get(registry, McpSessionRegistry.McpSessionRegistry).issue({
        threadId: ThreadId.make("thread:box-link-started"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      expect(yield* askBox(b, thread.config.authorizationHeader.slice("Bearer ".length))).toBe(401);

      // The box's own administrator client pairs devices from Connections, not from here.
      const owner = yield* b.auth.issueSession({ scopes: AuthStandardClientScopes });
      expect(yield* askBox(b, owner.token)).toBe(401);
      expect(yield* askBox(b, undefined)).toBe(401);
      // A page in a browser never holds a link's token.
      expect(yield* askBox(b, linkToken, { origin: "https://example.com" })).toBe(403);
      expect(yield* b.auth.listPairingLinks()).toEqual([]);

      expect(yield* askBox(b, linkToken)).toBe(200);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked environment from before link pairing is never asked for one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(
        descriptorOf("environment-box", "Box", { linkClientPairing: true }),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const phone = yield* a.client([AuthAccessWriteScope]);

      // It would read the request as a client's and hand back a client pairing.
      expect(
        yield* a.pairing.requestForLink(
          { environmentId: box.environmentId, access: "auto" },
          phone,
        ),
      ).toMatchObject({ type: "unsupported", reason: "version" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** An environment that can be asked to link back, on a socket of its own. */
const serveReciprocal = (environmentId: string, label: string) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(
        descriptorOf(environmentId, label, { peerReciprocalLink: true }),
        McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
      ).pipe(Effect.provideContext(server)),
    ),
  );

/** Codes still waiting to be spent where `peer` runs, link codes included: Connections hides those. */
const waitingCodes = (peer: ServedPeer) =>
  peer.sql<{ readonly waiting: number }>`
    SELECT COUNT(*) AS waiting FROM auth_pairing_links
    WHERE revoked_at IS NULL AND consumed_at IS NULL
  `.pipe(Effect.map((rows) => rows[0]?.waiting ?? 0));

it.effect("a full-access link has the linked environment link back with the access asked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* serveReciprocal("environment-laptop", "Laptop");
      const b = yield* serveReciprocal("environment-box", "Box");
      yield* linkTo(a.links, b, "full-access");

      expect(
        yield* a.pairing.linkBack({
          environmentId: box.environmentId,
          access: "auto",
          urls: [a.url, "http://192.168.1.20:3773"],
        }),
      ).toEqual({ kind: "linked" });
      expect(Option.getOrThrow(yield* b.links.get(laptop.environmentId))).toMatchObject({
        label: "Laptop",
        urls: [a.url],
        access: "auto",
      });
      // The box signed in here with the code it was given, and nothing else is left waiting.
      expect((yield* a.linkedSessions).map((session) => session.client.label)).toEqual([
        "T3 Code · Box",
      ]);
      expect(yield* waitingCodes(a)).toBe(0);

      // Asked again, the box keeps the link it has, and the unspent code is withdrawn.
      expect(
        yield* a.pairing.linkBack({
          environmentId: box.environmentId,
          access: "full-access",
          urls: [a.url],
        }),
      ).toEqual({ kind: "linked", alreadyLinked: true });
      expect(Option.getOrThrow(yield* b.links.get(laptop.environmentId)).access).toBe("auto");
      expect(yield* a.linkedSessions).toHaveLength(1);
      expect(yield* waitingCodes(a)).toBe(0);
    }),
  ),
);

it.effect("a failed link back leaves the link there as it was and no code waiting here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* serveReciprocal("environment-laptop", "Laptop");
      const b = yield* serveReciprocal("environment-box", "Box");
      yield* linkTo(a.links, b, "full-access");
      const linkThere = yield* a.links.get(box.environmentId);

      // The address given answers as the box itself, so the box never signs in there.
      const elsewhere = yield* a.pairing.linkBack({
        environmentId: box.environmentId,
        access: "auto",
        urls: [b.url],
      });
      expect(elsewhere).toMatchObject({ kind: "failed", failure: "wrong_environment" });
      expect(yield* waitingCodes(a)).toBe(0);
      expect(yield* b.links.get(laptop.environmentId)).toEqual(Option.none());
      expect(yield* a.links.get(box.environmentId)).toEqual(linkThere);

      // Only addresses the box would send a code to count; with none, no code is minted.
      expect(
        yield* a.pairing.linkBack({
          environmentId: box.environmentId,
          access: "auto",
          urls: ["http://192.168.1.20:3773", "http://localhost:3773"],
        }),
      ).toEqual({ kind: "unsupported", reason: "no_reachable_address" });
      expect(yield* waitingCodes(a)).toBe(0);

      // The box asleep at every address is unreachable, before any code is minted.
      yield* Ref.set(b.asleep, true);
      const asleep = yield* a.pairing
        .linkBack({ environmentId: box.environmentId, access: "auto", urls: [a.url] })
        .pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(asleep)).toEqual({ kind: "unsupported", reason: "unreachable" });
      expect(yield* waitingCodes(a)).toBe(0);
      expect(yield* a.links.get(box.environmentId)).toEqual(linkThere);
    }),
  ),
);

it.effect("only a full-access link may ask for a link back, from a version that serves it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* serveReciprocal("environment-laptop", "Laptop");
      const b = yield* serveReciprocal("environment-box", "Box");
      yield* linkTo(a.links, b, "auto");
      expect(
        yield* a.pairing.linkBack({
          environmentId: box.environmentId,
          access: "auto",
          urls: [a.url],
        }),
      ).toEqual({ kind: "unsupported", reason: "link_access" });
      expect(yield* waitingCodes(a)).toBe(0);

      // The box refuses an auto link that asks anyway, before it reads the code.
      const code = yield* a.auth.issuePairingCredential({ access: "auto", purpose: "peer-link" });
      const token = (yield* a.links.resolve(box.environmentId)).token;
      const asked = yield* HttpClient.execute(
        HttpClientRequest.post(`${b.url}/api/peer-link/reciprocal`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
          HttpClientRequest.setBody(
            HttpBody.text(
              JSON.stringify({
                url: a.url,
                pairingCode: code.credential,
                access: "auto",
                expectedEnvironmentId: laptop.environmentId,
              }),
              "application/json",
            ),
          ),
        ),
      ).pipe(Effect.provide(FetchHttpClient.layer));
      expect(asked.status).toBe(403);
      expect(yield* b.links.get(laptop.environmentId)).toEqual(Option.none());

      // A machine from before link backs is never sent a code.
      const oldServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const old = yield* servePeer(
        descriptorOf("environment-old", "Old"),
        McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
      ).pipe(Effect.provideContext(oldServer));
      yield* linkTo(a.links, old, "full-access");
      expect(
        yield* a.pairing.linkBack({
          environmentId: EnvironmentId.make("environment-old"),
          access: "auto",
          urls: [a.url],
        }),
      ).toEqual({ kind: "unsupported", reason: "version" });
      // Only the code minted above for the refused request is waiting.
      expect(yield* waitingCodes(a)).toBe(1);
    }),
  ),
);
