import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentRouteDecision,
  EnvironmentRouteRejection,
} from "@t3tools/contracts/peerLink";

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    /** Not ranked on: free capacity alone decides, so a machine that also sleeps still gets work. */
    alwaysOn?: boolean | undefined;
  }>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  for (const { environmentId, resources, receivedAt, weight } of candidates) {
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      now - sampledAt > 15_000 ||
      sampledAt > now + 5_000 ||
      resources.cpuUtilization === null ||
      resources.cpuUtilization >= 0.95 ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0
    ) {
      continue;
    }
    if (resources.availableMemoryBytes <= resources.totalMemoryBytes * 0.05) continue;
    // Free memory in GiB, on a log scale so a large machine's memory cannot outweigh a busy CPU.
    const memoryAvailable = Math.log1p(resources.availableMemoryBytes / 1024 ** 3);
    // Above linear so a preferred machine keeps winning over a larger idle one.
    const score =
      weight ** 1.5 * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable;
    if (score > bestScore) {
      selected = environmentId;
      bestScore = score;
    }
  }
  return selected;
}

/**
 * What a server cannot know about a machine through its own link to it, or guesses about its
 * projects. A client connected to that machine, with the project open there, does know.
 */
const SERVER_ONLY_REJECTIONS: ReadonlySet<EnvironmentRouteRejection> = new Set([
  "unreachable",
  "link-refused",
  "routing-unsupported",
  "link-read-only",
  "project-ambiguous",
  "clone-not-allowed",
  "clone-url-unsafe",
  "clone-needs-full-access",
]);

export interface LoadBalancingChoice {
  readonly environmentId: EnvironmentId;
  readonly needsClone: boolean;
}

/**
 * Reads a server's routing answer for this client, which can only send to machines it is
 * connected to. `compare` lists the project's machines to rank by their own resources first,
 * because the server could not judge them all; `choice` then stands in when none of them has
 * room. A null decision, as from an older server, leaves everything to `compare`.
 */
export function planLoadBalancing(input: {
  readonly decision: EnvironmentRouteDecision | null;
  /** Connected machines that have the project. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** Connected machines that may clone it. */
  readonly cloneEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): {
  readonly choice: LoadBalancingChoice | null;
  readonly compare: ReadonlyArray<EnvironmentId>;
} {
  const { decision, environmentIds, cloneEnvironmentIds } = input;
  if (decision === null) return { choice: null, compare: environmentIds };
  const refused = new Set<EnvironmentId>();
  const judged = new Set<EnvironmentId>();
  let choice: LoadBalancingChoice | null = null;
  let bestScore = 0;
  for (const { environmentId, needsClone, rejections, score } of decision.candidates) {
    const hasProject = environmentIds.includes(environmentId);
    if (hasProject && rejections.some((rejection) => !SERVER_ONLY_REJECTIONS.has(rejection))) {
      refused.add(environmentId);
      continue;
    }
    if (hasProject && score > 0) judged.add(environmentId);
    const eligible =
      hasProject ||
      (needsClone && rejections.length === 0 && cloneEnvironmentIds.includes(environmentId));
    if (eligible && score > bestScore) {
      choice = { environmentId, needsClone: !hasProject };
      bestScore = score;
    }
  }
  const open = environmentIds.filter((environmentId) => !refused.has(environmentId));
  return { choice, compare: open.every((id) => judged.has(id)) ? [] : open };
}
