import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, describe, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { CommandId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { EnvironmentHttpUnauthorizedError } from "@t3tools/contracts/environmentConnectHttp";
import {
  type EnvironmentRouteDecision,
  type EnvironmentRouteRequirements,
  PeerLinkRoutingState,
} from "@t3tools/contracts/peerLink";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ArbiterAdmission from "../arbiter/ArbiterAdmissionService.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as HostCapabilities from "../environment/HostCapabilities.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as PeerHttp from "../peer/http.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { makeForge } from "../project/HandoffProjectProvisioning.testkit.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as EnvironmentRouter from "./EnvironmentRouterService.ts";

const NOW = 1_766_000_000_000;
const GIB = 1024 ** 3;
const codex = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const REPOSITORY = "github.com/pingdotgg/t3code";
const CLONE_URL = "https://github.com/pingdotgg/t3code.git";

const encodeRoutingState = Schema.encodeEffect(Schema.fromJsonString(PeerLinkRoutingState));
const environmentId = (name: string) => EnvironmentId.make(`environment:${name}`);
const projectOn = (name: string) => ProjectId.make(`project:${name}`);

const resources = (fields: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot => ({
  sampledAt: NOW,
  cpuUtilization: 0.5,
  cpuCount: 8,
  availableMemoryBytes: 16 * GIB,
  totalMemoryBytes: 32 * GIB,
  ...fields,
});

/** A Linux x64 host with room, Codex signed in, and the repository cloned. */
const routingState = (
  name: string,
  fields: Partial<PeerLinkRoutingState> = {},
): PeerLinkRoutingState => ({
  environmentId: environmentId(name),
  observedAt: NOW,
  platform: { os: "linux", arch: "x64" },
  admission: { acceptingTurns: true, draining: false, generation: 0 },
  resources: resources(),
  providers: [
    {
      instanceId: codex,
      driver,
      enabled: true,
      installed: true,
      status: "ready",
      authStatus: "authenticated",
    },
  ],
  projects: [{ projectId: projectOn(name), repositoryKey: REPOSITORY, repositorySubdirectory: "" }],
  ...fields,
});

const candidate = (
  name: string,
  state: Partial<PeerLinkRoutingState> | "unreachable" = {},
  fields: Partial<EnvironmentRouter.EnvironmentRouteCandidate> = {},
): EnvironmentRouter.EnvironmentRouteCandidate => ({
  environmentId: environmentId(name),
  weight: 50,
  access: "full-access",
  state: state === "unreachable" ? state : routingState(name, state),
  receivedAt: NOW,
  ...fields,
});

const project: EnvironmentRouter.EnvironmentRouteProject = {
  environmentId: environmentId("here"),
  projectId: projectOn("here"),
  repositoryKey: REPOSITORY,
  repositorySubdirectory: "",
  cloneUrl: CLONE_URL,
};

const choose = (
  candidates: ReadonlyArray<EnvironmentRouter.EnvironmentRouteCandidate>,
  requirements: EnvironmentRouteRequirements = {},
  routed: EnvironmentRouter.EnvironmentRouteProject | undefined = project,
) =>
  EnvironmentRouter.chooseEnvironmentCandidate({
    candidates,
    project: routed,
    requirements,
    now: NOW,
  });

const selectedName = (decision: EnvironmentRouteDecision) =>
  decision.selected?.environmentId.replace("environment:", "") ?? null;
const rejectionsOf = (decision: EnvironmentRouteDecision) =>
  Object.fromEntries(
    decision.candidates.map((entry) => [
      entry.environmentId.replace("environment:", ""),
      entry.rejections,
    ]),
  );

describe("chooseEnvironmentCandidate", () => {
  it("scores live headroom by weight, with a small preference for an existing clone", () => {
    const decision = choose([
      candidate("here"),
      candidate("idle", { resources: resources({ cpuUtilization: 0.1 }) }),
      candidate("double", {}, { weight: 100 }),
    ]);
    // weight * cpus * idle share * free memory share * clone affinity
    assert.closeTo(decision.candidates[0]!.score, 50 * 8 * 0.5 * 0.5 * 1.15, 1e-9);
    assert.closeTo(decision.candidates[1]!.score, 50 * 8 * 0.9 * 0.5 * 1.15, 1e-9);
    assert.deepEqual(decision.selected, {
      environmentId: environmentId("double"),
      projectId: projectOn("double"),
      needsClone: false,
      score: decision.candidates[2]!.score,
    });
    // Equal machines stay with the first listed, which is where the run was asked for.
    assert.equal(selectedName(choose([candidate("here"), candidate("equal")])), "here");
  });

  it("sends work to a laptop with more room than a server that is always on", () => {
    const decision = choose([
      candidate("server", {
        platform: { os: "linux", arch: "x64", machine: "server" },
        resources: resources({ cpuUtilization: 0.6 }),
      }),
      candidate("laptop", {
        platform: { os: "darwin", arch: "arm64", machine: "laptop" },
        resources: resources({ cpuUtilization: 0.5 }),
      }),
    ]);
    assert.equal(selectedName(decision), "laptop");
  });

  it("matches architecture under any of its names, system, GPU, capabilities and tags", () => {
    const fleet = [
      candidate("wsl", {
        hostCapabilities: { gpu: ["cuda"], runtimes: ["docker", "systemd"] },
        tags: ["gpu", "home-lab"],
        resources: resources({ cpuUtilization: 0.9 }),
      }),
      candidate("mac", {
        platform: { os: "darwin", arch: "arm64" },
        hostCapabilities: { guiSession: true, gpu: ["apple-silicon", "metal"] },
      }),
      candidate("pi", {
        platform: { os: "linux", arch: "arm64" },
        hostCapabilities: { guiSession: false, gpu: [] },
      }),
    ];
    const pick = (requirements: EnvironmentRouteRequirements) =>
      selectedName(choose(fleet, requirements));
    for (const requiredArch of ["amd64", "x64", "x86_64"] as const)
      assert.equal(pick({ requiredArch }), "wsl");
    for (const requiredArch of ["arm64", "aarch64"] as const)
      assert.equal(pick({ requiredArch, requiredOs: "linux" }), "pi");
    assert.equal(pick({ requiredOs: "darwin" }), "mac");
    assert.equal(pick({ requiredOs: "linux", requireGpu: true }), "wsl");
    assert.equal(pick({ requiredCapabilities: ["guiSession"] }), "mac");
    assert.equal(pick({ requiredCapabilities: ["cuda", "docker"] }), "wsl");
    assert.equal(pick({ requiredTags: ["home-lab"] }), "wsl");

    const nowhere = choose(fleet, {
      requiredOs: "windows",
      requiredArch: "amd64",
      requireGpu: true,
      requiredCapabilities: ["podman"],
      requiredTags: ["cloud"],
    });
    assert.isNull(nowhere.selected);
    assert.deepEqual(rejectionsOf(nowhere), {
      wsl: ["os-mismatch", "capability-missing", "tag-missing"],
      mac: ["arch-mismatch", "os-mismatch", "capability-missing", "tag-missing"],
      pi: ["arch-mismatch", "os-mismatch", "gpu-missing", "capability-missing", "tag-missing"],
    });
  });

  it("passes over hosts that are away, draining, full, stale or unweighted, and says why", () => {
    const age = (sampledAgo: number, receivedAgo: number, clockSkew = 0) =>
      candidate(
        "peer",
        {
          observedAt: NOW + clockSkew,
          resources: resources({ sampledAt: NOW + clockSkew - sampledAgo }),
        },
        { receivedAt: NOW - receivedAgo },
      );
    const draining = { acceptingTurns: false, draining: true, generation: 3 };
    const decision = choose([
      candidate("away", "unreachable"),
      candidate("draining", { admission: draining }),
      candidate("refusing", { admission: { ...draining, draining: false } }),
      candidate("off", {}, { weight: 0 }),
      candidate("broken-weight", {}, { weight: Number.NaN }),
      candidate("unsampled", { resources: null }),
      candidate("no-cpu", { resources: resources({ cpuUtilization: null }) }),
      candidate("cpu", { resources: resources({ cpuUtilization: 0.95 }) }),
      candidate("memory", { resources: resources({ availableMemoryBytes: 1.6 * GIB }) }),
      candidate("read-only", {}, { access: "read-only" }),
    ]);
    assert.isNull(decision.selected);
    assert.deepEqual(rejectionsOf(decision), {
      away: ["unreachable"],
      draining: ["draining"],
      refusing: ["draining"],
      off: ["weight-zero"],
      "broken-weight": ["weight-zero"],
      unsampled: ["resources-unknown"],
      "no-cpu": ["resources-unknown"],
      cpu: ["cpu-busy"],
      memory: ["memory-low"],
      "read-only": ["link-read-only"],
    });
    const accepted = (entry: EnvironmentRouter.EnvironmentRouteCandidate) =>
      selectedName(choose([entry])) !== null;
    assert.isTrue(accepted(age(15_000, 0)));
    assert.isFalse(accepted(age(15_001, 0)));
    assert.isFalse(accepted(age(8_000, 8_000)));
    // A peer whose clock is an hour off is no staler for it.
    assert.isTrue(accepted(age(5_000, 0, 3_600_000)));
    assert.isTrue(accepted(age(5_000, 0, -3_600_000)));
    assert.isFalse(accepted(age(20_000, 0, 3_600_000)));
  });

  it("requires the provider to be usable there, by the project's own switch where it has one", () => {
    const providers = (
      fields: Partial<PeerLinkRoutingState["providers"][number]>,
    ): Partial<PeerLinkRoutingState> => ({
      providers: [{ ...routingState("any").providers[0]!, ...fields }],
    });
    const switched = (name: string, enabled: boolean, override: boolean) =>
      candidate(name, {
        ...providers({ enabled }),
        projects: [
          {
            projectId: projectOn(name),
            repositoryKey: REPOSITORY,
            providerEnabledOverrides: { [codex]: override },
          },
        ],
      });
    const requirements = { providerDriver: driver, providerInstanceId: codex };
    const decision = choose(
      [
        candidate("missing", { providers: [] }),
        candidate("other-login", providers({ instanceId: ProviderInstanceId.make("codex_work") })),
        candidate("disabled", providers({ enabled: false })),
        candidate("not-installed", providers({ installed: false })),
        candidate("signed-out", providers({ authStatus: "unauthenticated" })),
        candidate("failing", providers({ status: "error" })),
        candidate("unsupported", providers({ availability: "unavailable" })),
        switched("project-off", true, false),
      ],
      requirements,
    );
    assert.deepEqual(rejectionsOf(decision), {
      missing: ["provider-missing"],
      "other-login": ["provider-missing"],
      disabled: ["provider-disabled"],
      "not-installed": ["provider-not-installed"],
      "signed-out": ["provider-unauthenticated"],
      failing: ["provider-unavailable"],
      unsupported: ["provider-unavailable"],
      "project-off": ["provider-disabled"],
    });
    assert.equal(selectedName(choose([switched("on", false, true)], requirements)), "on");
    // Several providers cannot tell whether they are signed in.
    const unknown = candidate("unknown", providers({ authStatus: "unknown", status: "warning" }));
    assert.equal(selectedName(choose([unknown], requirements)), "unknown");
    // Any login of the driver will do when none is named.
    const work = candidate(
      "work",
      providers({ instanceId: ProviderInstanceId.make("codex_work") }),
    );
    assert.equal(selectedName(choose([work], { providerDriver: driver })), "work");
  });

  it("keeps a run with the threads it refers to, and off excluded machines", () => {
    const fleet = [candidate("here"), candidate("box", {}, { weight: 100 })];
    const referring = (...names: ReadonlyArray<string>) =>
      choose(fleet, { referencedEnvironmentIds: names.map(environmentId) });
    assert.equal(selectedName(referring("here")), "here");
    assert.deepEqual(rejectionsOf(referring("here")).box, ["referenced-thread-elsewhere"]);
    assert.isNull(referring("here", "box").selected);
    assert.equal(selectedName(referring()), "box");
    const excluded = choose(fleet, { excludeEnvironmentIds: [environmentId("box")] });
    assert.equal(selectedName(excluded), "here");
    assert.deepEqual(rejectionsOf(excluded).box, ["excluded"]);
  });

  it("clones on demand where the repository is missing, only over full access from a safe URL", () => {
    const bare = { projects: [], resources: resources({ cpuUtilization: 0.1 }) };
    const fleet = [candidate("here"), candidate("bare", bare)];
    const cloned = choose(fleet);
    assert.deepEqual(cloned.selected, {
      environmentId: environmentId("bare"),
      projectId: null,
      needsClone: true,
      score: cloned.candidates[1]!.score,
    });
    // The same room with a clone wins.
    assert.equal(selectedName(choose([candidate("bare", { projects: [] }), fleet[0]!])), "here");

    const refused = (
      requirements: EnvironmentRouteRequirements,
      fields: Partial<EnvironmentRouter.EnvironmentRouteCandidate> = {},
      routed = project,
    ) => {
      const decision = choose([fleet[0]!, candidate("bare", bare, fields)], requirements, routed);
      assert.equal(selectedName(decision), "here");
      return rejectionsOf(decision).bare;
    };
    assert.deepEqual(refused({ allowCloneOnDemand: false }), ["clone-not-allowed"]);
    assert.deepEqual(refused({}, { access: "auto" }), ["clone-needs-full-access"]);
    for (const cloneUrl of [
      null,
      "/srv/git/t3code",
      "file:///srv/git/t3code",
      "ext::sh -c touch% /tmp/owned",
      "https://token@github.com/pingdotgg/t3code.git",
    ]) {
      assert.deepEqual(refused({}, {}, { ...project, cloneUrl }), ["clone-url-unsafe"]);
    }
    // An existing clone needs neither.
    const linked = candidate("bare", { ...bare, projects: routingState("bare").projects });
    assert.equal(
      selectedName(
        choose([fleet[0]!, { ...linked, access: "auto" }], { allowCloneOnDemand: false }),
      ),
      "bare",
    );
  });

  it("finds the run's own project, then its folder of a repository added more than once", () => {
    const listed = (...folders: ReadonlyArray<string>) => ({
      projects: folders.map((folder) => ({
        projectId: projectOn(folder),
        repositoryKey: REPOSITORY,
        repositorySubdirectory: folder,
      })),
    });
    const web = {
      ...project,
      projectId: projectOn("apps/web"),
      repositorySubdirectory: "apps/web",
    };
    const matched = (
      name: string,
      state: Partial<PeerLinkRoutingState>,
      routed: EnvironmentRouter.EnvironmentRouteProject,
    ) => choose([candidate(name, state)], {}, routed).selected?.projectId;
    assert.equal(matched("here", listed("", "apps/web"), web), projectOn("apps/web"));
    assert.equal(matched("box", listed("", "apps/web"), web), projectOn("apps/web"));
    assert.equal(matched("box", listed("", "apps/web"), project), projectOn(""));
    assert.equal(matched("box", listed(""), web), projectOn(""));
    const ambiguous = choose([candidate("box", listed("docs", "apps/mobile"))], {}, web);
    assert.deepEqual(rejectionsOf(ambiguous), { box: ["project-ambiguous"] });

    // Without a repository nothing elsewhere is the same project, whatever its key.
    const local = { ...project, repositoryKey: null, cloneUrl: null };
    const unlisted = {
      projects: [{ projectId: projectOn("scratch"), repositoryKey: null }],
    };
    const kept = choose(
      [candidate("here"), candidate("box", unlisted, { weight: 100 })],
      {},
      local,
    );
    assert.equal(selectedName(kept), "here");
    assert.deepEqual(rejectionsOf(kept).box, ["clone-url-unsafe"]);
    // A run without a project can go anywhere.
    const free = EnvironmentRouter.chooseEnvironmentCandidate({
      candidates: [candidate("here"), candidate("box", unlisted, { weight: 100 })],
      requirements: {},
      now: NOW,
    });
    assert.deepEqual(free.selected, {
      environmentId: environmentId("box"),
      projectId: null,
      needsClone: false,
      score: free.candidates[1]!.score,
    });
  });
});

const here = descriptorOf(environmentId("here"), "Here");
const FORGE_REPOSITORY = "forge.test/acme/handoff-app";

const provider: ServerProvider = {
  instanceId: codex,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

/** This environment over real projects, clones, links and admission, on a machine of our choosing. */
const makeHere = (arbiterStatusUrl?: Effect.Effect<string | undefined>) => {
  const layerMachine = Layer.mergeAll(
    HostCapabilities.layerTest({ gpu: ["cuda"], runtimes: ["docker"] }),
    Layer.succeed(HostResources.HostResources, {
      read: Clock.currentTimeMillis.pipe(Effect.map((sampledAt) => resources({ sampledAt }))),
      pressure: Stream.empty,
      readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, unmeasured: [] }),
    }),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.succeed([provider]),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
  );
  const layerProjects = Layer.mergeAll(
    RuntimeLayer.layerProjectService.pipe(
      Layer.provide(ProjectEnrichmentService.layer),
      Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(WorkspacePaths.layer),
    ),
    ProjectCloneTracker.layer.pipe(
      Layer.provide(SourceControlRepositoryService.layer),
      Layer.provide(
        Layer.effect(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          SourceControlProviderRegistry.makeWithProviders([]),
        ).pipe(
          Layer.provide(ServerSourceControlHost.layer),
          Layer.provideMerge(VcsDriverRegistry.layer),
        ),
      ),
    ),
  );
  return EnvironmentRouter.layerWithOptions(
    arbiterStatusUrl === undefined ? {} : { arbiterStatusUrl },
  ).pipe(
    Layer.provideMerge(ArbiterAdmission.layer),
    Layer.provide(layerMachine),
    Layer.provideMerge(layerProjects),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-router-" })),
    Layer.provideMerge(
      layerLinkingEnvironment(
        here,
        undefined,
        undefined,
        ServerSettings.layerTest({ environmentTags: ["home-lab"] }),
      ),
    ),
  );
};

class RoutingApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.peerLinkRouting,
) {}

