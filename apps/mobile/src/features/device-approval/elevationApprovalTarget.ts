import type { PendingElevationRequest } from "@t3tools/client-runtime/state/elevation";
import type { ElevationEndedRequest, ElevationRequestId } from "@t3tools/contracts/elevation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";

export interface ElevationApprovalTarget {
  readonly environmentId: EnvironmentId;
  readonly requestId: ElevationRequestId;
}

/** A request to open: the banner, a push and the lock screen open it here. */
export const elevationApprovalTargetAtom = Atom.make<ElevationApprovalTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:elevation-approval-target"),
);

export function openElevationApproval(target: ElevationApprovalTarget): void {
  appAtomRegistry.set(elevationApprovalTargetAtom, target);
}

export function closeElevationApproval(): void {
  appAtomRegistry.set(elevationApprovalTargetAtom, null);
}

/**
 * A request no thread claims, opened from the banner: the threads list it lives in plays a
 * highlight on it once, then clears this.
 */
export const elevationListHighlightAtom = Atom.make<ElevationApprovalTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:elevation-list-highlight"),
);

/**
 * How many threads lists are on screen. Those lists show requests no thread claims, so the
 * banner leaves those requests to them.
 */
export const elevationListsOnScreenAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:elevation-lists-on-screen"),
);

/**
 * Relay pushes only carry the thread link. A tap remembers the thread so its
 * request opens once it arrives over the socket.
 */
export interface ElevationNotificationIntent {
  readonly environmentId: string;
  readonly threadId: string;
  readonly tappedAt: number;
}

const NOTIFICATION_INTENT_TTL_MS = 2 * 60_000;

export const elevationNotificationIntentAtom = Atom.make<ElevationNotificationIntent | null>(
  null,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:elevation-notification-intent"));

export function parseElevationNotificationTap(
  deepLink: string,
  tappedAt: number,
): ElevationNotificationIntent | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)$/.exec(deepLink);
  if (!match?.[1] || !match[2]) return null;
  return {
    environmentId: decodeURIComponent(match[1]),
    threadId: decodeURIComponent(match[2]),
    tappedAt,
  };
}

export function rememberElevationNotificationTap(deepLink: string, tappedAt: number): void {
  const intent = parseElevationNotificationTap(deepLink, tappedAt);
  if (intent !== null) appAtomRegistry.set(elevationNotificationIntentAtom, intent);
}

/** A sudo push opened over the lock screen; the app shows only that request until it ends. */
export interface ElevationLockScreenSession {
  readonly intent: ElevationNotificationIntent;
  /** Android's lock screen hides notification content, so the card hides the request too. */
  readonly hideContent: boolean;
}

export const elevationLockScreenAtom = Atom.make<ElevationLockScreenSession | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:elevation-lock-screen"),
);

/**
 * The request a tapped push was about: pending in that thread and created
 * before the tap, so a later request never opens on its own.
 */
export function pendingRequestForNotificationIntent(
  intent: ElevationNotificationIntent,
  pending: readonly PendingElevationRequest[],
  now: number,
): PendingElevationRequest | "expired" | null {
  if (now - intent.tappedAt > NOTIFICATION_INTENT_TTL_MS) return "expired";
  return (
    pending.findLast(
      (entry) =>
        entry.environmentId === intent.environmentId &&
        entry.request.threadId === intent.threadId &&
        entry.request.createdAt.epochMilliseconds <= intent.tappedAt,
    ) ?? null
  );
}

export type LockScreenRequestState =
  | { readonly kind: "waiting" }
  | { readonly kind: "pending"; readonly entry: PendingElevationRequest }
  | {
      readonly kind: "ended";
      readonly entry: PendingElevationRequest;
      readonly ended: ElevationEndedRequest;
    }
  | { readonly kind: "gone" };

/**
 * What the lock screen shows for the request it opened on. Only a list from the current session
 * can say a request left: back from a long lock the app replaces its session, and the list is
 * empty until the new one sends it.
 */
export function lockScreenRequestState(input: {
  /** The request the card showed last. */
  readonly shown: PendingElevationRequest | null;
  readonly current: PendingElevationRequest | null;
  /** The environment's list came from its current session. */
  readonly live: boolean;
  readonly ended: readonly ElevationEndedRequest[];
}): LockScreenRequestState {
  const { shown, current } = input;
  if (current !== null) return { kind: "pending", entry: current };
  // The push names only the thread, so a request that ended before the card saw it can't be
  // matched to an ended entry; a fresh list without it is enough to stop waiting.
  if (shown === null) return input.live ? { kind: "gone" } : { kind: "waiting" };
  if (!input.live) return { kind: "pending", entry: shown };
  const ended = input.ended.find((entry) => entry.requestId === shown.request.requestId);
  return ended === undefined ? { kind: "gone" } : { kind: "ended", entry: shown, ended };
}

/**
 * Requests this phone denied in this session. Servers that predate recording the denying device
 * leave it off the item, so the resolved row learns "on this phone" from here.
 */
const deniedHere = new Set<ElevationRequestId>();

export function rememberDeniedHere(requestId: ElevationRequestId): void {
  deniedHere.add(requestId);
}

export function wasDeniedHere(requestId: ElevationRequestId): boolean {
  return deniedHere.has(requestId);
}

/**
 * A request this phone raised itself and answers in its own flow, such as the sudo behind
 * "Remove this phone". The banner and push skip it so it never shows twice.
 */
export interface ClaimedElevationRequest {
  readonly environmentId: EnvironmentId;
  readonly matches: (entry: PendingElevationRequest) => boolean;
}

export const claimedElevationRequestAtom = Atom.make<ClaimedElevationRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:elevation-claimed-request"),
);

export function isClaimedElevationRequest(
  claim: ClaimedElevationRequest | null,
  entry: PendingElevationRequest,
): boolean {
  return claim !== null && claim.environmentId === entry.environmentId && claim.matches(entry);
}
