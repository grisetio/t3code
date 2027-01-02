import * as Schema from "effect/Schema";

import { AuthEnvironmentScope, AuthMcpClientAccess } from "./auth.ts";
import {
  EnvironmentId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  NonNegativeInt,
  ProjectId,
} from "./baseSchemas.ts";
import {
  EnvironmentTags,
  ExecutionEnvironmentPlatform,
  HostCapabilities,
  HostCapabilityName,
} from "./environment.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { HostResourcesSnapshot } from "./resourceTelemetry.ts";
import { LoadBalancingWeights } from "./settings.ts";

/**
 * A link from this environment to another one (the peer). This environment
 * signed in to the peer's `/mcp` as an outside agent, with a pairing code from
 * the peer, so its agents can work there. The peer enforces the access chosen
 * at linking, and revokes the link from its own Connections.
 */
export const PeerLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Addresses the peer was linked at, tried in order. */
  urls: Schema.Array(TrimmedNonEmptyString),
  access: AuthMcpClientAccess,
  linkedAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
  lastReachedAt: Schema.NullOr(Schema.DateTimeUtc),
  lastError: Schema.NullOr(Schema.String),
  /** What the peer last said of its machine; absent until read, or from older peers. */
  platform: Schema.optionalKey(ExecutionEnvironmentPlatform),
  hostCapabilities: Schema.optionalKey(HostCapabilities),
  tags: Schema.optionalKey(EnvironmentTags),
});
export type PeerLink = typeof PeerLink.Type;

/** What a peer says of itself to a link's session (`GET /api/peer-link/metadata`). */
export const PeerLinkMetadata = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  platform: ExecutionEnvironmentPlatform,
  hostCapabilities: Schema.optionalKey(HostCapabilities),
  tags: Schema.optionalKey(EnvironmentTags),
});
export type PeerLinkMetadata = typeof PeerLinkMetadata.Type;

/** Whether an environment starts agent runs now, or holds them while its host drains. */
export const PeerLinkAdmissionState = Schema.Struct({
  acceptingTurns: Schema.Boolean,
  draining: Schema.Boolean,
  generation: NonNegativeInt,
});
export type PeerLinkAdmissionState = typeof PeerLinkAdmissionState.Type;

/** Why an environment is or is not starting runs, for a person deciding whether to reopen it. */
export const ArbiterStatus = Schema.Struct({
  ...PeerLinkAdmissionState.fields,
  /** The fence kept here. It stays open while only the arbiter's own status reports a drain. */
  state: Schema.Literals(["open", "closed"]),
  /** Who last moved the fence. */
  source: Schema.String,
  activeTurns: NonNegativeInt,
});
export type ArbiterStatus = typeof ArbiterStatus.Type;

export const ArbiterReopenInput = Schema.Struct({
  /** That the person accepts the host arbiter may still be using this machine's memory. */
  confirmRelinquishArbiter: Schema.Boolean,
});
export type ArbiterReopenInput = typeof ArbiterReopenInput.Type;

export class ArbiterError extends Schema.TaggedError<ArbiterError>()("ArbiterError", {
  reason: Schema.Literals(["unconfirmed", "storage"]),
  message: Schema.String,
}) {}

/** What decides whether a provider instance can take a new run. Strings where peers may be newer. */
export const PeerLinkRoutingProvider = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  /** The peer's `ServerProviderState`. */
  status: Schema.String,
  /** The peer's `ServerProviderAuthStatus`. */
  authStatus: Schema.String,
  /** The peer's `ServerProviderAvailability`; absent means available. */
  availability: Schema.optionalKey(Schema.String),
});
export type PeerLinkRoutingProvider = typeof PeerLinkRoutingProvider.Type;

export const PeerLinkRoutingProject = Schema.Struct({
  projectId: ProjectId,
  /** `repositoryGroupingKeyOf` its repository, which is the same on every machine. */
  repositoryKey: Schema.NullOr(TrimmedNonEmptyString),
  /** Its `/`-separated folder below the repository root, "" at the root. Absent when unknown. */
  repositorySubdirectory: Schema.optionalKey(Schema.String),
  /** Provider instances this project's own settings turn on or off, over the instance's. */
  providerEnabledOverrides: Schema.optionalKey(Schema.Record(ProviderInstanceId, Schema.Boolean)),
});
export type PeerLinkRoutingProject = typeof PeerLinkRoutingProject.Type;

