import {
  AuthMcpClientAccess,
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  EnvironmentHttpApi,
  EnvironmentId,
  EnvironmentTags,
  type ExecutionEnvironmentCapabilities,
  type ExecutionEnvironmentDescriptor,
  ExecutionEnvironmentPlatform,
  HostCapabilities,
  managedCapabilityDenial,
  MCP_PEER_LINK_SOFTWARE_ID,
  type PeerLink,
  type PeerLinkCreateInput,
  PeerLinkError,
  type PeerLinkMetadata,
  type PeerLinkName,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

const PeerHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** The redirect registered for a link. Nothing ever listens there: the code comes back in the response. */
const LINK_REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
/**
 * How long a peer's descriptor or MCP handshake may take before a route counts
 * as unreachable. A tailnet or relayed route to a machine that is waking up takes longer.
 */
export const probeTimeout = (origin: string) =>
  isLocalLoopbackHost(new URL(origin).hostname) ? Duration.seconds(3) : Duration.seconds(10);
/** How long a listing waits on a link's addresses; a real call still gives a waking peer `probeTimeout`. */
const LIST_PROBE_TIMEOUT = Duration.seconds(3);
/** How long a peer may take to say what its machine is; a slow answer keeps the last one. */
const METADATA_TIMEOUT = Duration.seconds(5);
/** How often listing or using a link asks the peer about its machine again. */
const METADATA_REFRESH_INTERVAL = Duration.seconds(60);
const LINK_REJECTED_MESSAGE =
  "The linked environment no longer accepts this link. It may have been revoked there; link it again.";

/** Node's TLS verification code in a failed request's cause chain, if any. */
const certificateErrorCode = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth++) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH/.test(
        current.code,
      )
    )
      return current.code;
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
};

/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
}

/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "T3 Code · ";

/**
 * Links from this environment to others. Linking signs this environment in to
 * the peer's `/mcp` as an outside agent with a pairing code from the peer, the
 * same MCP OAuth flow an outside agent uses, without a browser. The peer's
 * session token is kept in the server secret store; the table keeps the rest.
 */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Why links are off here, when a managed policy switches them off; links stay unlinkable. */
    readonly disabled?: string | undefined;
    readonly link: (input: PeerLinkCreateInput) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Links like `link` with `ifUnlinked`: a machine whose link has not expired, even one a
     * concurrent link just made, is left as it is.
     */
    readonly linkUnlessLinked: (
      input: PeerLinkCreateInput,
    ) => Effect.Effect<{ readonly link: PeerLink; readonly alreadyLinked: boolean }, PeerLinkError>;
    /** Each link's status now; what reachable peers say of themselves is refreshed afterwards. */
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /**
     * Like `list`, but waits for each reachable peer to say what it is, which renews the link's
     * session there, so a one-shot check keeps an idle link alive and shows the peer's answer.
     */
    readonly listFresh: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The unexpired links' names, from what is stored, without asking any peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** The stored link, without asking the peer whether it answers. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /** Forgets the link here, then asks the peer to end the link's session. */
    readonly unlink: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly removed: boolean; readonly endedThere: boolean }, PeerLinkError>;
    /** An address that answers as the linked peer, with its token, ready to call. */
    readonly resolve: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /**
     * Records the outcome of a call, so listing shows whether the peer answered last time. With
     * `secretName`, only while the link still holds that token, so a late answer about a replaced
     * link never lands on its replacement.
     */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: { readonly error: string | null },
      secretName?: string,
    ) => Effect.Effect<void>;
    /** Records a later end the peer gives the link's session: using a link renews it there. */
    readonly recordExpiry: (
      environmentId: EnvironmentId,
      expiresAt: DateTime.Utc,
      secretName?: string,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLinks") {}

interface PeerLinkRow {
  readonly environment_id: string;
  readonly secret_name: string;
  readonly label: string;
  readonly urls_json: string;
  readonly access: string;
  readonly linked_at: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
  readonly fenced: number;
  readonly metadata_json: string | null;
}

/** What a peer last said of its machine. */
type PeerMetadata = Pick<PeerLink, "platform" | "hostCapabilities" | "tags">;

/** How a peer answered a link's metadata read: refusing the session itself is `rejected`. */
type MetadataAnswer =
  | { readonly _tag: "metadata"; readonly metadata: PeerLinkMetadata }
  | { readonly _tag: "rejected" }
  | { readonly _tag: "none" };

const decodeMetadataObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePlatform = Schema.decodeUnknownOption(ExecutionEnvironmentPlatform);
const decodeHostCapabilities = Schema.decodeUnknownOption(HostCapabilities);
const decodeTags = Schema.decodeUnknownOption(EnvironmentTags);

const encodeMetadata = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      platform: Schema.optionalKey(ExecutionEnvironmentPlatform),
      hostCapabilities: Schema.optionalKey(HostCapabilities),
      tags: Schema.optionalKey(EnvironmentTags),
    }),
  ),
);

