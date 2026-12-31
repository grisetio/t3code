import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type LinkAttemptOutcome,
  linkBackOffer,
  type LinkBackOffer,
  linkWithMintedCode,
} from "@t3tools/client-runtime/link-batch";
import {
  type LinkableMachine,
  linkableMachines,
  linkedEnvironmentName,
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { createPeerLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as Result from "effect/Result";
import { useContext, useEffect, useEffectEvent, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironments } from "./environments";
import {
  connectedEnvironmentIdsAtom,
  environmentIdentitiesAtom,
  environmentPresentations,
} from "./presentation";
import { relayEnvironmentDiscovery } from "./relay";
import { mintPairingCodeOn } from "./peerPairingCode";
import { useEnvironmentQuery } from "./query";
import { useEnvironmentsWithScope, useMintableLinkAccess } from "./session";
import { useAtomCommand } from "./use-atom-command";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

const offersLinkedEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(
      get(environmentPresentations.presentationAtom(environmentId))?.serverConfig,
    ),
  ).pipe(Atom.withLabel(`mobile-peer-links:offered:${environmentId}`)),
);

const OFFERS_NO_LINKS_ATOM = Atom.make(false).pipe(
  Atom.withLabel("mobile-peer-links:offered:none"),
);
type EnvironmentIdentities = ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly label: string;
}>;
const EMPTY_IDENTITIES_ATOM = Atom.make<EnvironmentIdentities>([]).pipe(
  Atom.withLabel("mobile-peer-links:identities:empty"),
);
const EMPTY_CONNECTED_IDS_ATOM = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(
  Atom.withLabel("mobile-peer-links:connected:empty"),
);
const EMPTY_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine this app is not connected to and the names lack makes them reread.
 * Given `wanted`, only those machines carry this app's own names; the rest keep the link's.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted: ReadonlyArray<EnvironmentId> = [],
): ReadonlyMap<EnvironmentId, string> {
  const offered = useAtomValue(
    environmentId === null ? OFFERS_NO_LINKS_ATOM : offersLinkedEnvironmentsAtom(environmentId),
  );
  const queried = offered ? environmentId : null;
  const links = useEnvironmentQuery(
    queried === null ? null : peerLinkEnvironment.names({ environmentId: queried, input: {} }),
  );
  const wantedOthers =
    queried === null ? [] : [...new Set(wanted)].filter((id) => id !== queried).sort();
  // Select only the disconnected subset of `wanted` as a primitive so unrelated host churn does not re-render callers.
  const missingKey = useAtomValue(
    wantedOthers.length > 0 ? connectedEnvironmentIdsAtom : EMPTY_CONNECTED_IDS_ATOM,
    (connectedIds) =>
      wantedOthers.length === 0
        ? ""
        : wantedOthers.filter((id) => !connectedIds.includes(id)).join("\0"),
  );
  const refreshKey = queried === null || missingKey === "" ? "" : `${queried}\0${missingKey}`;
  const registry = useContext(RegistryContext);
  const refreshLacking = useEffectEvent(() => {
    if (queried === null || wantedOthers.length === 0) return;
    const connectedIds = registry.get(connectedEnvironmentIdsAtom);
    const missing = wantedOthers.filter((id) => !connectedIds.includes(id));
    if (missing.length > 0) peerLinkEnvironment.refreshNamesLacking(registry, queried, missing);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this app are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (refreshKey !== "") refreshLacking();
  }, [refreshKey]);
  const linkRows = offered ? links.data?.links : undefined;
  // Select only the named machines' local names, as a primitive, so other catalog changes do not re-render callers.
  const localNames = useAtomValue(
    linkRows && linkRows.length > 0 ? environmentIdentitiesAtom : EMPTY_IDENTITIES_ATOM,
    (identities) =>
      JSON.stringify(
        identities.filter(
          (identity) =>
            (wanted.length === 0 || wanted.includes(identity.environmentId)) &&
            linkRows?.some((link) => link.environmentId === identity.environmentId),
        ),
      ),
  );
  return useMemo(
    () =>
      linkRows && linkRows.length > 0
        ? linkedEnvironmentNames({
            links: linkRows,
            environments: JSON.parse(localNames) as EnvironmentIdentities,
          })
        : EMPTY_LINKED_ENVIRONMENTS,
    [linkRows, localNames],
  );
}

/**
 * Reads, when called, the name `environmentId` links `target` by, or `undefined`. Keeps the
 * names loaded without re-rendering on any machine's local name, for press handlers.
 */
