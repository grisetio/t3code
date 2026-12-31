import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  EnvironmentHttpApi,
  EnvironmentPeerLinkRoutingHttpApi,
} from "@t3tools/contracts/environmentHttp";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentRouteDecision,
  EnvironmentRouteInput,
  EnvironmentRouteRejection,
  EnvironmentRouteRequirements,
  PeerLinkRoutingProject,
  PeerLinkRoutingProvider,
  PeerLinkRoutingState,
} from "@t3tools/contracts/peerLink";
import {
  type ExecutionEnvironmentPlatformArch,
  type HostCapabilities as HostCapabilitiesValue,
  type HostCapabilityName,
  type RepositoryIdentity,
  repositoryGroupingKeyOf,
} from "@t3tools/contracts/environment";
import type { Project } from "@t3tools/contracts/project";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { isSafeAutoCloneUrl, repositorySubdirectory } from "@t3tools/shared/cloneUrl";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ArbiterAdmission from "../arbiter/ArbiterAdmissionService.ts";
import * as HostCapabilities from "../environment/HostCapabilities.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";

const RESOURCES_FRESH_MS = 15_000;
const MAX_CPU_UTILIZATION = 0.95;
const MIN_MEMORY_AVAILABLE = 0.05;
/** A host that already has the repository skips a clone, unless another has clearly more room. */
const PROJECT_CLONE_AFFINITY = 1.15;
/** What an environment without a weight of its own gets, as in the app's load balancing. */
const DEFAULT_WEIGHT = 50;
/** A sleeping peer must not hold up a run that another machine can take. */
const PEER_TIMEOUT = "5 seconds";

export class EnvironmentRoutingError extends Schema.TaggedError<EnvironmentRoutingError>()(
  "EnvironmentRoutingError",
  {
    operation: Schema.Literals(["read-local-state", "list-peers"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.operation === "read-local-state"
      ? "This environment could not work out what it can take on."
      : "The linked environments could not be listed.";
  }
}

export class EnvironmentRouteProjectNotFoundError extends Schema.TaggedError<EnvironmentRouteProjectNotFoundError>()(
  "EnvironmentRouteProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `The project ${this.projectId} was not found, so no environment can be chosen for it.`;
  }
}

/** Fleet configuration and `uname` name these differently than `ExecutionEnvironmentPlatform`. */
const ARCH_ALIASES = {
  arm64: "arm64",
  aarch64: "arm64",
  x64: "x64",
  amd64: "x64",
  x86_64: "x64",
} as const satisfies Record<
  NonNullable<EnvironmentRouteRequirements["requiredArch"]>,
  ExecutionEnvironmentPlatformArch
>;

/** The project a run works in, as other environments can recognize or clone it. */
export interface EnvironmentRouteProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** `repositoryGroupingKeyOf` its repository; null keeps the run where the project is. */
  readonly repositoryKey: string | null;
  readonly repositorySubdirectory: string | undefined;
  readonly cloneUrl: string | null;
}

/** One environment a run could go to. Nothing here says how long it stays online. */
export interface EnvironmentRouteCandidate {
  readonly environmentId: EnvironmentId;
  readonly weight: number;
  /** What the link to it allows; `full-access` for this environment itself. */
  readonly access: AuthMcpClientAccess;
  /** Its answer, or why there is none. */
  readonly state: PeerLinkRoutingState | "unreachable" | "link-refused" | "routing-unsupported";
  /** When the answer arrived, by the clock `now` is read from. */
  readonly receivedAt: number;
}

/** What rules an environment out before anyone asks it anything. */
function requestRejections(
  { environmentId, weight }: Pick<EnvironmentRouteCandidate, "environmentId" | "weight">,
  requirements: EnvironmentRouteRequirements,
): ReadonlyArray<EnvironmentRouteRejection> {
  const rejections: Array<EnvironmentRouteRejection> = [];
  if (requirements.excludeEnvironmentIds?.includes(environmentId)) rejections.push("excluded");
  if (!(weight > 0 && Number.isFinite(weight))) rejections.push("weight-zero");
  if (requirements.referencedEnvironmentIds?.some((referenced) => referenced !== environmentId))
    rejections.push("referenced-thread-elsewhere");
  return rejections;
}

