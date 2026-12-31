import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isSafeAutoCloneUrl } from "@t3tools/shared/cloneUrl";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { projectCloneUrl } from "../lib/addProjectToMachine";
import { useEnvironments } from "../state/environments";
import { useLinkedEnvironments } from "../state/peerLinks";
import { useAddProjectTargets } from "./useAddProjectTargets";

export interface AutoBalanceRouting {
  /** The server asked to choose, by its own id for the project. Null with only older servers. */
  readonly router: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null;
  /** Machines the router must skip, since this client could not start a run there. */
  readonly excludeEnvironmentIds: readonly EnvironmentId[];
  /** Machines without the project that the router can weigh and this client can clone it to. */
  readonly cloneEnvironmentIds: readonly EnvironmentId[];
}

/** Which server chooses for a project's automatic drafts, and where they may clone it to. */
export function useAutoBalanceRouting(
  project: EnvironmentProject | null,
  projectEnvironments: readonly EnvironmentOption[],
  weights: Readonly<Record<string, number>>,
): AutoBalanceRouting {
  const { environments } = useEnvironments();
  const connected = new Map(
    environments.flatMap((environment) =>
      environment.connection.phase === "connected"
        ? [[environment.environmentId, environment.serverConfig] as const]
        : [],
    ),
  );
  let router: AutoBalanceRouting["router"] = null;
  let routerRank = 0;
  for (const { environmentId, projectId, isPrimary } of project ? projectEnvironments : []) {
    if (
      projectId === null ||
      connected.get(environmentId)?.environment.capabilities.serverAutoRouter !== true
    )
      continue;
    const rank = isPrimary ? 3 : environmentId === project?.environmentId ? 2 : 1;
    if (rank <= routerRank) continue;
    router = { environmentId, projectId };
    routerRank = rank;
  }
  const linked = useLinkedEnvironments(router?.environmentId ?? null);
  const targets = useAddProjectTargets(project, projectEnvironments);
  const cloneable = isSafeAutoCloneUrl(projectCloneUrl(project));
  return {
    router,
    excludeEnvironmentIds: environments
      .map((environment) => environment.environmentId)
      .filter((environmentId) => !connected.has(environmentId)),
    cloneEnvironmentIds: cloneable
      ? targets
          .map((target) => target.environmentId)
          .filter(
            (environmentId) =>
              linked.has(environmentId) &&
              connected.get(environmentId)?.arbiterAdmission?.draining !== true &&
              (weights[environmentId] ?? 50) > 0,
          )
      : [],
  };
}
