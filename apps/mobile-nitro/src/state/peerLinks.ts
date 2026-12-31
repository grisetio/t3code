import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  handoffAction,
  type HandoffProjectSelection,
} from "@t3tools/client-runtime/handoff-request";
import {
  type LinkAttemptOutcome,
  linkBackOffer,
  type LinkBackOffer,
  linkWithMintedCode,
} from "@t3tools/client-runtime/link-batch";
import {
  linkableMachines,
  type LinkableMachine,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import {
  connectLinkedEnvironment,
  type LinkedThreadTarget,
} from "@t3tools/client-runtime/linked-thread";
import {
  createPeerLinkEnvironmentAtoms,
  createThreadHandoffEnvironmentAtoms,
} from "@t3tools/client-runtime/state/peerLinks";
import { createPeerPairingCodeCommand } from "@t3tools/client-runtime/state/peerPairingCode";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Result from "effect/Result";
import { useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { buildPairingUrl } from "../features/settings/pairing.ts";
import { useMessages } from "../i18n/messages.ts";
import { relayEnvironmentDiscovery } from "./cloud.ts";
import {
  connectExpectedPairingUrl,
  environmentPresentations,
  reachesEnvironment,
} from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { useMintableLinkAccess, useWritableEnvironments } from "./server.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);
export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

export function useHandoffAction(selection: HandoffProjectSelection, canChooseFolder: boolean) {
  const m = useMessages();
  const { threadRef, previewTargetId } = selection;
  const previewAtom = threadHandoffEnvironment.previewProvisionAtom(threadRef, previewTargetId);
  const preview = useAtomValue(previewAtom);
  const retryPreview = useAtomRefresh(previewAtom);
  const action = handoffAction(selection, canChooseFolder, preview, m);
  const permitted = useAtomValue(
    threadHandoffEnvironment.start.permissionAtom(
      threadRef.environmentId,
      action.kind === "move" ? action.input : undefined,
    ),
  );
  return { action, permitted, retryPreview };
}

const mintPairingCode = createPeerPairingCodeCommand(connectionAtomRuntime);

const NO_LINKS = Atom.make(AsyncResult.initial<{ readonly links: ReadonlyArray<never> }>());
const NO_PERMISSION = Atom.make(false);

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(
    environmentId === null
      ? NO_PERMISSION
      : threadHandoffEnvironment.start.permissionAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}

/** apps/mobile's useLinkableMachines: the user's other machines, Connect-only ones included. */
export function useLinkableMachines(
  environmentId: EnvironmentId,
  enabled = true,
): ReadonlyArray<LinkableMachine> {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const links = useAtomValue(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : NO_LINKS,
  );
  if (!enabled) return [];
  return linkableMachines({
    environments: [...presentations.entries()].map(([id, presentation]) => ({
      ...presentation,
      environmentId: id,
    })),
    threadEnvironmentId: environmentId,
    links: AsyncResult.getOrElse(links, () => null)?.links ?? [],
    connect: discovery.environments,
  });
}

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" | "connecting" }
  | { readonly phase: "unreachable"; readonly label: string };

/**
 * Connects this app to the environment `target` lives in. One step when the linking environment
 * can get a pairing for this app.
 */
export function useConnectLinkedEnvironment(target: LinkedThreadTarget) {
  const mayPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(target.viaEnvironmentId),
  );
  const [state, setState] = useState<LinkedEnvironmentConnectState>({ phase: "idle" });
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const connect = async () => {
    setState({ phase: "connecting" });
    const outcome = await connectLinkedEnvironment({
      label: target.label,
      requestPairing: async () => {
        if (!mayPair) return null;
        const result = await runAtomCommand(
          appAtomRegistry,
          peerLinkEnvironment.pairClient,
          {
            environmentId: target.viaEnvironmentId,
            input: { environmentId: target.environmentId },
          },
          quiet,
        );
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          reachesEnvironment,
          { host, environmentId: target.environmentId },
          quiet,
        );
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          connectExpectedPairingUrl,
          {
            pairingUrl: buildPairingUrl(host, pairingCode),
            expectedEnvironmentId: target.environmentId,
          },
          quiet,
        );
        return result._tag === "Success";
      },
    });
    setState(
      outcome.type === "unreachable"
        ? { phase: "unreachable", label: outcome.label }
        : { phase: "idle" },
    );
    return outcome;
  };
  return { state, connect };
}

/**
 * A fresh pairing code minted on `environmentId` with this client's session there, for linking
 * with `access`. Fails with `PeerPairingCodeError` when the session may not create one.
 */
export async function mintPairingCodeOn(
  environmentId: EnvironmentId,
  access: AuthMcpClientAccess,
): Promise<Result.Result<string, unknown>> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mintPairingCode,
    { environmentId, input: access },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? Result.succeed(result.value)
    : Result.fail(squashAtomCommandFailure(result));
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
  ).pipe(Atom.withLabel(`nitro-peer-links:lists:${key}`)),
);

const NOT_OFFERED: LinkBackOffer = { kind: "hidden" };

/**
 * apps/mobile's useLinkBackOffers: whether linking `sourceId` to each of `targetIds` can also
 * link that machine back, the source as the link back names it, and the access levels this app
 * may give a link back to it. Only machines that could link back are asked for their links, and
 * only while `enabled`: listing asks every machine they link to whether it answers.
 */
export function useLinkBackOffers(
  sourceId: EnvironmentId,
  targetIds: ReadonlyArray<EnvironmentId>,
  enabled: boolean,
) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const mintable = useMintableLinkAccess(sourceId);
  const targets = targetIds.flatMap((environmentId) => {
    const presentation = presentations.get(environmentId);
    return presentation === undefined ? [] : [{ environmentId, presentation }];
  });
  const writable = useWritableEnvironments(targets.map((target) => target.environmentId));
  const source = linkableMachines({
    environments: [...presentations.entries()].map(([id, presentation]) => ({
      ...presentation,
      environmentId: id,
    })),
    threadEnvironmentId: null,
    links: [],
    connect: discovery.environments,
  }).find((machine) => machine.environmentId === sourceId);
  const listed = targets
    .filter(
      ({ environmentId, presentation }) =>
        enabled &&
        presentation.connection.phase === "connected" &&
        offersLinkedEnvironments(presentation.serverConfig) &&
        writable.has(environmentId),
    )
    .map((target) => target.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(listed.join("\n")));
  const offers = new Map<EnvironmentId, LinkBackOffer>();
  for (const { environmentId, presentation } of targets) {
    if (source === undefined) break;
    const list = lists[listed.indexOf(environmentId)];
    offers.set(
      environmentId,
      linkBackOffer({
        source: {
          environmentId: sourceId,
          connected: source.connected,
          // The level is picked after the offer; choices this session cannot mint are disabled.
          writable: LINK_BACK_ACCESSES.some((access) => mintable.has(access)),
          urls: source.urls,
        },
        target: {
          connected: presentation.connection.phase === "connected",
          offersLinks: offersLinkedEnvironments(presentation.serverConfig),
          writable: writable.has(environmentId),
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