function matchProject(
  { environmentId, projects }: PeerLinkRoutingState,
  project: EnvironmentRouteProject,
): PeerLinkRoutingProject | "none" | "ambiguous" {
  if (environmentId === project.environmentId) {
    const own = projects.find(({ projectId }) => projectId === project.projectId);
    if (own !== undefined) return own;
  }
  const matches =
    project.repositoryKey === null
      ? []
      : projects.filter(({ repositoryKey }) => repositoryKey === project.repositoryKey);
  if (matches.length <= 1) return matches[0] ?? "none";
  // Two clones of one folder serve the run equally well.
  return (
    matches.find(
      (match) => (match.repositorySubdirectory ?? "") === (project.repositorySubdirectory ?? ""),
    ) ?? "ambiguous"
  );
}

function providerRejection(
  provider: PeerLinkRoutingProvider,
  project: PeerLinkRoutingProject | undefined,
): EnvironmentRouteRejection | undefined {
  // A disabled instance's other fields are placeholders.
  if (!(project?.providerEnabledOverrides?.[provider.instanceId] ?? provider.enabled))
    return "provider-disabled";
  if (provider.availability === "unavailable" || provider.status === "error")
    return "provider-unavailable";
  if (!provider.installed) return "provider-not-installed";
  // Some providers never report a login they have, so only a missing one counts.
  return provider.authStatus === "unauthenticated" ? "provider-unauthenticated" : undefined;
}

function hostCapabilityNames(capabilities: HostCapabilitiesValue | undefined) {
  return new Set<HostCapabilityName>([
    ...(capabilities?.guiSession === true ? (["guiSession"] as const) : []),
    ...(capabilities?.virtualization ?? []),
    ...(capabilities?.gpu ?? []),
    ...(capabilities?.runtimes ?? []),
  ]);
}

/** Free capacity in weighted, memory-scaled CPUs, or what leaves none. */
function headroom(
  state: PeerLinkRoutingState,
  elapsed: number,
): { readonly free: number; readonly rejections: ReadonlyArray<EnvironmentRouteRejection> } {
  const { resources, observedAt } = state;
  const age = elapsed + Math.max(0, observedAt - (resources?.sampledAt ?? 0));
  if (
    resources === null ||
    resources.cpuUtilization === null ||
    resources.cpuCount <= 0 ||
    resources.totalMemoryBytes <= 0 ||
    age > RESOURCES_FRESH_MS
  )
    return { free: 0, rejections: ["resources-unknown"] };
  const memoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
  return {
    free: resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable,
    rejections: [
      ...(resources.cpuUtilization >= MAX_CPU_UTILIZATION ? (["cpu-busy"] as const) : []),
      ...(memoryAvailable <= MIN_MEMORY_AVAILABLE ? (["memory-low"] as const) : []),
    ],
  };
}