/** The route as a linked environment serves it: to a link's session, and to nobody else. */
const routingRoute = (state: PeerLinkRoutingState) =>
  HttpApiBuilder.layer(RoutingApi).pipe(
    Layer.provide(
      HttpApiBuilder.group(
        RoutingApi,
        "peerLinkRouting",
        Effect.fnUntraced(function* (handlers) {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          return handlers.handle("routingState", () =>
            HttpServerRequest.HttpServerRequest.pipe(
              Effect.flatMap((request) => auth.authenticateMcpClient(request, { renew: false })),
              Effect.tapError((cause) => Effect.logDebug("Refused a routing request", { cause })),
              Effect.mapError(
                () => new EnvironmentHttpUnauthorizedError({ message: "Not linked here." }),
              ),
              Effect.as(state),
            ),
          );
        }),
      ),
    ),
  );

/** A linked environment on a socket of its own. Without a route it is one from before routing. */
const serve = <E = never, R = never>(name: string, routes?: Layer.Layer<never, E, R>) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(descriptorOf(environmentId(name), name), Layer.empty, routes).pipe(
        Effect.provideContext(server),
      ),
    ),
  );

const createProject = Effect.fn(function* (id: string, workspaceRoot: string) {
  const projects = yield* ProjectService.ProjectService;
  const created = yield* projects.create({
    commandId: CommandId.make(`create:${id}`),
    projectId: ProjectId.make(id),
    title: id,
    workspaceRoot,
    createWorkspaceRootIfMissing: true,
  });
  return created.id;
});