/**
 * What a peer can take on now (`GET /api/peer-link/routing-state`), read live for each routing
 * choice. `PeerLinkMetadata` is what it is; this is how it is doing.
 */
export const PeerLinkRoutingState = Schema.Struct({
  environmentId: EnvironmentId,
  /** The peer's clock as it answered. Clocks differ, so a sample's age is measured against this. */
  observedAt: NonNegativeInt,
  platform: ExecutionEnvironmentPlatform,
  hostCapabilities: Schema.optionalKey(HostCapabilities),
  tags: Schema.optionalKey(EnvironmentTags),
  admission: PeerLinkAdmissionState,
  /** Null when the peer has no sample yet. */
  resources: Schema.NullOr(HostResourcesSnapshot),
  providers: Schema.Array(PeerLinkRoutingProvider),
  /** Those that can take a thread now, so not one whose repository is still being cloned. */
  projects: Schema.Array(PeerLinkRoutingProject),
});
export type PeerLinkRoutingState = typeof PeerLinkRoutingState.Type;

/** What a run needs of the environment it goes to. Anything absent is not required. */
export const EnvironmentRouteRequirements = Schema.Struct({
  requiredArch: Schema.optional(Schema.Literals(["arm64", "aarch64", "x64", "amd64", "x86_64"])),
  requiredOs: Schema.optional(Schema.Literals(["darwin", "linux", "windows"])),
  requireGpu: Schema.optional(Schema.Boolean),
  requiredCapabilities: Schema.optional(Schema.Array(HostCapabilityName)),
  requiredTags: Schema.optional(EnvironmentTags),
  providerDriver: Schema.optional(ProviderDriverKind),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  excludeEnvironmentIds: Schema.optional(Schema.Array(EnvironmentId)),
  /** Where the threads the run refers to live: it must go there, as nowhere else can read them. */
  referencedEnvironmentIds: Schema.optional(Schema.Array(EnvironmentId)),
  /** Whether an environment without the repository may clone it for the run. On by default. */
  allowCloneOnDemand: Schema.optional(Schema.Boolean),
});
export type EnvironmentRouteRequirements = typeof EnvironmentRouteRequirements.Type;

export const EnvironmentRouteInput = Schema.Struct({
  ...EnvironmentRouteRequirements.fields,
  /** A project of the environment asked. Without one, any that meets the rest can take the run. */
  projectId: Schema.optional(ProjectId),
  /** In place of the environment's own `loadBalancingWeights`. Zero takes an environment out. */
  weights: Schema.optional(LoadBalancingWeights),
});
export type EnvironmentRouteInput = typeof EnvironmentRouteInput.Type;

export class EnvironmentRouteError extends Schema.TaggedError<EnvironmentRouteError>()(
  "EnvironmentRouteError",
  {
    reason: Schema.Literals(["project-not-found", "unavailable"]),
    message: Schema.String,
  },
) {}

/** Why automatic routing passed over an environment. */
export const EnvironmentRouteRejection = Schema.Literals([
  "excluded",
  "weight-zero",
  /** The run refers to a thread on another environment, which only that one can read. */
  "referenced-thread-elsewhere",
  "unreachable",
  /** It no longer accepts the link, as after it was revoked there. */
  "link-refused",
  /** It answers, but runs a version that cannot say what it can take on. */
  "routing-unsupported",
  "link-read-only",
  "draining",
  "resources-unknown",
  "cpu-busy",
  "memory-low",
  "arch-mismatch",
  "os-mismatch",
  "gpu-missing",
  "capability-missing",
  "tag-missing",
  "provider-missing",
  "provider-disabled",
  "provider-not-installed",
  "provider-unauthenticated",
  "provider-unavailable",
  /** Several projects there have the repository, none of them at the run's folder. */
  "project-ambiguous",
  /** The rest say why a repository that is not there cannot be cloned there for this run. */
  "clone-not-allowed",
  "clone-url-unsafe",
  "clone-needs-full-access",
]);
export type EnvironmentRouteRejection = typeof EnvironmentRouteRejection.Type;