export function useLinkedEnvironmentNameReader(environmentId: EnvironmentId | null) {
  const offered = useAtomValue(
    environmentId === null ? OFFERS_NO_LINKS_ATOM : offersLinkedEnvironmentsAtom(environmentId),
  );
  const links = useEnvironmentQuery(
    offered && environmentId !== null
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const registry = useContext(RegistryContext);
  const linkRows = offered ? links.data?.links : undefined;
  return (target: EnvironmentId): string | undefined =>
    linkRows === undefined
      ? undefined
      : linkedEnvironmentName({
          links: linkRows,
          environmentId: target,
          localLabel:
            registry
              .get(environmentIdentitiesAtom)
              .find((identity) => identity.environmentId === target)?.label ?? null,
        });
}

/**
 * The user's other machines, for picking one to link `environmentId` to,
 * including those only on their T3 Connect account. Reads that environment's
 * links only while `enabled`, since listing them asks every linked machine
 * whether it answers.
 */
export function useLinkableMachines(environmentId: EnvironmentId, enabled: boolean) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  // Connect hosts are listed only once something asked for them, so ask on open.
  const discoverIfUnasked = useEffectEvent(() => {
    if (discovery.environments.size === 0 && !discovery.refreshing) void refreshDiscovery();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discovery follows the picker's visibility, which a card's mount or a dialog's open sets
  useEffect(() => {
    if (enabled) discoverIfUnasked();
  }, [enabled]);
  const links = useEnvironmentQuery(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  return linkableMachines({
    environments,
    threadEnvironmentId: environmentId,
    links: links.data?.links ?? [],
    connect: discovery.environments,
  });
}

/** The access levels a link back may be given: what agents on the linked machine may do here. */
export const LINK_BACK_ACCESSES: ReadonlyArray<AuthMcpClientAccess> = [
  "approval-required",
  "auto",
  "full-access",
];

/** Each environment's link list, in the order of the ids, `\n`-joined. */
const peerLinkListsAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    key === ""
      ? []
      : (key.split("\n") as EnvironmentId[]).map((environmentId) =>
          get(peerLinkEnvironment.list({ environmentId, input: {} })),
        ),
  ).pipe(Atom.withLabel(`mobile-peer-links:lists:${key}`)),
);

const NOT_OFFERED: LinkBackOffer = { kind: "hidden" };

/**
 * Whether linking `sourceId` to each of `targetIds` can also link that machine back, the source
 * as the link back names it, and the access levels this app may give a link back to it. Only
 * machines that could link back are asked for their links, and only while `enabled`: listing
 * asks every machine they link to whether it answers.
 */
export function useLinkBackOffers(
  sourceId: EnvironmentId,
  targetIds: ReadonlyArray<EnvironmentId>,
  enabled: boolean,
) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const mintable = useMintableLinkAccess(sourceId);
  const source = linkableMachines({
    environments,
    threadEnvironmentId: null,
    links: [],
    connect: discovery.environments,
  }).find((machine) => machine.environmentId === sourceId);
  const wanted = new Set(targetIds);
  const targets = environments.filter((environment) => wanted.has(environment.environmentId));
  const listed = targets
    .filter(
      (target) =>
        enabled &&
        target.connection.phase === "connected" &&
        offersLinkedEnvironments(target.serverConfig) &&
        writable.has(target.environmentId),
    )
    .map((target) => target.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(listed.join("\n")));
  const offers = new Map<EnvironmentId, LinkBackOffer>();
  for (const target of targets) {
    if (source === undefined) break;
    const list = lists[listed.indexOf(target.environmentId)];
    offers.set(
      target.environmentId,
      linkBackOffer({
        source: {
          environmentId: sourceId,
          connected: source.connected,
          // The level is picked after the offer; choices this session cannot mint are disabled.
          writable: LINK_BACK_ACCESSES.some((access) => mintable.has(access)),
          urls: source.urls,
        },
        target: {
          connected: target.connection.phase === "connected",
          offersLinks: offersLinkedEnvironments(target.serverConfig),
          writable: writable.has(target.environmentId),
          links: list?._tag === "Success" ? list.value.links : null,
        },
      }),
    );
  }
  return {
    source: source ?? null,
    mintable,
    offerFor: (targetId: EnvironmentId | null): LinkBackOffer =>
      (targetId === null ? undefined : offers.get(targetId)) ?? NOT_OFFERED,
  };
}

/**
 * Links `targetId` back to `source`: a code minted on the source with this app's session there,
 * spent by a link this app creates on the target. An active link back is kept as it is.
 */
export function linkBackFromTarget(input: {
  readonly source: Pick<LinkableMachine, "environmentId" | "label" | "urls">;
  readonly targetId: EnvironmentId;
  readonly access: AuthMcpClientAccess;
}): Promise<LinkAttemptOutcome> {
  return linkWithMintedCode({
    machine: input.source,
    access: input.access,
    mint: mintPairingCodeOn,
    ifUnlinked: true,
    link: async (create) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        peerLinkEnvironment.link,
        { environmentId: input.targetId, input: create },
        // The failure cause holds the request, and with it the code; keep it out of the console.
        { reportFailure: false, reportDefect: false },
      );
      return result._tag === "Success"
        ? Result.succeed(result.value)
        : Result.fail(squashAtomCommandFailure(result));
    },
  });
}
