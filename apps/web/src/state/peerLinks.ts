import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type LinkableMachine,
  linkableMachines,
  linkedEnvironmentName,
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import {
  canMintLinkAccess,
  linkBackOffer,
  linkWithMintedCode,
  type LinkBackOffer,
} from "@t3tools/client-runtime/link-batch";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  createPeerLinkEnvironmentAtoms,
  linkThroughRoutes,
} from "@t3tools/client-runtime/state/peerLinks";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
} from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type PeerLinkBackResult,
  type PeerLinkCreateInput,
  PeerLinkError,
} from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect, useEffectEvent, useState } from "react";

import { useNowMinute } from "../hooks/useNowMinute";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useEnvironmentIdentities, useEnvironmentLabel, useEnvironments } from "./environments";
import { mintPairingCodeOn } from "./peerPairingCode";
import { environmentPresentations } from "./presentation";
import { relayEnvironmentDiscovery } from "./relay";
import { useEnvironmentQuery } from "./query";
import { environmentSession, sessionHasScope, useEnvironmentsWithScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

/** Each environment's link list as the settings list loads it, in the order of the ids. */
export const peerLinkListsAtom = environmentAtomList("peer-links:lists", (environmentId) =>
  peerLinkEnvironment.list({ environmentId, input: {} }),
);

/** Whether `environmentId` offers links, so its threads may name another machine. */
export const offersLinkedEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(get(environmentPresentations.serverConfigsAtom).get(environmentId)),
  ).pipe(Atom.withLabel(`peer-links:offered:${environmentId}`)),
);

const offersNoLinksAtom = Atom.make(false).pipe(Atom.withLabel("peer-links:offered:none"));

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine the names lack makes them reread.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted?: EnvironmentId,
): ReadonlyMap<EnvironmentId, string> {
  const offered = useAtomValue(
    environmentId === null ? offersNoLinksAtom : offersLinkedEnvironmentsAtom(environmentId),
  );
  const identities = useEnvironmentIdentities();
  const links = useEnvironmentQuery(
    offered && environmentId !== null
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const registry = useContext(RegistryContext);
  const queried = offered ? environmentId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this client are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (queried === null || wanted === undefined) return;
    peerLinkEnvironment.refreshNamesLacking(registry, queried, [wanted]);
  }, [registry, queried, wanted]);
  return linkedEnvironmentNames({
    links: offered ? (links.data?.links ?? []) : [],
    environments: identities,
  });
}

/**
 * The display name for `targetEnvironmentId` when `environmentId` links to it, or `undefined`.
 * Subscribes only to `targetEnvironmentId`'s catalog label so unrelated environment changes do not re-render.
 */
export function useLinkedEnvironmentLabel(
  environmentId: EnvironmentId | null,
  targetEnvironmentId: EnvironmentId,
): string | undefined {
  const offered = useAtomValue(
    environmentId === null ? offersNoLinksAtom : offersLinkedEnvironmentsAtom(environmentId),
  );
  const active = offered && environmentId !== null;
  const links = useEnvironmentQuery(
    active ? peerLinkEnvironment.names({ environmentId, input: {} }) : null,
  );
  const localLabel = useEnvironmentLabel(active ? targetEnvironmentId : null);
  const registry = useContext(RegistryContext);
  const queried = active ? environmentId : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this client are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (queried === null) return;
    peerLinkEnvironment.refreshNamesLacking(registry, queried, [targetEnvironmentId]);
  }, [registry, queried, targetEnvironmentId]);
  if (!active) return undefined;
  return linkedEnvironmentName({
    links: links.data?.links ?? [],
    environmentId: targetEnvironmentId,
    localLabel,
  });
}

export function usePeerLinkHosts() {
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      offersLinkedEnvironments(environment.serverConfig),
  );
  const readable = useEnvironmentsWithScope(supported, AuthAccessReadScope);
  return supported.filter((environment) => readable.has(environment.environmentId));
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

/**
 * The machines `sourceId` can link to through another environment's full-access link, by
 * environment id. Reads those environments' links only while `enabled`: listing them asks every
 * linked machine whether it answers.
 */
export function useLinkThroughRoutes(sourceId: EnvironmentId, enabled: boolean) {
  const { environments } = useEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const nowMinute = useNowMinute();
  const hosts = environments
    .filter(
      (environment) =>
        enabled &&
        environment.environmentId !== sourceId &&
        environment.connection.phase === "connected" &&
        offersLinkedEnvironments(environment.serverConfig) &&
        writable.has(environment.environmentId),
    )
    .map((environment) => environment.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(environmentIdsKey(hosts)));
  return linkThroughRoutes({
    sourceEnvironmentId: sourceId,
    hosts: hosts.map((environmentId, index) => {
      const list = lists[index];
      return { environmentId, links: list?._tag === "Success" ? list.value.links : [] };
    }),
    now: DateTime.makeUnsafe(nowMinute),
  });
}

const NOT_OFFERED: LinkBackOffer = { kind: "hidden" };

/**
 * Whether linking `sourceId` to each of `targetIds` can also link that machine back, and the
 * source as the reverse link names it. Only machines that could link back are asked for their
 * links, and only while `enabled`: listing asks every machine they link to whether it answers.
 */