it.effect("asks every linked environment, and one that fails only rules itself out", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const forge = yield* makeForge;
    const links = yield* PeerLinks.PeerLinks;
    const router = yield* EnvironmentRouter.EnvironmentRouter;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const projectId = yield* createProject("project:app", forge.laptopRepo);
    const box = yield* serve(
      "box",
      routingRoute(
        routingState("box", {
          resources: resources({ cpuUtilization: 0.1 }),
          projects: [{ projectId: projectOn("box"), repositoryKey: FORGE_REPOSITORY }],
        }),
      ),
    );
    const viewer = yield* serve("viewer", routingRoute(routingState("viewer")));
    const revoked = yield* serve("revoked", routingRoute(routingState("revoked")));
    const old = yield* serve("old");
    const stalled = yield* Queue.unbounded<void>();
    const wake = yield* Deferred.make<void>();
    const laptop = yield* serve(
      "laptop",
      HttpRouter.add(
        "GET",
        "/api/peer-link/routing-state",
        Queue.offer(stalled, undefined).pipe(
          Effect.andThen(Deferred.await(wake)),
          Effect.as(HttpServerResponse.empty({ status: 503 })),
        ),
      ),
    );
    // An unanswered request would hold its server open past the test.
    yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
    for (const peer of [box, revoked, old, laptop]) yield* linkTo(links, peer, "full-access");
    yield* linkTo(links, viewer, "read-only");
    for (const session of yield* revoked.linkedSessions) {
      yield* revoked.auth.revokeSession(session.sessionId);
    }

    const decision = yield* router.choose({
      projectId,
      providerDriver: driver,
      excludeEnvironmentIds: [environmentId("laptop")],
    });
    assert.deepEqual(rejectionsOf(decision), {
      here: [],
      box: [],
      viewer: ["link-read-only", "clone-needs-full-access"],
      revoked: ["link-refused"],
      old: ["routing-unsupported"],
      laptop: ["excluded"],
    });
    assert.deepEqual(decision.selected, {
      environmentId: environmentId("box"),
      projectId: projectOn("box"),
      needsClone: false,
      score: decision.candidates.find((entry) => entry.environmentId === environmentId("box"))!
        .score,
    });

    // The laptop accepts the question and never answers, which holds a choice up for this long and
    // no longer. The environments the request already rules out are not asked at all.
    const probes = Effect.all([Ref.get(box.probes), Ref.get(old.probes)]);
    const before = yield* probes;
    const choosing = yield* Effect.forkChild(
      router.choose({
        projectId,
        excludeEnvironmentIds: ["revoked", "viewer", "old"].map(environmentId),
        weights: { [environmentId("box")]: 0 },
      }),
    );
    yield* Queue.take(stalled);
    yield* TestClock.adjust(Duration.seconds(5));
    const staying = yield* Fiber.join(choosing);
    assert.equal(selectedName(staying), "here");
    assert.deepEqual(rejectionsOf(staying), {
      here: [],
      box: ["weight-zero"],
      viewer: ["excluded"],
      revoked: ["excluded"],
      old: ["excluded"],
      laptop: ["unreachable"],
    });
    assert.deepEqual(yield* probes, before);

    yield* arbiter.close(1);
    // Peers cannot read the thread this run refers to, so only this environment is left.
    const drained = yield* router.choose({
      projectId,
      referencedEnvironmentIds: [here.environmentId],
    });
    assert.isNull(drained.selected);
    assert.deepEqual(rejectionsOf(drained).here, ["draining"]);

    const missing = yield* router.choose({ projectId: projectOn("deleted") }).pipe(Effect.flip);
    assert.equal(missing._tag, "EnvironmentRouteProjectNotFoundError");
  }).pipe(Effect.scoped, Effect.provide(makeHere())),
);