const EnvironmentRouteTarget = Schema.Struct({
  environmentId: EnvironmentId,
  /** Null when the repository must be cloned there first, or the run needs no project. */
  projectId: Schema.NullOr(ProjectId),
  needsClone: Schema.Boolean,
  /** Weighted free capacity. Only comparable within one decision. */
  score: Schema.Number,
});

/** Where automatic routing sends a run, and what it made of every environment it looked at. */
export const EnvironmentRouteDecision = Schema.Struct({
  selected: Schema.NullOr(EnvironmentRouteTarget),
  candidates: Schema.Array(
    Schema.Struct({
      ...EnvironmentRouteTarget.fields,
      /** Empty for an environment that could take the run. */
      rejections: Schema.Array(EnvironmentRouteRejection),
    }),
  ),
});
export type EnvironmentRouteDecision = typeof EnvironmentRouteDecision.Type;

/** Whether a link can be used now, as worked out when it is listed. */
export const PeerLinkStatus = Schema.Literals(["reachable", "unreachable", "expired"]);
export type PeerLinkStatus = typeof PeerLinkStatus.Type;

export const PeerLinkSummary = Schema.Struct({
  ...PeerLink.fields,
  status: PeerLinkStatus,
});
export type PeerLinkSummary = typeof PeerLinkSummary.Type;

/**
 * A link's name only, for a client that may read threads here but not manage access: enough to
 * name and open a linked environment's threads, without its addresses, access or health.
 */
export const PeerLinkName = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type PeerLinkName = typeof PeerLinkName.Type;

export const PeerLinkCreateInput = Schema.Struct({
  /** Where the peer answers: an https, Tailscale, LAN or loopback base URL. */
  url: TrimmedNonEmptyString,
  /** More addresses for the same peer, tried after `url`. */
  alternateUrls: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  /** A pairing code from the peer (`t3 pair` there, or its Connections settings). */
  pairingCode: TrimmedNonEmptyString,
  access: AuthMcpClientAccess,
  /**
   * The environment the user means. Addresses that answer as another one are
   * skipped, and only those that answer as this one are kept.
   */
  expectedEnvironmentId: Schema.optionalKey(EnvironmentId),
  /** What the user calls that environment, to name it when it cannot be reached. */
  expectedLabel: Schema.optionalKey(TrimmedNonEmptyString),
  /** Keep an existing active link to that environment as it is, rather than replacing it. */
  ifUnlinked: Schema.optionalKey(Schema.Boolean),
});
export type PeerLinkCreateInput = typeof PeerLinkCreateInput.Type;

export const PeerLinkRemoveInput = Schema.Struct({ environmentId: EnvironmentId });
export type PeerLinkRemoveInput = typeof PeerLinkRemoveInput.Type;

export const PeerLinkRemoveResult = Schema.Struct({
  removed: Schema.Boolean,
  // Whether the peer ended the link's session. Older servers never ask it to.
  endedThere: Schema.optionalKey(Schema.Boolean),
});
export type PeerLinkRemoveResult = typeof PeerLinkRemoveResult.Type;

