import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  chooseLoadBalancedEnvironment,
  type LoadBalancingChoice,
  planLoadBalancing,
} from "@t3tools/client-runtime/load-balancing";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentRouteDecision, EnvironmentRouteInput } from "@t3tools/contracts/peerLink";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext } from "react";

import { serverEnvironment } from "../state/server";

// Mirrors the freshness window in chooseLoadBalancedEnvironment.
const HOST_RESOURCES_FRESH_MS = 15_000;

const NOT_ROUTED: Atom.Atom<AsyncResult.AsyncResult<EnvironmentRouteDecision, unknown>> = Atom.make(
  AsyncResult.initial(),
);

export interface LoadBalancingRequest {
  /** Connected machines that have the project and can run the draft. */
  readonly environmentIds: readonly EnvironmentId[];
  /** Connected machines that may clone the project for it. */
  readonly cloneEnvironmentIds: readonly EnvironmentId[];
  readonly weights: Readonly<Record<string, number>>;
  /** The server that ranks them, and what it is asked. Null ranks them here by their resources. */
  readonly router: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRouteInput;
  } | null;
}

// Keyed by content: callers derive the list every render.
const hostResourcesAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const evaluatedAt = Date.now();
    const resources = (
      environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])
    ).map((environmentId) => {
      const result = get(serverEnvironment.hostResources({ environmentId, input: {} }));
      return {
        environmentId,
        resources: result._tag === "Success" ? result.value : null,
        receivedAt: result._tag === "Success" ? result.timestamp : 0,
        pending: result._tag === "Initial" || result.waiting,
        failed: result._tag === "Failure",
      };
    });
    // Re-read when the next fresh snapshot ages out, so a frozen evaluatedAt never selects it.
    const nextExpiry = Math.min(
      ...resources
        .map((resource) => resource.receivedAt + HOST_RESOURCES_FRESH_MS)
        .filter((expiresAt) => expiresAt >= evaluatedAt),
    );
    if (Number.isFinite(nextExpiry)) {
      const timer = setTimeout(() => get.refreshSelf(), nextExpiry - evaluatedAt + 1);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return { evaluatedAt, resources };
  }),
);

function chooseByResources(
  candidates: ReadonlyArray<
    Omit<Parameters<typeof chooseLoadBalancedEnvironment>[0][number], "weight">
  >,
  weights: Readonly<Record<string, number>>,
  now: number,
): LoadBalancingChoice | null {
  const environmentId = chooseLoadBalancedEnvironment(
    candidates.map((candidate) => ({
      ...candidate,
      weight: weights[candidate.environmentId] ?? 50,
    })),
    now,
  ) as EnvironmentId | null;
  return environmentId === null ? null : { environmentId, needsClone: false };
}

/** Given a request only for unresolved automatic drafts, so idle clients do not poll hosts. */
export function useLoadBalancedEnvironment(request: LoadBalancingRequest | null) {
  const registry = useContext(RegistryContext);
  const refresh = (ids: readonly EnvironmentId[]) => {
    if (request?.router) registry.refresh(serverEnvironment.routeChoice(request.router));
    for (const environmentId of ids) {
      registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
  };
  const refreshSelection = async ({
    router,
    weights,
    ...candidates
  }: LoadBalancingRequest): Promise<LoadBalancingChoice | null> => {
    const routed =
      router === null
        ? null
        : await executeAtomQuery(registry, serverEnvironment.routeChoice(router), {
            refresh: true,
            reportFailure: false,
            // The query waits out a dropped connection; a send must not.
            signal: AbortSignal.timeout(8_000),
          });
    const { choice, compare } = planLoadBalancing({
      ...candidates,
      decision: routed?._tag === "Success" ? routed.value : null,
    });
    const compared = await Promise.all(
      compare.map(async (environmentId) => {
        const result = await executeAtomQuery(
          registry,
          serverEnvironment.hostResources({ environmentId, input: {} }),
          { refresh: true, reportFailure: false, signal: AbortSignal.timeout(5_000) },
        );
        return {
          environmentId,
          resources: result._tag === "Success" ? result.value : null,
          receivedAt: Date.now(),
        };
      }),
    );
    return chooseByResources(compared, weights, Date.now()) ?? choice;
  };
  const routed = useAtomValue(
    request?.router ? serverEnvironment.routeChoice(request.router) : NOT_ROUTED,
  );
  const routing = Boolean(request?.router) && (routed._tag === "Initial" || routed.waiting);
  const { choice, compare } =
    request === null || routing
      ? { choice: null, compare: [] }
      : planLoadBalancing({
          ...request,
          decision: request.router !== null && routed._tag === "Success" ? routed.value : null,
        });
  const { evaluatedAt, resources } = useAtomValue(hostResourcesAtom(compare.join("\n")));
  const pending = routing || resources.some((resource) => resource.pending);
  const selected = pending
    ? null
    : (chooseByResources(resources, request?.weights ?? {}, evaluatedAt) ?? choice);
  return {
    refresh,
    refreshSelection,
    pending,
    choice: selected,
    failed: !pending && selected === null && resources.some((resource) => resource.failed),
  };
}
