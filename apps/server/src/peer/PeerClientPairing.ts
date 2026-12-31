import { type AuthEnvironmentScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  type PeerLinkClientPairingCredential,
  type PeerLinkClientPairingInput,
  type PeerLinkClientPairingRequest,
  type PeerLinkClientPairingResult,
  type PeerLinkLinkPairingInput,
  PeerLinkError,
  type PeerLinkBackInput,
  type PeerLinkBackResult,
  peerLinkFailureKind,
  type PeerLinkMetadata,
  type PeerLinkReciprocalRequest,
  type PeerLinkReciprocalResult,
} from "@t3tools/contracts/peerLink";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Exit from "effect/Exit";
import * as CloudLink from "../cloud/CloudLink.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as HostCapabilities from "../environment/HostCapabilities.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

/** Long enough for the client to reach the linked environment and redeem it, and no longer. */
const CLIENT_PAIRING_TTL = Duration.minutes(3);
const CLIENT_LABEL_MAX_LENGTH = 80;
/** The linked environment probes this one and signs in to it before it answers. */
const RECIPROCAL_TIMEOUT = Duration.seconds(60);

const ClientPairingApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** Why the linked environment will not mint a client pairing for this caller. */
export class PeerClientPairingRefused extends Schema.TaggedError<PeerClientPairingRefused>()(
  "PeerClientPairingRefused",
  {
    reason: Schema.Literals([
      "disabled",
      "not_a_link",
      "not_a_full_access_link",
      "no_scopes",
      "policy",
    ]),
    message: Schema.String,
  },
) {}

/**
 * The linked side: answers what the environment that links here asks over its link, such as a
 * one-time pairing credential for one of its clients.
 */
export class PeerClientPairingIssuer extends Context.Service<
  PeerClientPairingIssuer,
  {
    readonly issue: (
      caller: EnvironmentAuth.McpClientSession,
      request: PeerLinkClientPairingRequest,
    ) => Effect.Effect<
      PeerLinkClientPairingCredential,
      | PeerClientPairingRefused
      | EnvironmentAuth.ServerAuthInvalidCredentialError
      | EnvironmentAuth.ServerAuthInternalError
    >;
    /** Refuses anyone but a link, and every link while a managed policy switches them off. */
    readonly requireLink: (
      caller: EnvironmentAuth.McpClientSession,
    ) => Effect.Effect<void, PeerClientPairingRefused>;
    /** What this environment says of its machine, to any link. */
    readonly metadata: (
      caller: EnvironmentAuth.McpClientSession,
    ) => Effect.Effect<PeerLinkMetadata, PeerClientPairingRefused>;
    /** Links back to the environment a full-access link here comes from, with its code. */
    readonly reciprocate: (
      caller: EnvironmentAuth.McpClientSession,
      request: PeerLinkReciprocalRequest,
    ) => Effect.Effect<PeerLinkReciprocalResult, PeerClientPairingRefused>;
  }
>()("t3/peer/PeerClientPairing/PeerClientPairingIssuer") {}

/**
 * The linking side: gets a client of this environment a pairing credential for an environment
 * this one links to, so the client can connect there itself.
 */
export class PeerClientPairing extends Context.Service<
  PeerClientPairing,
  {
    readonly request: (
      input: PeerLinkClientPairingInput,
      client: {
        readonly sessionId: AuthSessionId;
        readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
      },
    ) => Effect.Effect<PeerLinkClientPairingResult, PeerLinkError>;
    /**
     * Gets a pairing code from an environment this one links to, for the client to link another
     * environment there with. The client made the request, so it is named beside the code.
     */
    readonly requestForLink: (
      input: PeerLinkLinkPairingInput,
      client: { readonly sessionId: AuthSessionId },
    ) => Effect.Effect<PeerLinkClientPairingResult, PeerLinkError>;
    /**
     * Has an environment this one links to at full access link back here, with a pairing code
     * minted here for it. The link there is never changed, whatever the answer.
     */
    readonly linkBack: (
      input: PeerLinkBackInput,
    ) => Effect.Effect<PeerLinkBackResult, PeerLinkError>;
  }
>()("t3/peer/PeerClientPairing") {}

/**
 * Where another machine could reach this one: never this machine's loopback, and plain http only
 * where `PeerLinks` there would send a pairing code: the tailnet, or a loopback that is not this
 * machine's own, as tests serve their environments.
 */
const peerReachableOrigins = (
  urls: ReadonlyArray<string>,
  isOwnLoopback: (host: string) => boolean,
) => {
  const origins: Array<string> = [];
  for (const url of urls) {
    const parsed = URL.parse(url);
    if (parsed === null || isOwnLoopback(parsed.hostname)) continue;
    const allowed =
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" &&
        (isTailnetHost(parsed.hostname) || isLocalLoopbackHost(parsed.hostname)));
    if (allowed && !origins.includes(parsed.origin)) origins.push(parsed.origin);
  }
  return origins;
};