/** Why linking or calling a peer failed, in words a user can act on. */
export class PeerLinkError extends Schema.TaggedError<PeerLinkError>()("PeerLinkError", {
  reason: Schema.Literals([
    "unreachable",
    "not_a_t3_environment",
    "incompatible",
    "self",
    "pairing_rejected",
    "expired",
    "unknown_link",
    "storage",
    "disabled",
  ]),
  message: Schema.String,
  /** The environment that answered at the addresses of the one the user picked, when one did. */
  answeredAs: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export const PeerLinkFailureKind = Schema.Literals([
  "unreachable",
  "code_refused",
  "wrong_environment",
  "other",
]);
/** What went wrong with one link, as a batch reports it per machine. */
export type PeerLinkFailureKind = typeof PeerLinkFailureKind.Type;

export const peerLinkFailureKind = (
  error: Pick<PeerLinkError, "reason" | "answeredAs">,
): PeerLinkFailureKind =>
  error.answeredAs !== undefined
    ? "wrong_environment"
    : error.reason === "unreachable" || error.reason === "not_a_t3_environment"
      ? "unreachable"
      : error.reason === "pairing_rejected"
        ? "code_refused"
        : "other";

/**
 * Where an environment serves one of its threads to an environment linked to it, signed in with
 * the link's own session as on `/mcp`. The stream carries the same items the owner's thread
 * subscription does; history pages and item detail are the owner's too.
 */
const PEER_LINK_THREAD_ROUTE_PREFIX = "/api/links/thread";
export const PEER_LINK_THREAD_STREAM_ROUTE = `${PEER_LINK_THREAD_ROUTE_PREFIX}/stream`;
export const PEER_LINK_THREAD_HISTORY_ROUTE = `${PEER_LINK_THREAD_ROUTE_PREFIX}/history`;
export const PEER_LINK_THREAD_ITEM_ROUTE = `${PEER_LINK_THREAD_ROUTE_PREFIX}/item`;

/** A thread on a linked environment, as a client of this environment names it. */
export const PeerLinkThreadInput = Schema.Struct({
  /** The linked environment the thread lives in. */
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type PeerLinkThreadInput = typeof PeerLinkThreadInput.Type;

export const PeerLinkSubscribeThreadInput = Schema.Struct({
  ...PeerLinkThreadInput.fields,
  /** Omit for legacy clients, send null for a first read or the hash of a retained snapshot. */
  ifSnapshotMatches: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  ),
  /** Opt in to compact snapshots where local turn items appear once in `visibleTurnItems`. */
  acceptCompactTurnItems: Schema.optional(Schema.Boolean),
  /** Opt in to body deduplication within the initial bounded snapshot. */
  acceptDedupedBodies: Schema.optional(Schema.Boolean),
  /** Opt in to incremental `text-delta` items instead of the full text on each streaming tick. */
  acceptTextDeltas: Schema.optional(Schema.Boolean),
  /** Opt in to preview-only settled reasoning, subagent, and checkpoint bodies. */
  acceptCompactItemBodies: Schema.optional(Schema.Boolean),
});
export type PeerLinkSubscribeThreadInput = typeof PeerLinkSubscribeThreadInput.Type;

export const PeerLinkThreadHistoryInput = Schema.Struct({
  ...PeerLinkThreadInput.fields,
  /** The `historyCursor` of the snapshot or of the page before. */
  cursor: TrimmedNonEmptyString,
});
export type PeerLinkThreadHistoryInput = typeof PeerLinkThreadHistoryInput.Type;

export const PeerLinkThreadItemInput = Schema.Struct({
  ...PeerLinkThreadInput.fields,
  itemId: TurnItemId,
  /** Unused by the server; a client keys its cache on it, as for its own threads' items. */
  revision: Schema.optional(Schema.String),
});
export type PeerLinkThreadItemInput = typeof PeerLinkThreadItemInput.Type;

/** Why a linked environment's thread could not be read, with the reason in words. */
export class PeerLinkThreadReadError extends Schema.TaggedError<PeerLinkThreadReadError>()(
  "PeerLinkThreadReadError",
  {
    reason: Schema.Literals([
      /** Linked environments is off here. */
      "disabled",
      "unknown_link",
      "expired",
      /** The linked environment no longer accepts the link, or refuses the read. */
      "rejected",
      "unreachable",
      "thread_not_found",
      /** The linked environment runs a version that does not serve its threads to a link. */
      "incompatible",
    ]),
    /** What this environment calls the linked one, when it still has the link. */
    label: Schema.NullOr(Schema.String),
    message: Schema.String,
    /** The failure underneath, when the read got as far as the link or the linked environment. */
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/** A client of this environment asks to pair with one it links to, without typing a code. */
export const PeerLinkClientPairingInput = Schema.Struct({ environmentId: EnvironmentId });
export type PeerLinkClientPairingInput = typeof PeerLinkClientPairingInput.Type;

/**
 * A client of this environment asks it for a pairing code from one it links to, to link another
 * environment there with: the linked one mints it, so the user fetches none.
 */
export const PeerLinkLinkPairingInput = Schema.Struct({
  environmentId: EnvironmentId,
  /** The access the new link will have. */
  access: AuthMcpClientAccess,
});
export type PeerLinkLinkPairingInput = typeof PeerLinkLinkPairingInput.Type;

const peerLinkClientPairingTarget = {
  environmentId: EnvironmentId,
  label: Schema.String,
  /** The addresses this environment reaches the linked one at; the client tries them itself. */
  urls: Schema.Array(TrimmedNonEmptyString),
};

/**
 * A one-time pairing credential from the linked environment, or why this link cannot get one, in
 * which case the user pairs there with a code of their own.
 */
export const PeerLinkClientPairingResult = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("credential"),
    ...peerLinkClientPairingTarget,
    credential: TrimmedNonEmptyString,
    expiresAt: Schema.DateTimeUtc,
  }),
  Schema.Struct({
    type: Schema.Literal("unsupported"),
    ...peerLinkClientPairingTarget,
    reason: Schema.Literals([
      /** The link is below full access, so it may not hand out a client's access. */
      "link_access",
      /** The linked environment runs a version from before this. */
      "version",
      /** The linked environment refused: the beta is off there, or its policy forbids pairing. */
      "refused",
      /** This environment could not reach the linked one; the client still might. */
      "unreachable",
    ]),
  }),
]);
export type PeerLinkClientPairingResult = typeof PeerLinkClientPairingResult.Type;

/**
 * A linking environment asks the linked one, over the link, to link back to it with a pairing code
 * the linking one minted (`POST /api/peer-link/reciprocal`).
 */
export const PeerLinkReciprocalRequest = Schema.Struct({
  url: TrimmedNonEmptyString,
  alternateUrls: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  pairingCode: TrimmedNonEmptyString,
  access: AuthMcpClientAccess,
  expectedEnvironmentId: EnvironmentId,
  expectedLabel: Schema.optionalKey(TrimmedNonEmptyString),
  ifUnlinked: Schema.optionalKey(Schema.Boolean),
});
export type PeerLinkReciprocalRequest = typeof PeerLinkReciprocalRequest.Type;

const peerLinkBackLinked = Schema.Struct({
  kind: Schema.Literal("linked"),
  /** An active link back was already there and was kept. */
  alreadyLinked: Schema.optionalKey(Schema.Boolean),
});
const peerLinkBackFailed = Schema.Struct({
  kind: Schema.Literal("failed"),
  failure: PeerLinkFailureKind,
  detail: Schema.NullOr(Schema.String),
});

export const PeerLinkReciprocalResult = Schema.Union([peerLinkBackLinked, peerLinkBackFailed]);
export type PeerLinkReciprocalResult = typeof PeerLinkReciprocalResult.Type;

/** A client asks this environment to have a linked one link back here. */
export const PeerLinkBackInput = Schema.Struct({
  environmentId: EnvironmentId,
  /** The access the link back gets here. */
  access: AuthMcpClientAccess,
  /** Where the linked environment should reach this one; this environment's own when absent. */
  urls: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  ifUnlinked: Schema.optionalKey(Schema.Boolean),
});
export type PeerLinkBackInput = typeof PeerLinkBackInput.Type;

export const PeerLinkBackResult = Schema.Union([
  peerLinkBackLinked,
  Schema.Struct({
    kind: Schema.Literal("unsupported"),
    reason: Schema.Literals([
      /** The link is below full access, so it may not ask for a link back. */
      "link_access",
      /** The linked environment runs a version from before this. */
      "version",
      /** The linked environment refused: the beta is off there, or its policy forbids linking. */
      "refused",
      "unreachable",
      /** This environment knows no address the linked one could reach it at. */
      "no_reachable_address",
    ]),
  }),
  peerLinkBackFailed,
]);
export type PeerLinkBackResult = typeof PeerLinkBackResult.Type;

/** What a linking environment asks of the linked one, over the link, for one of its clients. */
export const PeerLinkClientPairingRequest = Schema.Struct({
  /** The client's scopes on the linking environment. The credential never carries more. */
  scopes: Schema.Array(AuthEnvironmentScope),
  /** The client's name there, shown in Connections here. */
  clientLabel: TrimmedNonEmptyString,
  /**
   * Set when the pairing is for a link from another environment, not for the client itself: the
   * credential is then a link pairing code at this access, and `scopes` is not used.
   */
  link: Schema.optionalKey(Schema.Struct({ access: AuthMcpClientAccess })),
});
export type PeerLinkClientPairingRequest = typeof PeerLinkClientPairingRequest.Type;

export const PeerLinkClientPairingCredential = Schema.Struct({
  credential: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
});
export type PeerLinkClientPairingCredential = typeof PeerLinkClientPairingCredential.Type;

/**
 * The user's answer to an agent asking to link an environment. The pairing
 * code is used once to link and is never recorded; the thread learns only the
 * outcome and the access the user chose.
 */
export const PeerLinkRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("link"),
      /** The machine the user picked, when they picked one rather than typing an address. */
      environmentId: Schema.optionalKey(EnvironmentId),
      /** What the client calls that machine. */
      label: Schema.optionalKey(TrimmedNonEmptyString),
      /** The addresses the client knows for that machine, most preferred first. */
      urls: Schema.NonEmptyArray(TrimmedNonEmptyString),
      access: AuthMcpClientAccess,
      pairingCode: TrimmedNonEmptyString,
    }),
    /** Answers with a machine this environment is already linked to, as it is. */
    Schema.Struct({ type: Schema.Literal("use-existing"), environmentId: EnvironmentId }),
    Schema.Struct({ type: Schema.Literal("decline") }),
  ]),
});
export type PeerLinkRequestAnswerInput = typeof PeerLinkRequestAnswerInput.Type;