it.effect("describes this environment as a linked one would route to it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const arbiterStatus = yield* serve(
      "arbiter",
      HttpRouter.add(
        "GET",
        "/v1/status",
        HttpServerResponse.json({
          state: "reclaiming",
          draining: true,
          accepting_turns: false,
          generation: 4,
        }),
      ),
    );
    const context = yield* Layer.build(makeHere(Effect.succeed(`${arbiterStatus.url}/v1/status`)));
    yield* Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      const router = yield* EnvironmentRouter.EnvironmentRouter;
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      const settings = yield* ServerSettings.ServerSettingsService;

      const root = yield* createProject("project:root", forge.laptopRepo);
      // Added through a link, while Git reports the repository's resolved root.
      const alias = path.join(forge.root, "alias");
      yield* fileSystem.symlink(forge.laptopRepo, alias);
      const app = yield* createProject("project:app", path.join(alias, "packages", "app"));
      yield* createProject("project:notes", path.join(forge.root, "notes"));
      yield* settings.updateSettings({
        projectSettingsOverrides: { [app]: { providerInstances: { [codex]: { enabled: false } } } },
      });

      // A clone the forge is still sending.
      yield* fileSystem.writeFileString(forge.hold, "");
      const cloning = path.join(forge.root, "cloning");
      yield* clones.start(
        {
          projectId: ProjectId.make("project:cloning"),
          title: "Cloning",
          createdAt: "2026-12-01T00:00:00.000Z",
          remoteUrl: forge.remoteUrl,
          destinationPath: cloning,
        },
        {
          createProject: (project) =>
            createProject(project.projectId, cloning).pipe(
              Effect.provideContext(context),
              Effect.orDie,
              Effect.asVoid,
            ),
          onCloned: () => Effect.void,
        },
      );

      const state = yield* router.localState;
      assert.deepEqual(
        {
          ...state,
          projects: state.projects.toSorted((a, b) => a.projectId.localeCompare(b.projectId)),
        },
        {
          environmentId: here.environmentId,
          observedAt: NOW,
          platform: here.platform,
          hostCapabilities: { gpu: ["cuda"], runtimes: ["docker"] },
          tags: ["home-lab"],
          // Only the poll says so. The fence itself is still open at 0.
          admission: { acceptingTurns: false, draining: true, generation: 0 },
          resources: resources(),
          providers: routingState("here").providers,
          projects: [
            {
              projectId: app,
              repositoryKey: FORGE_REPOSITORY,
              repositorySubdirectory: "packages/app",
              providerEnabledOverrides: { [codex]: false },
            },
            { projectId: ProjectId.make("project:notes"), repositoryKey: null },
            { projectId: root, repositoryKey: FORGE_REPOSITORY, repositorySubdirectory: "" },
          ],
        },
      );

      // The route itself: the same answer to a linked environment, and none to anyone else.
      const served = yield* serve(
        "served",
        HttpApiBuilder.layer(RoutingApi).pipe(
          Layer.provide(PeerHttp.layerRouting),
          Layer.provide(PeerClientPairing.layerIssuer),
          Layer.provide(HostCapabilities.layerTest({})),
          Layer.provide(Layer.succeedContext(context)),
        ),
      );
      const links = yield* PeerLinks.PeerLinks;
      yield* linkTo(links, served, "read-only");
      const link = yield* links.resolve(environmentId("served"));
      const ask = (headers: Record<string, string>) =>
        HttpClient.get(`${served.url}/api/peer-link/routing-state`, { headers });
      const answered = yield* ask({ authorization: `Bearer ${link.token}` });
      assert.equal(answered.status, 200);
      assert.equal(answered.headers["cache-control"], "no-store");
      assert.equal(yield* answered.text, yield* encodeRoutingState(yield* router.localState));
      const phone = yield* served.auth.issueSession({ label: "Phone" });
      const refusals = [
        [{}, 401],
        [{ authorization: `Bearer ${phone.token}` }, 401],
        [{ authorization: `Bearer ${link.token}`, origin: "https://example.com" }, 403],
      ] as const;
      for (const [headers, status] of refusals) {
        assert.equal((yield* ask(headers)).status, status);
      }
      yield* clones.discard(ProjectId.make("project:cloning"));
    }).pipe(Effect.provideContext(context), Effect.provide(FetchHttpClient.layer));
  }).pipe(Effect.scoped),
);