function assess(
  candidate: EnvironmentRouteCandidate,
  project: EnvironmentRouteProject | undefined,
  requirements: EnvironmentRouteRequirements,
  now: number,
): EnvironmentRouteDecision["candidates"][number] {
  const { environmentId, weight, access, state } = candidate;
  const rejected = (rejections: ReadonlyArray<EnvironmentRouteRejection>) => ({
    environmentId,
    projectId: null,
    needsClone: false,
    score: 0,
    rejections,
  });
  const unasked = requestRejections(candidate, requirements);
  if (unasked.length > 0) return rejected(unasked);
  if (typeof state === "string") return rejected([state]);

  const rejections: Array<EnvironmentRouteRejection> = [];
  if (access === "read-only") rejections.push("link-read-only");
  if (state.admission.draining || !state.admission.acceptingTurns) rejections.push("draining");
  const capacity = headroom(state, now - candidate.receivedAt);
  rejections.push(...capacity.rejections);

  const { requiredArch, requiredOs, requiredCapabilities = [], requiredTags = [] } = requirements;
  if (requiredArch !== undefined && ARCH_ALIASES[requiredArch] !== state.platform.arch)
    rejections.push("arch-mismatch");
  if (requiredOs !== undefined && requiredOs !== state.platform.os) rejections.push("os-mismatch");
  if (requirements.requireGpu === true && !state.hostCapabilities?.gpu?.length)
    rejections.push("gpu-missing");
  const capabilities = hostCapabilityNames(state.hostCapabilities);
  if (!requiredCapabilities.every((name) => capabilities.has(name)))
    rejections.push("capability-missing");
  if (!requiredTags.every((tag) => state.tags?.includes(tag))) rejections.push("tag-missing");

  const match = project === undefined ? undefined : matchProject(state, project);
  const matched = typeof match === "object" ? match : undefined;
  const { providerDriver, providerInstanceId } = requirements;
  if (providerDriver !== undefined || providerInstanceId !== undefined) {
    const asked = state.providers.filter(
      (provider) =>
        (providerDriver === undefined || provider.driver === providerDriver) &&
        (providerInstanceId === undefined || provider.instanceId === providerInstanceId),
    );
    const problems = asked.map((provider) => providerRejection(provider, matched));
    if (!problems.includes(undefined)) {
      const distinct = new Set(problems.filter((problem) => problem !== undefined));
      rejections.push(...(distinct.size === 0 ? (["provider-missing"] as const) : distinct));
    }
  }

  const needsClone = match === "none";
  if (match === "ambiguous") rejections.push("project-ambiguous");
  if (needsClone) {
    if (requirements.allowCloneOnDemand === false) rejections.push("clone-not-allowed");
    else if (project?.cloneUrl == null || !isSafeAutoCloneUrl(project.cloneUrl))
      rejections.push("clone-url-unsafe");
    else if (access !== "full-access") rejections.push("clone-needs-full-access");
  }
  return {
    environmentId,
    projectId: matched?.projectId ?? null,
    needsClone,
    score: weight * capacity.free * (matched === undefined ? 1 : PROJECT_CLONE_AFFINITY),
    rejections,
  };
}

/**
 * The environment with the most weighted room among those that meet every requirement. Equal
 * ones go to the first listed. Never prefers a machine for staying online: one that has room
 * now can take a run now.
 */
export function chooseEnvironmentCandidate(input: {
  readonly candidates: ReadonlyArray<EnvironmentRouteCandidate>;
  readonly project?: EnvironmentRouteProject | undefined;
  readonly requirements: EnvironmentRouteRequirements;
  readonly now: number;
}): EnvironmentRouteDecision {
  const candidates = input.candidates.map((candidate) =>
    assess(candidate, input.project, input.requirements, input.now),
  );
  let best: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) {
    if (candidate.rejections.length === 0 && candidate.score > (best?.score ?? 0)) best = candidate;
  }
  if (best === undefined) return { selected: null, candidates };
  const { rejections: _, ...selected } = best;
  return { selected, candidates };
}

export class EnvironmentRouter extends Context.Service<
  EnvironmentRouter,
  {
    /** What this environment can take on now, as linked environments ask to route here. */
    readonly localState: Effect.Effect<PeerLinkRoutingState, EnvironmentRoutingError>;
    /**
     * Asks this environment and every linked one what it can take on, and picks one for a run.
     * The answer is a moment old when it is used: a launch the chosen environment refuses, as
     * when it began to drain since, should be routed again with it in `excludeEnvironmentIds`.
     */
    readonly choose: (
      request: EnvironmentRouteInput,
    ) => Effect.Effect<
      EnvironmentRouteDecision,
      EnvironmentRoutingError | EnvironmentRouteProjectNotFoundError
    >;
  }
>()("t3/routing/EnvironmentRouterService/EnvironmentRouter") {}

const PeerRoutingApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentPeerLinkRoutingHttpApi)
  .annotateMerge(EnvironmentHttpApi.annotations);

interface LocalProject {
  readonly project: Project;
  readonly identity: RepositoryIdentity | null;
  readonly subdirectory: string | undefined;
}