const PEER_LINK_REQUEST_FAILURE_MESSAGES = {
  load_failed: "Could not load the link request.",
  not_found: "This link request no longer exists.",
  already_answered: "This link request was already answered.",
  record_failed: "Could not update the link request.",
} as const;

export const PeerLinkRequestFailureReason = Schema.Literals(
  Object.keys(PEER_LINK_REQUEST_FAILURE_MESSAGES) as Array<
    keyof typeof PEER_LINK_REQUEST_FAILURE_MESSAGES
  >,
);
export type PeerLinkRequestFailureReason = typeof PeerLinkRequestFailureReason.Type;

/**
 * Answering a link request failed before anything was linked. A link the
 * other environment refused is not this error: the card records it as failed.
 */
export class PeerLinkRequestError extends Schema.TaggedError<PeerLinkRequestError>()(
  "PeerLinkRequestError",
  {
    reason: PeerLinkRequestFailureReason,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return PEER_LINK_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}

/**
 * Hands a thread in a linked environment to a captain of this one, or takes it back. The thread
 * stays and runs where it is.
 */
export const CaptainLinkedThreadInput = Schema.Struct({
  captainThreadId: ThreadId,
  /** The linked environment the thread lives in. */
  environmentId: EnvironmentId,
  threadId: ThreadId,
  move: Schema.Literals(["take", "give_back"]),
});
export type CaptainLinkedThreadInput = typeof CaptainLinkedThreadInput.Type;

export const CaptainLinkedThreadResult = Schema.Struct({
  /** False when the thread's environment did not confirm a give-back. The client then asks it. */
  settled: Schema.Boolean,
});
export type CaptainLinkedThreadResult = typeof CaptainLinkedThreadResult.Type;

/** Why a thread in a linked environment could not move to a captain. */
export class CaptainLinkedThreadError extends Schema.TaggedError<CaptainLinkedThreadError>()(
  "CaptainLinkedThreadError",
  {
    reason: Schema.Literals([
      /** Linking the environment, again or with full access, fixes these three. */
      "link_missing",
      "link_expired",
      "link_access",
      /** The linked environment runs a version from before this. */
      "incompatible",
      "unreachable",
      "refused",
    ]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/**
 * Moving a thread to a linked environment failed or was refused. The message
 * says why and what to do; the move itself, when one started, records it too.
 */
export class ThreadHandoffError extends Schema.TaggedError<ThreadHandoffError>()(
  "ThreadHandoffError",
  {
    reason: Schema.Literals(["not_found", "refused", "failed", "project_required"]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