const makeIssuer = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const hostCapabilities = yield* HostCapabilities.HostCapabilities;
  const links = yield* PeerLinks.PeerLinks;
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");

  // A full-access link's agents already run as this machine's user and could run
  // `t3 auth pairing create` or `t3 environment link` themselves, so acting for one adds no power.
  // Any lower link would gain more than it holds, and so would one an administrator's ceiling
  // holds below full access.
  const requireFullAccessLink = Effect.fnUntraced(function* (
    caller: EnvironmentAuth.McpClientSession,
    message: string,
  ) {
    if (disabled !== undefined) {
      return yield* new PeerClientPairingRefused({ reason: "disabled", message: disabled });
    }
    if (
      !caller.peerLink ||
      caller.access !== "full-access" ||
      (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
    ) {
      return yield* new PeerClientPairingRefused({ reason: "not_a_full_access_link", message });
    }
  });

  const issue: PeerClientPairingIssuer["Service"]["issue"] = Effect.fn(
    "PeerClientPairingIssuer.issue",
  )(function* (caller, request) {
    yield* requireFullAccessLink(caller, "Only a full-access link may pair a client here.");
    const via = caller.label.startsWith(PeerLinks.LINK_CLIENT_NAME_PREFIX)
      ? caller.label.slice(PeerLinks.LINK_CLIENT_NAME_PREFIX.length)
      : caller.label;
    const refusedByPolicy = (error: { readonly message: string }) =>
      Effect.fail(new PeerClientPairingRefused({ reason: "policy", message: error.message }));
    if (request.link !== undefined) {
      // A link pairing code, as this machine's own Sharing & access would mint: the full-access
      // caller could mint it by running the CLI here, so no access level is more than it holds.
      const issued = yield* auth
        .issuePairingCredential(
          { access: request.link.access, purpose: "peer-link", label: `Link · via ${via}` },
          undefined,
          caller.sessionId,
        )
        .pipe(Effect.catchTags({ ManagedPolicyRefusedError: refusedByPolicy }));
      return { credential: issued.credential, expiresAt: issued.expiresAt };
    }
    // Never more than the client holds where it asked, nor more than a pairing code grants.
    const scopes = AuthStandardClientScopes.filter((scope) => request.scopes.includes(scope));
    if (scopes.length === 0) {
      return yield* new PeerClientPairingRefused({
        reason: "no_scopes",
        message: "The client holds no access a pairing could carry.",
      });
    }
    const clientLabel = Array.from(request.clientLabel).slice(0, CLIENT_LABEL_MAX_LENGTH).join("");
    const issued = yield* auth
      .createPairingLink({
        callerSessionId: caller.sessionId,
        scopes,
        ttl: CLIENT_PAIRING_TTL,
        label: `${clientLabel} · via ${via}`,
      })
      .pipe(Effect.catchTags({ ManagedPolicyRefusedError: refusedByPolicy }));
    return { credential: issued.credential, expiresAt: issued.expiresAt };
  });

  const requireLink: PeerClientPairingIssuer["Service"]["requireLink"] = Effect.fn(
    "PeerClientPairingIssuer.requireLink",
  )(function* (caller) {
    if (disabled !== undefined) {
      return yield* new PeerClientPairingRefused({ reason: "disabled", message: disabled });
    }
    if (!caller.peerLink) {
      return yield* new PeerClientPairingRefused({
        reason: "not_a_link",
        message: "Only a linked environment's session may read this.",
      });
    }
  });

  const metadata: PeerClientPairingIssuer["Service"]["metadata"] = Effect.fn(
    "PeerClientPairingIssuer.metadata",
  )(function* (caller) {
    yield* requireLink(caller);
    const { descriptor, capabilities, settings } = yield* Effect.all(
      {
        descriptor: environment.getDescriptor,
        capabilities: hostCapabilities.get,
        settings: serverSettings.getSettings.pipe(Effect.option),
      },
      { concurrency: "unbounded" },
    );
    const tags = Option.isSome(settings) ? settings.value.environmentTags : [];
    return {
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      platform: descriptor.platform,
      hostCapabilities: capabilities,
      ...(tags.length === 0 ? {} : { tags }),
    };
  });

  const reciprocate: PeerClientPairingIssuer["Service"]["reciprocate"] = Effect.fn(
    "PeerClientPairingIssuer.reciprocate",
  )(function* (caller, request) {
    yield* requireFullAccessLink(caller, "Only a full-access link may ask to be linked back.");
    const input = {
      url: request.url,
      ...(request.alternateUrls === undefined ? {} : { alternateUrls: request.alternateUrls }),
      pairingCode: request.pairingCode,
      access: request.access,
      expectedEnvironmentId: request.expectedEnvironmentId,
      ...(request.expectedLabel === undefined ? {} : { expectedLabel: request.expectedLabel }),
    };
    const linked =
      (request.ifUnlinked ?? true)
        ? links.linkUnlessLinked(input)
        : links.link(input).pipe(Effect.map((link) => ({ link, alreadyLinked: false })));
    return yield* linked.pipe(
      Effect.map(({ alreadyLinked }): PeerLinkReciprocalResult => ({
        kind: "linked",
        ...(alreadyLinked ? { alreadyLinked } : {}),
      })),
      // The message never holds the pairing code: linking names addresses and the peer's refusal.
      Effect.catchTags({
        PeerLinkError: (error) =>
          Effect.succeed<PeerLinkReciprocalResult>({
            kind: "failed",
            failure: peerLinkFailureKind(error),
            detail: error.message,
          }),
      }),
    );
  });

  return PeerClientPairingIssuer.of({ issue, requireLink, metadata, reciprocate });
});