export function useLinkBackOffers(
  sourceId: EnvironmentId,
  targetIds: ReadonlyArray<EnvironmentId>,
  enabled: boolean,
) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const source = linkableMachines({
    environments: environments.filter((environment) => environment.environmentId === sourceId),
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
  const lists = useAtomValue(peerLinkListsAtom(environmentIdsKey(listed)));
  const listByTarget = new Map(listed.map((id, index) => [id, lists[index]]));
  const offers = new Map<EnvironmentId, LinkBackOffer>();
  const reciprocal = new Set<EnvironmentId>();
  for (const target of targets) {
    if (source === undefined) break;
    if (target.serverConfig?.environment.capabilities.peerReciprocalLink === true) {
      reciprocal.add(target.environmentId);
    }
    const list = listByTarget.get(target.environmentId);
    offers.set(
      target.environmentId,
      linkBackOffer({
        source: {
          environmentId: sourceId,
          connected: source.connected,
          writable: writable.has(sourceId),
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
    reciprocal,
    offerFor: (targetId: EnvironmentId | null): LinkBackOffer =>
      (targetId === null ? undefined : offers.get(targetId)) ?? NOT_OFFERED,
  };
}

export const LINK_BACK_ACCESS = ["approval-required", "auto", "full-access"] as const;
type LinkBackAccess = (typeof LINK_BACK_ACCESS)[number];

export function useLinkBackAccess(sourceId: EnvironmentId, forward: AuthMcpClientAccess) {
  const [picked, setPicked] = useState<LinkBackAccess | null>(null);
  // Never round a read-only forward link up to an operating grant.
  const value = picked ?? LINK_BACK_ACCESS.find((level) => level === forward) ?? null;
  const allowed = useAtomValue(
    environmentSession.sessionStateAtom(sourceId),
    (session) =>
      value !== null && canMintLinkAccess((scope) => sessionHasScope(session, scope), value),
  );
  return { value, allowed, onChange: setPicked, reset: () => setPicked(null) };
}

export function useLinkOnTarget() {
  const link = useAtomCommand(peerLinkEnvironment.link, {
    label: "link environment back",
    // The failure cause holds the request, and with it the code.
    reportFailure: false,
    reportDefect: false,
  });
  return async (environmentId: EnvironmentId, input: PeerLinkCreateInput) => {
    const result = await link({ environmentId, input });
    return result._tag === "Success"
      ? Result.succeed(result.value)
      : Result.fail(squashAtomCommandFailure(result));
  };
}

export interface LinkBackRequest {
  readonly source: Pick<LinkableMachine, "environmentId" | "label" | "urls">;
  readonly targetId: EnvironmentId;
  readonly access: LinkBackAccess;
  readonly ifUnlinked: boolean;
}

export function useDirectLinkBack() {
  const linkOnTarget = useLinkOnTarget();
  return ({ source, targetId, access, ifUnlinked }: LinkBackRequest) =>
    linkWithMintedCode({
      machine: source,
      access,
      ifUnlinked,
      mint: mintPairingCodeOn,
      link: (input) => linkOnTarget(targetId, input),
    });
}

export const isPeerLinkError = Schema.is(PeerLinkError);

export function useCoordinatedLinkBack() {
  const request = useAtomCommand(peerLinkEnvironment.linkBack, {
    reportFailure: false,
    reportDefect: false,
  });
  return async ({
    source,
    targetId,
    access,
    ifUnlinked,
  }: LinkBackRequest): Promise<PeerLinkBackResult | null> => {
    const result = await request({
      environmentId: source.environmentId,
      input: {
        environmentId: targetId,
        access,
        ifUnlinked,
        ...(source.urls.length > 0 ? { urls: source.urls } : {}),
      },
    });
    if (result._tag === "Success") return result.value;
    if (isAtomCommandInterrupted(result)) return null;
    const failure = squashAtomCommandFailure(result);
    return {
      kind: "failed",
      failure: "other",
      detail: isPeerLinkError(failure) ? failure.message : null,
    };
  };
}

export function useOptionalLinkBack(
  sourceId: EnvironmentId,
  targetId: EnvironmentId | null,
  access: AuthMcpClientAccess,
  enabled: boolean,
) {
  const offers = useLinkBackOffers(sourceId, targetId === null ? [] : [targetId], enabled);
  const offer = offers.offerFor(targetId);
  const picker = useLinkBackAccess(sourceId, access);
  const [checkedFor, setCheckedFor] = useState<EnvironmentId | null>(null);
  const checked = offer.kind === "offered" && targetId !== null && checkedFor === targetId;
  const request: LinkBackRequest | null =
    checked && offers.source !== null && picker.allowed && picker.value !== null
      ? {
          source: offers.source,
          targetId,
          access: picker.value,
          ifUnlinked: offers.reciprocal.has(targetId),
        }
      : null;
  return {
    source: offers.source,
    offer,
    picker,
    checked,
    onCheckedChange: (next: boolean) => setCheckedFor(next ? targetId : null),
    request,
    ready: !checked || request !== null,
    reset: () => {
      setCheckedFor(null);
      picker.reset();
    },
  };
}