/** In a fixed key order, so equal metadata always serializes the same. */
const peerMetadata = (from: {
  readonly [Key in keyof PeerMetadata]?: PeerMetadata[Key] | undefined;
}): PeerMetadata => ({
  ...(from.platform === undefined ? {} : { platform: from.platform }),
  ...(from.hostCapabilities === undefined ? {} : { hostCapabilities: from.hostCapabilities }),
  ...(from.tags === undefined ? {} : { tags: from.tags }),
});

/** A row another version wrote, or a damaged one, keeps the fields that still read. */
const metadataOf = Effect.fnUntraced(function* (row: PeerLinkRow): Effect.fn.Return<PeerMetadata> {
  if (row.metadata_json === null) return {};
  const parsed = decodeMetadataObject(row.metadata_json);
  if (Option.isNone(parsed)) {
    yield* Effect.logDebug("Ignoring a linked environment's unreadable metadata", {
      environmentId: row.environment_id,
    });
    return {};
  }
  const { platform, hostCapabilities, tags } = parsed.value;
  return peerMetadata({
    platform: Option.getOrUndefined(decodePlatform(platform)),
    hostCapabilities: Option.getOrUndefined(decodeHostCapabilities(hostCapabilities)),
    tags: Option.getOrUndefined(decodeTags(tags)),
  });
});

const decodeUrls = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUrls = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccess);

/** Fails with a fixed storage error that keeps its cause; the log gets the details. */
const failStorage = (cause: unknown) =>
  Effect.logWarning("Peer link storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message:
            "Linked environments could not be read or saved here. The server log has details.",
          cause,
        }),
      ),
    ),
  );

/**
 * The base URL a peer is reached at, normalised to its origin. The pairing
 * code and then the link's token travel to it, so plain http is accepted only
 * where the network already encrypts: this machine, or a Tailscale address.
 */
