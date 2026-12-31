import { type LinkAttemptOutcome, linkBatchFailureLabel } from "@t3tools/client-runtime/link-batch";
import type { LinkRequestItem } from "@t3tools/client-runtime/link-request";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkBackResult, PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { msg } from "gt-react-native";
import * as Atom from "effect/reactivity/Atom";

import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";

/** A link back asked for beside an agent's link request, made once the request's link is. */
export interface LinkBackIntent {
  readonly source: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly urls: ReadonlyArray<string>;
  };
  readonly targetId: EnvironmentId;
  readonly access: AuthMcpClientAccess;
}

/**
 * What to do with a link back once the request may have ended. Only the request's own record
 * says the link exists, and to which machine: an answer that resolves says neither.
 */
const linkBackAfterAnswer = (
  intent: Pick<LinkBackIntent, "targetId">,
  item: Pick<LinkRequestItem, "linkStatus" | "linkedEnvironmentId">,
): "wait" | "run" | "drop" | "other_machine" =>
  item.linkStatus === "pending"
    ? "wait"
    : item.linkStatus !== "linked"
      ? "drop"
      : item.linkedEnvironmentId === intent.targetId
        ? "run"
        : "other_machine";

export type LinkBackProgress =
  | { readonly kind: "waiting" }
  | { readonly kind: "linking" }
  | { readonly kind: "other_machine" }
  | LinkAttemptOutcome;

const intents = new Map<string, LinkBackIntent>();

/** How the link back asked for beside one link request is going. Null when none was asked for. */
export const linkBackProgressAtom = Atom.family((key: string) =>
  Atom.make<LinkBackProgress | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-link-request:link-back:${key}`),
  ),
);

export const linkRequestKey = (
  environmentId: EnvironmentId,
  item: Pick<LinkRequestItem, "threadId" | "id">,
) => JSON.stringify([environmentId, item.threadId, item.id]);

/** Set before the answer is sent: the request's record can arrive before the answer returns. */
export function expectLinkBack(key: string, intent: LinkBackIntent) {
  intents.set(key, intent);
  appAtomRegistry.set(linkBackProgressAtom(key), { kind: "waiting" });
}

export function forgetLinkBack(key: string) {
  if (!intents.delete(key)) return;
  appAtomRegistry.set(linkBackProgressAtom(key), null);
}

/**
 * Makes the link back asked for beside `key`, with `linkBack` (`linkBackFromTarget`), once its
 * request has linked the machine it named.
 */
export async function settleLinkBack(
  key: string,
  item: Pick<LinkRequestItem, "linkStatus" | "linkedEnvironmentId">,
  linkBack: (intent: LinkBackIntent) => Promise<LinkAttemptOutcome>,
) {
  const intent = intents.get(key);
  if (intent === undefined) return;
  const next = linkBackAfterAnswer(intent, item);
  if (next === "wait") return;
  // Taken before any await, so a second render never runs it again.
  intents.delete(key);
  const progress = linkBackProgressAtom(key);
  if (next === "drop") {
    appAtomRegistry.set(progress, null);
    return;
  }
  if (next === "other_machine") {
    appAtomRegistry.set(progress, { kind: "other_machine" });
    return;
  }
  appAtomRegistry.set(progress, { kind: "linking" });
  appAtomRegistry.set(progress, await linkBack(intent));
}

/** Whether the environment holding `link` may ask the linked one to link back itself. */
export const serverLinkBackAvailable = (input: {
  readonly link: Pick<PeerLinkSummary, "access">;
  /** The linking environment serves `peerLinks.linkBack`. */
  readonly sourceSupports: boolean;
  /** What the linked environment says it supports; undefined when this app does not know. */
  readonly targetSupports: boolean | undefined;
}) => input.link.access === "full-access" && input.sourceSupports && input.targetSupports !== false;

/** A link back's outcome, as the environment that asked for it reports it. */
export function serverLinkBackOutcome(
  result: PeerLinkBackResult,
  names: { readonly source: string; readonly target: string },
  resolve: MessageResolver,
): { readonly linked: boolean; readonly text: string } {
  const { source, target } = names;
  switch (result.kind) {
    case "linked":
      return {
        linked: true,
        text:
          result.alreadyLinked === true
            ? resolve(msg`${{ target }} already links back to ${{ source }}.`)
            : resolve(msg`Linked ${{ target }} back to ${{ source }}.`),
      };
    case "failed":
      return {
        linked: false,
        text: resolve(
          msg`Could not link ${{ target }} back: ${{ reason: result.detail ?? linkBatchFailureLabel(result.failure, resolve) }}`,
        ),
      };
    case "unsupported":
      switch (result.reason) {
        case "link_access":
          return {
            linked: false,
            text: resolve(msg`Only a link with full access can ask ${{ target }} to link back.`),
          };
        case "version":
          return {
            linked: false,
            text: resolve(
              msg`${{ target }} needs a newer version of ${{ product: "T3 Code" }} to link back.`,
            ),
          };
        case "refused":
          return {
            linked: false,
            text: resolve(
              msg`${{ target }} refused: Linked environments is off there, or its policy does not allow linking.`,
            ),
          };
        case "unreachable":
          return {
            linked: false,
            text: resolve(msg`Could not link ${{ target }} back: it is not answering.`),
          };
        case "no_reachable_address":
          return {
            linked: false,
            text: resolve(
              msg`Could not link ${{ target }} back: ${{ source }} knows no address it can be reached at.`,
            ),
          };
      }
  }
}

/** One line for a link back made from this app. */
export function linkBackOutcomeText(
  outcome: LinkAttemptOutcome,
  names: { readonly source: string; readonly target: string },
  resolve: MessageResolver,
): string {
  const { source, target } = names;
  return outcome.kind === "linked"
    ? resolve(msg`Linked ${{ target }} back to ${{ source }}.`)
    : resolve(
        msg`Could not link ${{ target }} back: ${{ reason: outcome.detail ?? linkBatchFailureLabel(outcome.failure, resolve) }}`,
      );
}