export const layerIssuer = Layer.effect(PeerClientPairingIssuer, makeIssuer);

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
  // The server knows its T3 Connect address; the CLI, which runs without it, has none to offer.
  const cloudLink = yield* Effect.serviceOption(CloudLink.CloudLink);
  const isOwnLoopback = yield* PeerLinks.LoopbackHost;

  /** What this environment's Connections calls the client that asked. */
  const clientLabelOf = (sessionId: AuthSessionId) =>
    auth.listClientSessions(sessionId).pipe(
      Effect.map((sessions) =>
        EnvironmentAuth.clientSessionLabel(
          sessions.find((session) => session.sessionId === sessionId)?.client,
        ),
      ),
      Effect.orElseSucceed(() => "T3 Code client"),
    );

  /** The unexpired link to `environmentId`, as stored. */
  const currentLink = Effect.fn("PeerClientPairing.currentLink")(function* (
    environmentId: PeerLinkClientPairingInput["environmentId"],
  ) {
    if (links.disabled !== undefined) {
      return yield* new PeerLinkError({ reason: "disabled", message: links.disabled });
    }
    const stored = yield* links.get(environmentId);
    if (Option.isNone(stored)) {
      return yield* new PeerLinkError({
        reason: "unknown_link",
        message: "This environment is no longer linked to that one.",
      });
    }
    const { label, expiresAt } = stored.value;
    if (DateTime.isLessThanOrEqualTo(expiresAt, yield* DateTime.now)) {
      return yield* new PeerLinkError({
        reason: "expired",
        message: `The link to ${label} expired. Link it again with a new pairing code from ${label}.`,
      });
    }
    return stored.value;
  });

  const peerLinkApi = (url: string) =>
    HttpApiClient.make(ClientPairingApi, { baseUrl: url }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  /** Asks the linked environment for a pairing; `payload` says for whom. */
  const ask = Effect.fn("PeerClientPairing.ask")(function* (
    input: { readonly environmentId: PeerLinkClientPairingInput["environmentId"] },
    sessionId: AuthSessionId,
    payload: (clientLabel: string) => PeerLinkClientPairingRequest,
  ) {
    const { environmentId, label, urls, access } = yield* currentLink(input.environmentId);
    const unsupported = (
      reason: Extract<PeerLinkClientPairingResult, { type: "unsupported" }>["reason"],
      name = label,
    ): PeerLinkClientPairingResult => ({
      type: "unsupported",
      environmentId,
      label: name,
      urls,
      reason,
    });
    // The linked environment refuses this too; asking would only spend a round trip.
    if (access !== "full-access") return unsupported("link_access");
    const resolved = yield* links.resolve(input.environmentId).pipe(Effect.option);
    if (Option.isNone(resolved)) return unsupported("unreachable");
    const peer = resolved.value;
    const request = payload(yield* clientLabelOf(sessionId));
    if (
      peer.capabilities.linkClientPairing !== true ||
      // One from before this would read the request as a client's and pair the client instead.
      (request.link !== undefined && peer.capabilities.linkPairingForLink !== true)
    ) {
      return unsupported("version", peer.link.label);
    }
    const api = yield* peerLinkApi(peer.url);
    return yield* api.peerLink
      .clientPairing({
        headers: { authorization: `Bearer ${peer.token}` },
        payload: request,
      })
      .pipe(
        Effect.timeout(PeerLinks.probeTimeout(peer.url)),
        Effect.map((issued): PeerLinkClientPairingResult => ({
          type: "credential",
          environmentId,
          label: peer.link.label,
          urls,
          credential: issued.credential,
          expiresAt: issued.expiresAt,
        })),
        // No cause is logged or returned: a response this version cannot read may hold the credential.
        Effect.catchTags({
          HttpClientError: () => Effect.succeed(unsupported("unreachable", peer.link.label)),
          TimeoutError: () => Effect.succeed(unsupported("unreachable", peer.link.label)),
        }),
        Effect.orElseSucceed(() => unsupported("refused", peer.link.label)),
      );
  });

  const request: PeerClientPairing["Service"]["request"] = (input, client) =>
    ask(input, client.sessionId, (clientLabel) => ({ scopes: client.scopes, clientLabel }));

  const requestForLink: PeerClientPairing["Service"]["requestForLink"] = (input, client) =>
    ask(input, client.sessionId, (clientLabel) => ({
      scopes: [],
      clientLabel,
      link: { access: input.access },
    }));

  /** Addresses the linked environment could reach this one at, the given ones first. */
  const ownAddresses = Effect.fn("PeerClientPairing.ownAddresses")(function* (
    given: ReadonlyArray<string>,
  ) {
    const [state, endpoints] = yield* Effect.all(
      [
        Option.match(cloudLink, {
          onNone: () => Effect.succeedNone,
          onSome: (connect) => connect.linkState().pipe(Effect.option),
        }),
        directEndpoints.resolve().pipe(Effect.orElseSucceed(() => [])),
      ],
      { concurrency: "unbounded" },
    );
    const tunnel = Option.isSome(state) ? state.value.tunnelHostname : undefined;
    return peerReachableOrigins(
      [
        ...given,
        ...(tunnel === undefined ? [] : [`https://${tunnel}`]),
        ...endpoints.map((endpoint) => endpoint.httpBaseUrl),
      ],
      isOwnLoopback,
    );
  });

  const linkBack: PeerClientPairing["Service"]["linkBack"] = Effect.fn(
    "PeerClientPairing.linkBack",
  )(function* (input) {
    const stored = yield* currentLink(input.environmentId);
    // The linked environment refuses this too; asking would only spend a round trip.
    if (stored.access !== "full-access") return { kind: "unsupported", reason: "link_access" };
    const resolved = yield* links.resolve(input.environmentId).pipe(Effect.option);
    if (Option.isNone(resolved)) return { kind: "unsupported", reason: "unreachable" };
    const peer = resolved.value;
    if (peer.capabilities.peerReciprocalLink !== true) {
      return { kind: "unsupported", reason: "version" };
    }
    const [url, ...alternateUrls] = yield* ownAddresses(input.urls ?? []);
    if (url === undefined) return { kind: "unsupported", reason: "no_reachable_address" };
    const self = yield* environment.getDescriptor;
    const issued = yield* auth
      .issuePairingCredential({
        access: input.access,
        purpose: "peer-link",
        label: `Link back · ${peer.link.label}`,
      })
      .pipe(
        Effect.catchTags({
          ManagedPolicyRefusedError: (error) =>
            Effect.fail(new PeerLinkError({ reason: "disabled", message: error.message })),
        }),
        Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
          Effect.fail(
            new PeerLinkError({
              reason: "storage",
              message: "A pairing code for the link back could not be created here.",
              cause,
            }),
          ),
        ),
      );
    const label = self.label.trim();
    const api = yield* peerLinkApi(peer.url);
    const answer = yield* api.peerLink
      .reciprocal({
        headers: { authorization: `Bearer ${peer.token}` },
        payload: {
          url,
          ...(alternateUrls.length === 0 ? {} : { alternateUrls }),
          pairingCode: issued.credential,
          access: input.access,
          expectedEnvironmentId: self.environmentId,
          ...(label === "" ? {} : { expectedLabel: label }),
          ifUnlinked: input.ifUnlinked ?? true,
        },
      })
      .pipe(
        Effect.timeout(RECIPROCAL_TIMEOUT),
        Effect.map((result): PeerLinkBackResult => result),
        // No cause is logged or returned: the request carried the pairing code.
        Effect.catchTags({
          HttpClientError: () =>
            Effect.succeed<PeerLinkBackResult>({ kind: "unsupported", reason: "unreachable" }),
          TimeoutError: () =>
            Effect.succeed<PeerLinkBackResult>({ kind: "unsupported", reason: "unreachable" }),
        }),
        Effect.orElseSucceed((): PeerLinkBackResult => ({
          kind: "unsupported",
          reason: "refused",
        })),
        // Unless the linked environment spent it, no pairing code is left waiting here.
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) && exit.value.kind === "linked" && exit.value.alreadyLinked !== true
            ? Effect.void
            : auth.revokePairingLink(issued.id).pipe(Effect.ignore),
        ),
      );
    return answer;
  });

  return PeerClientPairing.of({ request, requestForLink, linkBack });
});

export const layer = Layer.effect(PeerClientPairing, make);