const peerOrigin = (url: string) => {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        // Never the address as given: it may hold a username, password or query.
        message: "That address is not an http or https address.",
      }),
    );
  }
  if (
    parsed.protocol === "http:" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  ) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        message: `${parsed.origin} is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
      }),
    );
  }
  return Effect.succeed(parsed.origin);
};

/** The system error under a failed connection, such as ECONNREFUSED or ENOTFOUND. */
const connectionCode = (cause: unknown) =>
  [cause, Predicate.hasProperty(cause, "cause") ? cause.cause : undefined]
    .map((error) => (Predicate.hasProperty(error, "code") ? error.code : undefined))
    .find(Predicate.isString);

/** Why `origin` did not answer as T3 Code, short enough for a toast. Never echoes a body. */
const probeFailure = (
  origin: string,
  error: HttpClientError.HttpClientError | Schema.SchemaError | Cause.TimeoutError,
  timeout: Duration.Duration,
) => {
  const unreachable = (message: string) => new PeerLinkError({ reason: "unreachable", message });
  const certificate = certificateErrorCode(error);
  if (certificate !== undefined) {
    return unreachable(`${origin} presented a certificate this machine rejected (${certificate}).`);
  }
  if (Cause.isTimeoutError(error)) {
    return unreachable(`${origin} did not answer within ${Duration.toSeconds(timeout)} seconds.`);
  }
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError") {
    const code = connectionCode(error.reason.cause);
    return unreachable(
      code === undefined ? `${origin} did not answer.` : `${origin} did not answer (${code}).`,
    );
  }
  return new PeerLinkError({
    reason: "not_a_t3_environment",
    message: `${origin} answered, but not as a T3 Code environment this version understands.`,
  });
};

/** Whether a host is this machine's own loopback. Tests serve their peers there, so they narrow it. */
export const LoopbackHost = Context.Reference<(host: string) => boolean>(
  "t3/peer/PeerLinks/LoopbackHost",
  { defaultValue: () => isLocalLoopbackHost },
);

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
const linkLimitsHold = (peer: { readonly capabilities: ExecutionEnvironmentCapabilities }) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const isOwnLoopback = yield* LoopbackHost;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");

  /** A fresh name for one link's token; the row records it. */
  const newSecretName = random.randomBytes(16).pipe(
    Effect.map((bytes) => `peer-link-${Hex.encode(bytes)}`),
    Effect.orDie,
  );

  // Only the origin `peerOrigin` checked may receive a pairing code or token:
  // a redirect could forward them anywhere, including plain http.
  // Their connections look names up through the peer gate, so names the resolver does not
  // answer cannot hold up other outbound requests.
  const clock = yield* Clock.clockWith(Effect.succeed);
  const peerNameResolver =
    (yield* PeerNameLookup.Resolver) ??
    (yield* Effect.acquireRelease(
      Effect.all({
        executable: HostProcess.ExecutablePath,
        isExecutable: HostProcess.IsExecutable,
        environment: HostProcess.Environment,
        platform: HostProcess.Platform,
      }).pipe(Effect.map(PeerNameLookup.makeWorkerResolver)),
      (resolver) => Effect.sync(resolver.close),
    ));
  // Metadata refreshes outlive the listing that started them, and end with the server.
  const scope = yield* Effect.scope;
  const peerNames = PeerNameLookup.make(peerNameResolver, () => clock.currentTimeMillisUnsafe());
  const peerFetch = yield* Effect.acquireRelease(
    Effect.sync(() => PeerNameLookup.makeFetch(peerNames.lookup)),
    (made) => Effect.promise(() => made.close()),
  );
  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    response.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(FetchHttpClient.Fetch, peerFetch.fetch),
    ),
  );

  const clientFor = (origin: string) =>
    HttpApiClient.make(PeerHttpApi, { baseUrl: origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, peerHttpClient),
    );

  /** The environment answering at `origin`, or why nothing there answers as T3 Code. */
  const probe = (origin: string) => {
    const timeout = probeTimeout(origin);
    return clientFor(origin).pipe(
      Effect.flatMap((client) => client.metadata.descriptor()),
      // A brief network drop must not list a live peer as down; the timeout still bounds both tries.
      Effect.retry({
        times: 1,
        schedule: Schedule.spaced("1 second"),
        while: (error) => certificateErrorCode(error) === undefined,
      }),
      Effect.timeout(timeout),
      // No cause: a decode error can carry the response body to the client.
      Effect.mapError((error) => probeFailure(origin, error, timeout)),
    );
  };

  /** Whether `url` answers as `environmentId`, counting any failure as no. */
  const answersAs = Effect.fn("PeerLinks.answersAs")(function* (
    url: string,
    environmentId: EnvironmentId,
  ) {
    const found = yield* probe(url).pipe(Effect.option);
    return Option.filter(found, (peer) => peer.environmentId === environmentId);
  });

  const toLink = Effect.fn("PeerLinks.toLink")(function* (row: PeerLinkRow) {
    return {
      environmentId: EnvironmentId.make(row.environment_id),
      label: row.label,
      urls: yield* decodeUrls(row.urls_json),
      access: yield* decodeAccess(row.access),
      linkedAt: DateTime.makeUnsafe(row.linked_at),
      // Its token predates link fencing, so the peer would not fence its work:
      // like an expired link, only a new pairing code brings it back.
      expiresAt: DateTime.makeUnsafe(row.fenced === 1 ? row.expires_at : row.linked_at),
      lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
      lastError: row.last_error,
      ...(yield* metadataOf(row)),
    } satisfies PeerLink;
  }, Effect.catch(failStorage));

  /** When each peer was last asked about its machine, so a busy link asks once a minute. */
  const metadataAskedAt = new Map<EnvironmentId, number>();
  const metadataDue = (environmentId: EnvironmentId) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const last = metadataAskedAt.get(environmentId);
        if (last !== undefined && now - last < Duration.toMillis(METADATA_REFRESH_INTERVAL)) {
          return false;
        }
        metadataAskedAt.set(environmentId, now);
        return true;
      }),
    );

  const sameToken = (secretName: string | undefined) =>
    secretName === undefined ? sql`` : sql`AND secret_name = ${secretName}`;

  const recordOutcome: PeerLinks["Service"]["recordOutcome"] = (
    environmentId,
    outcome,
    secretName,
  ) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        outcome.error === null
          ? sql`
              UPDATE peer_environment_links
              SET last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
              WHERE environment_id = ${environmentId} ${sameToken(secretName)}
            `
          : sql`
              UPDATE peer_environment_links SET last_error = ${outcome.error}
              WHERE environment_id = ${environmentId} ${sameToken(secretName)}
            `,
      ),
      Effect.asVoid,
      Effect.ignoreCause({ log: true }),
    );

  const recordExpiry: PeerLinks["Service"]["recordExpiry"] = (
    environmentId,
    expiresAt,
    secretName,
  ) =>
    sql`
      UPDATE peer_environment_links SET expires_at = ${DateTime.formatIso(expiresAt)}
      WHERE environment_id = ${environmentId} AND expires_at < ${DateTime.formatIso(expiresAt)}
        ${sameToken(secretName)}
    `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));

  /**
   * What the peer at `url` says of its machine to the link's session. `rejected` when it refuses
   * the session itself; any other failure, such as an older peer without the route, is no answer.
   */
  const fetchMetadata = (
    url: string,
    token: string,
    environmentId: EnvironmentId,
  ): Effect.Effect<MetadataAnswer> =>
    clientFor(url).pipe(
      Effect.flatMap((client) =>
        client.peerLink.metadata({ headers: { authorization: `Bearer ${token}` } }),
      ),
      Effect.timeout(METADATA_TIMEOUT),
      Effect.map((metadata): MetadataAnswer =>
        metadata.environmentId === environmentId
          ? { _tag: "metadata", metadata }
          : { _tag: "none" },
      ),
      Effect.catchTags({
        EnvironmentHttpUnauthorizedError: () =>
          Effect.succeed<MetadataAnswer>({ _tag: "rejected" }),
      }),
      // No cause is logged: it could carry the response.
      Effect.orElseSucceed((): MetadataAnswer => ({ _tag: "none" })),
    );

  /**
   * Saves what the peer says of its machine, the later end its read gave the link's session, or
   * that it refused the session. A failed read keeps the saved values. Writes land only while the
   * link still holds the token under `secretName`.
   */
  const refreshMetadata = Effect.fn("PeerLinks.refreshMetadata")(function* (
    link: PeerLink,
    url: string,
    peer: ExecutionEnvironmentDescriptor,
    secretName: string,
    token: Effect.Effect<Option.Option<string>>,
  ) {
    // Every version that serves the route says so, so the token never goes to one without it.
    const served =
      peer.capabilities.hostCapabilities === true || peer.capabilities.environmentTags === true;
    const fetched: MetadataAnswer = served
      ? yield* token.pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed<MetadataAnswer>({ _tag: "none" }),
              onSome: (bearer) => fetchMetadata(url, bearer, link.environmentId),
            }),
          ),
        )
      : { _tag: "none" };
    const reported: PeerMetadata =
      fetched._tag === "metadata" ? fetched.metadata : served ? link : {};
    const next = peerMetadata({
      platform: peer.platform,
      hostCapabilities: reported.hostCapabilities,
      tags: reported.tags,
    });
    const { platform: _platform, hostCapabilities: _hostCapabilities, tags: _tags, ...rest } = link;
    const encoded = yield* encodeMetadata(next).pipe(Effect.option);
    const saved = yield* encodeMetadata(peerMetadata(link)).pipe(Effect.option);
    if (Option.isSome(encoded) && !Option.contains(saved, encoded.value)) {
      yield* sql`
        UPDATE peer_environment_links SET metadata_json = ${encoded.value}
        WHERE environment_id = ${link.environmentId} AND secret_name = ${secretName}
      `.pipe(Effect.ignoreCause({ log: true }));
    }
    const described = { ...rest, ...next } satisfies PeerLink;
    if (fetched._tag === "rejected") {
      yield* recordOutcome(link.environmentId, { error: LINK_REJECTED_MESSAGE }, secretName);
      return { ...described, lastError: LINK_REJECTED_MESSAGE } satisfies PeerLink;
    }
    if (fetched._tag === "none") return described;
    const renewed = fetched.metadata.expiresAt;
    if (renewed !== undefined) yield* recordExpiry(link.environmentId, renewed, secretName);
    yield* recordOutcome(link.environmentId, { error: null }, secretName);
    return {
      ...described,
      expiresAt: renewed === undefined ? link.expiresAt : DateTime.max(link.expiresAt, renewed),
      lastReachedAt: yield* DateTime.now,
      lastError: null,
    } satisfies PeerLink;
  });

  /** Refreshes a link's metadata once it is due, without holding up the caller. */
  const refreshMetadataLater = (
    link: PeerLink,
    url: string,
    peer: ExecutionEnvironmentDescriptor,
    secretName: string,
    token: Effect.Effect<Option.Option<string>>,
  ) =>
    metadataDue(link.environmentId).pipe(
      Effect.flatMap((due) =>
        due
          ? refreshMetadata(link, url, peer, secretName, token).pipe(
              Effect.ignore,
              Effect.forkIn(scope),
            )
          : Effect.void,
      ),
      Effect.asVoid,
    );

  /** A link's token by its secret's name, none when it cannot be read. */
  const tokenOf = (secretName: string) =>
    secrets.get(secretName).pipe(
      Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
      Effect.orElseSucceed(() => Option.none<string>()),
    );

  const readRows = sql<PeerLinkRow>`
    SELECT * FROM peer_environment_links ORDER BY label, environment_id
  `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));

  const readRow = (environmentId: EnvironmentId) =>
    sql<PeerLinkRow>`
      SELECT * FROM peer_environment_links WHERE environment_id = ${environmentId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  /** Signs in to the peer's `/mcp` with a pairing code: register, decide, exchange. */
  const signIn = Effect.fn("PeerLinks.signIn")(
    function* (origin: string, input: PeerLinkCreateInput, clientName: string) {
      const client = yield* clientFor(origin);
      // Only the peer's own refusals are rejections. A dropped connection or
      // an answer this version cannot read is classified below.
      const registered = yield* client.mcpOAuth
        .register({
          payload: {
            client_name: clientName,
            redirect_uris: [LINK_REDIRECT_URI],
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
          },
        })
        .pipe(
          // A plain Schema.Error has no tag to catch by.
          Effect.catchIf(Schema.is(AuthMcpRegistrationError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused to register this environment: ${error.message}`,
              }),
            ),
          ),
        );
      const verifier = Base64Url.encode(yield* random.randomBytes(32));
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
      );
      const state = Base64Url.encode(yield* random.randomBytes(16));
      const resource = `${origin}/mcp`;
      const decided = yield* client.mcpOAuth
        .decision({
          headers: {},
          payload: {
            authorization: {
              response_type: "code",
              client_id: registered.client_id,
              redirect_uri: LINK_REDIRECT_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: Redacted.make(state),
              resource,
            },
            decision: { _tag: "pairing-code", access: input.access, code: input.pairingCode },
          },
        })
        .pipe(
          Effect.catchTags({
            AuthMcpApprovalError: (error) =>
              Effect.fail(
                new PeerLinkError({ reason: "pairing_rejected", message: error.message }),
              ),
          }),
        );
      const redirect = URL.parse(decided.redirectTo);
      if (redirect === null) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${origin} answered the sign-in with an address this version cannot read. Update both environments.`,
        });
      }
      const code = redirect.searchParams.get("code");
      if (code === null || redirect.searchParams.get("state") !== state) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            redirect.searchParams.get("error_description") ??
            "The peer did not approve the link. Check the pairing code and try again.",
        });
      }
      return yield* client.mcpOAuth
        .token({
          payload: {
            grant_type: "authorization_code",
            code: Redacted.make(code),
            redirect_uri: LINK_REDIRECT_URI,
            client_id: registered.client_id,
            code_verifier: Redacted.make(verifier),
            resource,
          },
        })
        .pipe(
          Effect.catchIf(Schema.is(AuthMcpTokenError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused the sign-in: ${error.message}`,
              }),
            ),
          ),
        );
    },
    (effect, origin) =>
      effect.pipe(
        // Endpoint errors are mapped above; what is left is the transport or an
        // answer this version cannot decode.
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "incompatible",
                message: `${origin} answered in a shape this version does not understand. Update both environments.`,
                cause,
              }),
            ),
          HttpClientError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "unreachable",
                message: `${origin} stopped answering while linking.`,
                cause,
              }),
            ),
        }),
      ),
  );

  /**
   * The addresses that answer as `environmentId`, in the order given, with
   * what the first one answered. Addresses this environment would not send
   * credentials to are skipped; when none answers as it, the failure says why
   * for each.
   */
  const answeringAs = Effect.fn("PeerLinks.answeringAs")(function* (
    urls: ReadonlyArray<string>,
    environmentId: EnvironmentId,
    name: string,
  ) {
    const checked = yield* Effect.forEach(
      urls,
      (url) =>
        Effect.gen(function* () {
          const origin = yield* peerOrigin(url);
          // Loopback is this machine, where anything may answer as the one picked.
          if (isOwnLoopback(new URL(origin).hostname)) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} is this machine, not ${name}.`,
            });
          }
          const descriptor = yield* probe(origin);
          if (descriptor.environmentId !== environmentId) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} answered as another environment, ${descriptor.label}.`,
              answeredAs: descriptor.label,
            });
          }
          return { origin, descriptor };
        }).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const matching = checked.flatMap((result) =>
      Result.isSuccess(result) ? [result.success] : [],
    );
    const first = matching[0];
    if (first === undefined) {
      const failures = checked.flatMap((result) =>
        Result.isFailure(result) ? [result.failure] : [],
      );
      const answeredAs = failures.find((failure) => failure.answeredAs !== undefined)?.answeredAs;
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `This environment could not reach ${name}: ${failures.map((failure) => failure.message).join(" ")}`,
        ...(answeredAs === undefined ? {} : { answeredAs }),
      });
    }
    // Each address is kept once, even when two spellings share an origin.
    const origins = [...new Set(matching.map((found) => found.origin))];
    return { primary: first.origin, peer: first.descriptor, origins };
  });

  /** The peer at `url`, with every address checked for credentials first. */
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (urls: ReadonlyArray<string>) {
    const origins = yield* Effect.forEach(urls, peerOrigin);
    const primary = origins[0]!;
    return { primary, peer: yield* probe(primary), origins };
  });

  /** Best effort: ends a session at the peer that this environment will never use. */
  const revokeUnused = (origin: string, token: string) =>
    clientFor(origin).pipe(
      Effect.flatMap((client) =>
        client.mcpOAuth.revoke({ payload: { token: Redacted.make(token) } }),
      ),
      Effect.timeout(probeTimeout(origin)),
      Effect.ignore,
    );

  const linkWith = Effect.fn("PeerLinks.link")(function* (input: PeerLinkCreateInput) {
    if (disabled !== undefined) {
      return yield* new PeerLinkError({ reason: "disabled", message: disabled });
    }
    const keepLinked = input.ifUnlinked === true;
    const urls = [input.url, ...(input.alternateUrls ?? [])];
    // The user picked a machine: link through the addresses that answer as
    // it, so one that now answers as another never receives the pairing code.
    const { primary, peer, origins } =
      input.expectedEnvironmentId === undefined
        ? yield* answeringAt(urls)
        : yield* answeringAs(
            urls,
            input.expectedEnvironmentId,
            input.expectedLabel ?? input.expectedEnvironmentId,
          );
    const row = yield* readRow(peer.environmentId);
    const stored = Option.isSome(row) ? yield* toLink(row.value) : undefined;
    const current =
      stored !== undefined && DateTime.isGreaterThan(stored.expiresAt, yield* DateTime.now)
        ? stored
        : undefined;
    // Spares the pairing code; the write below still keeps a link made while this one signs in.
    if (keepLinked && current !== undefined) return { link: current, alreadyLinked: true };
    // Anything can answer as a linked machine, so an address alone renews its
    // link only where the link already reaches it, and never moves it.
    if (
      input.expectedEnvironmentId === undefined &&
      current !== undefined &&
      !current.urls.includes(primary)
    ) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${primary} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      });
    }
    const self = yield* environment.getDescriptor;
    if (peer.environmentId === self.environmentId) {
      return yield* new PeerLinkError({
        reason: "self",
        message: "That address is this environment.",
      });
    }
    if (!linkLimitsHold(peer)) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${peer.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
      });
    }
    const issued = yield* signIn(primary, input, `${LINK_CLIENT_NAME_PREFIX}${self.label}`);
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const linked: PeerLink = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: origins,
      access: input.access,
      linkedAt: now,
      expiresAt: DateTime.add(now, { seconds: issued.expires_in }),
      lastReachedAt: now,
      lastError: null,
    };
    // The token goes under a name of its own before the row points at it,
    // so the row and its token are replaced together.
    const secretName = yield* newSecretName;
    yield* secrets
      .set(secretName, new TextEncoder().encode(issued.access_token))
      .pipe(Effect.catch(failStorage));
    // A token no row names could never be removed.
    const { previous, written } = yield* Effect.gen(function* () {
      const urlsJson = yield* encodeUrls(origins).pipe(Effect.catch(failStorage));
      const previous = yield* readRow(peer.environmentId);
      // With `ifUnlinked`, one statement both checks and replaces, so of two links racing to the
      // same machine only one replaces an active row.
      const replaced = yield* sql<{ readonly secret_name: string }>`
        INSERT INTO peer_environment_links (
          environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
          last_reached_at, last_error, fenced
        ) VALUES (
          ${linked.environmentId}, ${secretName}, ${linked.label}, ${urlsJson}, ${linked.access},
          ${DateTime.formatIso(linked.linkedAt)}, ${DateTime.formatIso(linked.expiresAt)},
          ${nowIso}, NULL, 1
        )
        ON CONFLICT (environment_id) DO UPDATE SET
          secret_name = excluded.secret_name,
          fenced = excluded.fenced,
          label = excluded.label,
          urls_json = excluded.urls_json,
          access = excluded.access,
          linked_at = excluded.linked_at,
          expires_at = excluded.expires_at,
          last_reached_at = excluded.last_reached_at,
          last_error = NULL
        WHERE ${keepLinked ? 0 : 1} = 1
          OR peer_environment_links.fenced = 0
          OR peer_environment_links.expires_at <= ${nowIso}
        RETURNING secret_name
      `.pipe(Effect.catch(failStorage));
      return { previous, written: replaced.length > 0 };
    }).pipe(Effect.onError(() => secrets.remove(secretName).pipe(Effect.ignore)));
    if (!written) {
      // Another link to this machine won the race: keep its row and token, and end this one's.
      yield* secrets.remove(secretName).pipe(Effect.ignore);
      yield* revokeUnused(primary, issued.access_token);
      const winner = yield* readRow(peer.environmentId);
      if (Option.isNone(winner)) {
        return yield* new PeerLinkError({
          reason: "storage",
          message: `The link to ${peer.label} changed while linking. Try again.`,
        });
      }
      return { link: yield* toLink(winner.value), alreadyLinked: true };
    }
    // Linking again replaces the old token. A racing link may leave its own
    // behind; it is unused either way.
    if (Option.isSome(previous) && previous.value.secret_name !== secretName) {
      yield* secrets.remove(previous.value.secret_name).pipe(Effect.ignore);
    }
    // Linking is slow anyway, so the link comes back with what its peer says of its machine.
    const kept = Option.isSome(previous) ? yield* metadataOf(previous.value) : {};
    yield* metadataDue(peer.environmentId);
    const described = yield* refreshMetadata(
      { ...linked, ...kept },
      primary,
      peer,
      secretName,
      Effect.succeedSome(issued.access_token),
    );
    return { link: described, alreadyLinked: false };
  });

  const link: PeerLinks["Service"]["link"] = (input) =>
    linkWith(input).pipe(Effect.map((result) => result.link));
  const linkUnlessLinked: PeerLinks["Service"]["linkUnlessLinked"] = (input) =>
    linkWith({ ...input, ifUnlinked: true });

  /** A peer's label follows its machine name, so the link takes the one its own address answers with. */
  const withLabel = (link: PeerLink, label: string) =>
    label === link.label
      ? Effect.succeed(link)
      : sql`
          UPDATE peer_environment_links SET label = ${label}
          WHERE environment_id = ${link.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }), Effect.as({ ...link, label }));

  /**
   * Answers with what is stored. A reachable peer's metadata refreshes after the listing, or
   * before it answers when `fresh`.
   */
  const statusOf = Effect.fn("PeerLinks.statusOf")(function* (
    link: PeerLink,
    secretName: string,
    now: DateTime.Utc,
    fresh: boolean,
  ): Effect.fn.Return<PeerLinkSummary> {
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, now)) return { ...link, status: "expired" };
    // A race over no addresses never settles.
    if (link.urls.length === 0) return { ...link, status: "unreachable" };
    const answered = yield* Effect.raceAll(
      link.urls.map((url) =>
        answersAs(url, link.environmentId).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map((peer) => ({ url, peer })),
        ),
      ),
    ).pipe(Effect.timeoutOption(LIST_PROBE_TIMEOUT), Effect.orElseSucceed(Option.none));
    if (Option.isNone(answered)) return { ...link, status: "unreachable" };
    const { url, peer } = answered.value;
    if (!fresh) {
      yield* refreshMetadataLater(link, url, peer, secretName, tokenOf(secretName));
      return { ...(yield* withLabel(link, peer.label)), status: "reachable" };
    }
    // Counts as this minute's ask, so an interactive listing right after does not ask again.
    yield* metadataDue(link.environmentId);
    const refreshed = yield* refreshMetadata(link, url, peer, secretName, tokenOf(secretName));
    return { ...(yield* withLabel(refreshed, peer.label)), status: "reachable" };
  });

  const listWith = Effect.fn("PeerLinks.list")(function* (fresh: boolean) {
    const rows = yield* readRows;
    const links = yield* Effect.forEach(rows, toLink);
    const now = yield* DateTime.now;
    if (disabled !== undefined) {
      return links.map((link): PeerLinkSummary => ({
        ...link,
        status: DateTime.isLessThanOrEqualTo(link.expiresAt, now) ? "expired" : "unreachable",
        lastError: disabled,
      }));
    }
    return yield* Effect.forEach(
      links,
      (link, index) => statusOf(link, rows[index]!.secret_name, now, fresh),
      { concurrency: "unbounded" },
    );
  });
  const list: PeerLinks["Service"]["list"] = listWith(false);
  const listFresh: PeerLinks["Service"]["listFresh"] = listWith(true);

  const names: PeerLinks["Service"]["names"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    return links.flatMap((link) =>
      DateTime.isGreaterThan(link.expiresAt, now)
        ? [{ environmentId: link.environmentId, label: link.label }]
        : [],
    );
  });

  const get: PeerLinks["Service"]["get"] = (environmentId) =>
    readRow(environmentId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (row) => Effect.asSome(toLink(row)),
        }),
      ),
    );

  /** Best effort: a peer that is gone or too old to revoke lets its session expire instead. */
  const revokeAtPeer = Effect.fn("PeerLinks.revokeAtPeer")(
    function* (environmentId: EnvironmentId, urlsJson: string, token: string) {
      const urls = yield* decodeUrls(urlsJson);
      // A race over no addresses never settles.
      if (urls.length === 0) return false;
      yield* Effect.raceAll(
        urls.map((url) =>
          // An address can change hands after linking; only the linked peer may see the token.
          answersAs(url, environmentId).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.andThen(clientFor(url)),
            Effect.flatMap((client) =>
              client.mcpOAuth
                .revoke({ payload: { token: Redacted.make(token) } })
                .pipe(Effect.timeout(probeTimeout(url))),
            ),
          ),
        ),
      );
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logDebug("The unlinked peer did not revoke the link's session", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const unlink: PeerLinks["Service"]["unlink"] = Effect.fn("PeerLinks.unlink")(
    function* (environmentId) {
      const deleted = yield* sql<{ secret_name: string; urls_json: string }>`
        DELETE FROM peer_environment_links WHERE environment_id = ${environmentId}
        RETURNING secret_name, urls_json
      `.pipe(Effect.catch(failStorage));
      let endedThere = false;
      for (const row of deleted) {
        // Unreadable only skips the revocation; the secret is still removed below.
        const token = yield* secrets
          .get(row.secret_name)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not read the unlinked peer's token", { cause }).pipe(
                Effect.as(Option.none()),
              ),
            ),
          );
        yield* secrets.remove(row.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(token)) {
          endedThere = yield* revokeAtPeer(
            environmentId,
            row.urls_json,
            new TextDecoder().decode(token.value),
          );
        }
      }
      return { removed: deleted.length > 0, endedThere };
    },
  );

  const resolve: PeerLinks["Service"]["resolve"] = Effect.fn("PeerLinks.resolve")(
    function* (environmentId) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const notLinked = new PeerLinkError({
        reason: "unknown_link",
        message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
      });
      let row = yield* readRow(environmentId);
      if (Option.isNone(row)) return yield* notLinked;
      let link = yield* toLink(row.value);
      let stored: Option.Option<Uint8Array> = Option.none();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
          return yield* new PeerLinkError({
            reason: "expired",
            message: `The link to ${link.label} expired. Link it again with a new pairing code from ${link.label}.`,
          });
        }
        stored = yield* secrets.get(row.value.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(stored)) break;
        const latest = yield* readRow(environmentId);
        // An unlink between the two reads removes the row before its secret.
        if (Option.isNone(latest)) return yield* notLinked;
        // A concurrent link renewal rotates the secret_name and removes the previous secret.
        if (latest.value.secret_name !== row.value.secret_name) {
          row = latest;
          link = yield* toLink(row.value);
          continue;
        }
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      if (Option.isNone(stored)) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      // The token goes only to an address that still answers as this peer,
      // so one that now answers as another machine never receives it. The
      // addresses race, so a silent one never delays one that answers.
      const answered =
        link.urls.length === 0
          ? Option.none()
          : yield* Effect.raceAll(
              link.urls.map((url) =>
                answersAs(url, environmentId).pipe(
                  Effect.flatMap(Effect.fromOption),
                  Effect.map((peer) => ({ url, peer })),
                ),
              ),
            ).pipe(Effect.option);
      if (Option.isNone(answered)) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `${link.label} did not answer at ${link.urls.join(", ")}.`,
        });
      }
      const { url, peer } = answered.value;
      // A link made before the peer had to fence linked work, or a peer moved
      // back to such a version, would carry work past those limits.
      if (!linkLimitsHold(peer)) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${link.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
        });
      }
      const token = new TextDecoder().decode(stored.value);
      yield* refreshMetadataLater(
        link,
        url,
        peer,
        row.value.secret_name,
        Effect.succeedSome(token),
      );
      return {
        link: yield* withLabel(link, peer.label),
        url,
        token,
        capabilities: peer.capabilities,
      };
    },
  );

  return PeerLinks.of({
    disabled,
    link,
    linkUnlessLinked,
    list,
    listFresh,
    names,
    get,
    unlink,
    resolve,
    recordOutcome,
    recordExpiry,
  });
});

export const layer = Layer.effect(PeerLinks, make);