const make = Effect.fn("EnvironmentRouter.make")(function* (options: {
  readonly arbiterStatusUrl?: Effect.Effect<string | undefined>;
}) {
  const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const hostCapabilities = yield* HostCapabilities.HostCapabilities;
  const hostResources = yield* HostResources.HostResources;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projects = yield* ProjectService.ProjectService;
  const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const arbiterStatusUrl = options.arbiterStatusUrl ?? Effect.undefined;

  const localError = (cause: unknown) =>
    new EnvironmentRoutingError({ operation: "read-local-state", cause });

  // Git reports the repository root with symlinks resolved; a project keeps the path it was added by.
  const physicalPath = (path: string) =>
    fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));

  const toLocalProject = Effect.fnUntraced(function* (project: Project) {
    const identity = project.repositoryIdentity ?? null;
    if (identity?.rootPath === undefined) return { project, identity, subdirectory: undefined };
    const subdirectory = repositorySubdirectory(
      yield* physicalPath(identity.rootPath),
      yield* physicalPath(project.workspaceRoot),
    );
    return { project, identity, subdirectory: subdirectory ?? undefined };
  });

  const readLocalProjects = Effect.gen(function* () {
    const found: Array<Project> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<Project>;
        readonly nextCursor: number | null;
      } = yield* projects.listPage({ cursor, limit: 100 });
      found.push(...page.projects);
      cursor = page.nextCursor;
    }
    return yield* Effect.forEach(found, toLocalProject, { concurrency: 8 });
  }).pipe(Effect.mapError(localError), Effect.withSpan("EnvironmentRouter.readLocalProjects"));

  const localStateWith = Effect.fnUntraced(function* (localProjects: ReadonlyArray<LocalProject>) {
    const { descriptor, capabilities, resources, settings, providers, admission } =
      yield* Effect.all(
        {
          descriptor: environment.getDescriptor,
          capabilities: hostCapabilities.get,
          resources: hostResources.read,
          settings: serverSettings.getSettings,
          providers: providerRegistry.getProviders,
          admission: arbiterStatusUrl.pipe(
            Effect.flatMap((statusUrl) => arbiter.effectiveAdmission({ statusUrl })),
          ),
        },
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError(localError));
    const enabledFor = (projectId: ProjectId | null, instanceId: ProviderInstanceId) =>
      resolveProjectProviderInstanceEnabled(settings, projectId, instanceId);
    const ready = yield* Effect.filter(localProjects, ({ project }) =>
      clones.get(project.id).pipe(Effect.map((clone) => clone === null || clone.phase === "done")),
    );
    return {
      environmentId: descriptor.environmentId,
      observedAt: yield* Clock.currentTimeMillis,
      platform: descriptor.platform,
      hostCapabilities: capabilities,
      ...(settings.environmentTags.length === 0 ? {} : { tags: settings.environmentTags }),
      admission,
      resources,
      providers: providers.map((provider) => ({
        instanceId: provider.instanceId,
        driver: provider.driver,
        enabled: enabledFor(null, provider.instanceId),
        installed: provider.installed,
        status: provider.status,
        authStatus: provider.auth.status,
        ...(provider.availability === undefined ? {} : { availability: provider.availability }),
      })),
      projects: ready.map(({ project, identity, subdirectory }) => {
        const overrides = providers.flatMap(({ instanceId }) => {
          const enabled = enabledFor(project.id, instanceId);
          return enabled === enabledFor(null, instanceId) ? [] : [[instanceId, enabled] as const];
        });
        return {
          projectId: project.id,
          repositoryKey: identity === null ? null : repositoryGroupingKeyOf(identity),
          ...(subdirectory === undefined ? {} : { repositorySubdirectory: subdirectory }),
          ...(overrides.length === 0
            ? {}
            : { providerEnabledOverrides: Object.fromEntries(overrides) }),
        };
      }),
    } satisfies PeerLinkRoutingState;
  });

  const localState = readLocalProjects.pipe(
    Effect.flatMap(localStateWith),
    Effect.withSpan("EnvironmentRouter.localState"),
  );

  /** Every failure is an answer about that peer, never about the run. */
  const askPeer = Effect.fn("EnvironmentRouter.askPeer")(
    function* (environmentId: EnvironmentId) {
      const { link, url, token } = yield* links.resolve(environmentId);
      const api = yield* HttpApiClient.make(PeerRoutingApi, { baseUrl: url }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      const state = yield* api.peerLinkRouting
        .routingState({ headers: { authorization: `Bearer ${token}` } })
        .pipe(
          Effect.catchTags({
            EnvironmentHttpUnauthorizedError: () => Effect.succeed("link-refused" as const),
            EnvironmentHttpForbiddenError: () => Effect.succeed("link-refused" as const),
            // Older versions answer an unknown route with 404, or with the web app's page.
            HttpClientError: (error) =>
              error.response === undefined
                ? Effect.fail(error)
                : Effect.succeed("routing-unsupported" as const),
            SchemaError: () => Effect.succeed("routing-unsupported" as const),
          }),
        );
      return { access: link.access, state };
    },
    Effect.timeout(PEER_TIMEOUT),
    Effect.catch((cause) =>
      Effect.logDebug("A linked environment could not be asked for its routing state", {
        cause,
      }).pipe(Effect.as({ access: "read-only" as const, state: "unreachable" as const })),
    ),
  );

  const choose: EnvironmentRouter["Service"]["choose"] = Effect.fn("EnvironmentRouter.choose")(
    function* ({ projectId, weights: requestedWeights, ...requirements }) {
      const localId = yield* environment.getEnvironmentId;
      const weights =
        requestedWeights ??
        (yield* serverSettings.getSettings.pipe(Effect.mapError(localError))).loadBalancingWeights;
      const localProjects = yield* readLocalProjects;
      const here = localProjects.find(({ project }) => project.id === projectId);
      if (projectId !== undefined && here === undefined) {
        return yield* new EnvironmentRouteProjectNotFoundError({ projectId });
      }
      const peers =
        links.disabled === undefined
          ? yield* links.names.pipe(
              Effect.mapError(
                (cause) => new EnvironmentRoutingError({ operation: "list-peers", cause }),
              ),
            )
          : [];
      const weightOf = (environmentId: EnvironmentId) =>
        Object.hasOwn(weights, environmentId) ? weights[environmentId]! : DEFAULT_WEIGHT;
      // This environment first, so an equal peer does not win over staying here.
      const candidates = yield* Effect.forEach(
        [localId, ...peers.map((peer) => peer.environmentId)],
        (environmentId) =>
          Effect.gen(function* () {
            const known = { environmentId, weight: weightOf(environmentId) };
            const answer =
              environmentId === localId
                ? { access: "full-access" as const, state: yield* localStateWith(localProjects) }
                : requestRejections(known, requirements).length > 0
                  ? { access: "read-only" as const, state: "unreachable" as const }
                  : yield* askPeer(environmentId);
            return {
              ...known,
              ...answer,
              receivedAt: yield* Clock.currentTimeMillis,
            } satisfies EnvironmentRouteCandidate;
          }),
        { concurrency: "unbounded" },
      );
      const decision = chooseEnvironmentCandidate({
        candidates,
        project:
          here === undefined
            ? undefined
            : {
                environmentId: localId,
                projectId: here.project.id,
                repositoryKey:
                  here.identity === null ? null : repositoryGroupingKeyOf(here.identity),
                repositorySubdirectory: here.subdirectory,
                cloneUrl: here.identity?.locator.remoteUrl ?? null,
              },
        requirements,
        now: yield* Clock.currentTimeMillis,
      });
      yield* Effect.annotateCurrentSpan({
        "routing.selected": decision.selected?.environmentId ?? "none",
        "routing.candidates": decision.candidates.length,
      });
      return decision;
    },
  );

  return EnvironmentRouter.of({ localState, choose });
});

export const layerWithOptions = (options: {
  /** Where to poll the host arbiter's `/v1/status`, read for each answer. */
  readonly arbiterStatusUrl?: Effect.Effect<string | undefined>;
}) => Layer.effect(EnvironmentRouter, make(options));
