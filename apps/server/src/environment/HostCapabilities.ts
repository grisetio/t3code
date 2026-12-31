import { ELEVATION_HELPER_INSTALL_PATH } from "@t3tools/contracts/elevation";
import type { HostCapabilities as HostCapabilitiesValue } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import { isTrustedHelper, readEnrolledKeys, readUserConfig } from "../elevation/hostState.ts";
import { elevationKeyUser } from "../elevation/ElevationService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeStaleWhileRevalidate } from "./staleWhileRevalidate.ts";

const CACHE_TTL = "5 minutes";
const COMMAND_TIMEOUT = "500 millis";

type Gpu = NonNullable<HostCapabilitiesValue["gpu"]>[number];
type Runtime = NonNullable<HostCapabilitiesValue["runtimes"]>[number];
type Virtualization = NonNullable<HostCapabilitiesValue["virtualization"]>[number];
type DeviceApproval = NonNullable<HostCapabilitiesValue["deviceApproval"]>;

/**
 * What detection may ask of the host. Every answer is a yes, a no, or a short fixed word; nothing
 * read here (paths, names, output) leaves this module except as a capability literal.
 */
export interface HostProbes {
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly kernelRelease: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly exists: (path: string) => Effect.Effect<boolean>;
  /** Whether this user may open `path` for reading and writing, as `/dev/kvm` needs. */
  readonly readWritable: (path: string) => Effect.Effect<boolean>;
  readonly listDirectory: (path: string) => Effect.Effect<ReadonlyArray<string>>;
  /** A fixed command's trimmed stdout, or null when it fails, exits nonzero or runs long. */
  readonly run: (command: string, args: ReadonlyArray<string>) => Effect.Effect<string | null>;
  readonly onPath: (command: string) => Effect.Effect<boolean>;
  readonly deviceApproval: Effect.Effect<DeviceApproval>;
}

const anyOf = (checks: ReadonlyArray<Effect.Effect<boolean>>) =>
  Effect.all(checks, { concurrency: "unbounded" }).pipe(
    Effect.map((results) => results.includes(true)),
  );

const detectGuiSession = Effect.fnUntraced(function* (probes: HostProbes) {
  switch (probes.platform) {
    case "darwin": {
      const manager = yield* probes.run("/bin/launchctl", ["managername"]);
      if (manager === "Aqua") return true;
      if (manager === "Background" || manager === "StandardIO" || manager === "LoginWindow") {
        return false;
      }
      return undefined;
    }
    case "linux": {
      if (probes.env.DISPLAY || probes.env.WAYLAND_DISPLAY) return true;
      // A service started outside the session lacks its variables but shares its runtime dir.
      const runtimeDir = probes.env.XDG_RUNTIME_DIR;
      if (!runtimeDir) return false;
      const names = yield* probes.listDirectory(runtimeDir);
      return names.some((name) => name.startsWith("wayland-") && !name.endsWith(".lock"));
    }
    case "win32": {
      const session = probes.env.SESSIONNAME ?? "";
      if (session.startsWith("Console") || session.startsWith("RDP-") || probes.env.WT_SESSION) {
        return true;
      }
      return undefined;
    }
    default:
      return undefined;
  }
});

const detectVirtualization = Effect.fnUntraced(function* (probes: HostProbes) {
  switch (probes.platform) {
    case "linux": {
      const found: Array<Virtualization> = [];
      if (yield* probes.readWritable("/dev/kvm")) found.push("kvm");
      // WSL1 also names Microsoft in its release but runs no VM; WSL2's kernel says so.
      if (/microsoft-standard|wsl2/i.test(probes.kernelRelease)) found.push("wsl2");
      return found;
    }
    case "darwin": {
      const support = yield* probes.run("/usr/sbin/sysctl", ["-n", "kern.hv_support"]);
      if (support === null) return undefined;
      return support === "1" ? (["apple-virtualization"] as const) : [];
    }
    default:
      return undefined;
  }
});

const detectGpu = Effect.fnUntraced(function* (probes: HostProbes) {
  switch (probes.platform) {
    case "darwin":
      return probes.arch === "arm64" ? (["apple-silicon", "metal"] as const) : (["metal"] as const);
    case "linux": {
      const [cuda, rocm, vulkan] = yield* Effect.all(
        [
          anyOf([probes.exists("/dev/nvidia0"), probes.exists("/dev/nvidiactl")]),
          probes.exists("/dev/kfd"),
          probes.exists("/dev/dri/renderD128"),
        ],
        { concurrency: "unbounded" },
      );
      const found: Array<Gpu> = [];
      if (cuda) found.push("cuda");
      if (rocm) found.push("rocm");
      if (vulkan) found.push("vulkan");
      return found;
    }
    default:
      return undefined;
  }
});

const detectRuntimes = Effect.fnUntraced(function* (probes: HostProbes) {
  const { env, home, platform } = probes;
  const unixSocket = (value: string | undefined) =>
    value?.startsWith("unix://")
      ? probes.exists(value.slice("unix://".length))
      : Effect.succeed(false);
  const checks: ReadonlyArray<readonly [Runtime, ReadonlyArray<Effect.Effect<boolean>>]> = [
    ["nix", [probes.exists("/nix/var/nix/daemon-socket/socket"), probes.onPath("nix")]],
    [
      "docker",
      [probes.exists("/var/run/docker.sock"), unixSocket(env.DOCKER_HOST), probes.onPath("docker")],
    ],
    [
      "podman",
      [
        env.XDG_RUNTIME_DIR
          ? probes.exists(`${env.XDG_RUNTIME_DIR}/podman/podman.sock`)
          : Effect.succeed(false),
        probes.exists("/run/podman/podman.sock"),
        probes.onPath("podman"),
      ],
    ],
    ["colima", [probes.exists(`${home}/.colima/default/docker.sock`), probes.onPath("colima")]],
    ["orbstack", [probes.exists(`${home}/.orbstack/run/docker.sock`), probes.onPath("orbctl")]],
    ["lima", [probes.onPath("limactl")]],
    ["systemd", platform === "linux" ? [probes.exists("/run/systemd/system")] : []],
  ];
  const present = yield* Effect.forEach(checks, ([, found]) => anyOf(found), {
    concurrency: "unbounded",
  });
  return checks.flatMap(([runtime], index) => (present[index] ? [runtime] : []));
});

/** Detects what the host can do. Each probe is read-only and bounded; one it cannot settle is left out. */
export const detect = Effect.fn("HostCapabilities.detect")(function* (probes: HostProbes) {
  const { guiSession, virtualization, gpu, deviceApproval, runtimes } = yield* Effect.all(
    {
      guiSession: detectGuiSession(probes),
      virtualization: detectVirtualization(probes),
      gpu: detectGpu(probes),
      deviceApproval: probes.deviceApproval,
      runtimes: detectRuntimes(probes),
    },
    { concurrency: "unbounded" },
  );
  return {
    ...(guiSession === undefined ? {} : { guiSession }),
    ...(virtualization === undefined ? {} : { virtualization }),
    ...(gpu === undefined ? {} : { gpu }),
    deviceApproval,
    runtimes,
  } satisfies HostCapabilitiesValue;
});

export class HostCapabilities extends Context.Service<
  HostCapabilities,
  {
    /** The last capabilities detected, without waiting; none until the first detection ends. */
    readonly peek: Effect.Effect<Option.Option<HostCapabilitiesValue>>;
    /** Waits for the first detection, or for a refresh once the last one is old. */
    readonly get: Effect.Effect<HostCapabilitiesValue>;
  }
>()("t3/environment/HostCapabilities") {}

/** The host's own probes, as unprivileged reads and short fixed commands. */
const liveProbes = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const username = yield* HostProcess.Username;
  const hostPaths = {
    etcDir: "/etc/t3-elevation",
    pamDir: "/etc/pam.d",
    helperPath: ELEVATION_HELPER_INSTALL_PATH,
    helperRoot: "/",
    rootUid: 0,
    platform,
  };
  const deviceApproval: Effect.Effect<DeviceApproval> = Effect.gen(function* () {
    if ((platform !== "darwin" && platform !== "linux") || username === null) return "unavailable";
    const user = elevationKeyUser({ env, username });
    const [helper, config] = yield* Effect.all(
      [isTrustedHelper(hostPaths), readUserConfig(hostPaths, user)],
      { concurrency: "unbounded" },
    );
    if (!helper && config?.enabled !== true) return "uninstalled";
    return (yield* readEnrolledKeys(hostPaths, user)).length > 0 ? "enrolled" : "installed";
  });
  return {
    platform,
    arch: yield* HostProcess.Architecture,
    kernelRelease: yield* HostProcess.KernelRelease,
    env,
    home: yield* HostProcess.HomeDirectory,
    exists: (target) => fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)),
    readWritable: (target) =>
      fileSystem.access(target, { readable: true, writable: true }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ),
    listDirectory: (target) =>
      fileSystem.readDirectory(target).pipe(Effect.orElseSucceed(() => [])),
    run: (command, args) =>
      processRunner
        .run({
          command,
          args,
          timeout: COMMAND_TIMEOUT,
          maxOutputBytes: 256,
          outputMode: "truncate",
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.map((output) =>
            output.code === 0 && !output.timedOut ? output.stdout.trim() : null,
          ),
          Effect.orElseSucceed(() => null),
        ),
    onPath: (command) =>
      resolveCommandPath(command, { env }).pipe(
        Effect.map((resolved) => resolved !== null),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    deviceApproval,
  } satisfies HostProbes;
});

const make = Effect.gen(function* () {
  const probes = yield* liveProbes;
  const latest = yield* Ref.make(Option.none<HostCapabilitiesValue>());
  const cache = yield* makeStaleWhileRevalidate(
    detect(probes).pipe(Effect.tap((found) => Ref.set(latest, Option.some(found)))),
    CACHE_TTL,
  );
  const scope = yield* Effect.scope;
  // Reading starts the first detection or a due refresh; nobody waits on it here.
  const revalidate = cache.read.pipe(Effect.forkIn(scope), Effect.asVoid);
  yield* revalidate;
  return HostCapabilities.of({
    peek: Ref.get(latest).pipe(Effect.tap(() => revalidate)),
    get: cache.settled,
  });
});

export const layer = Layer.effect(HostCapabilities, make);

export const layerTest = (value: HostCapabilitiesValue) =>
  Layer.succeed(
    HostCapabilities,
    HostCapabilities.of({ peek: Effect.succeedSome(value), get: Effect.succeed(value) }),
  );
