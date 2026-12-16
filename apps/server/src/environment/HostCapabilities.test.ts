import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import * as HostCapabilities from "./HostCapabilities.ts";

const HOME = "/home/alice-secret-name";

/** A host where only `present` paths exist and commands answer from `outputs`. */
const probesFor = (
  overrides: Partial<HostCapabilities.HostProbes> & {
    readonly present?: ReadonlyArray<string>;
    readonly outputs?: Readonly<Record<string, string>>;
    readonly onPathCommands?: ReadonlyArray<string>;
  },
): HostCapabilities.HostProbes => {
  const present = new Set(overrides.present ?? []);
  return {
    platform: "linux",
    arch: "x64",
    kernelRelease: "6.8.0-generic",
    env: {},
    home: HOME,
    exists: (path) => Effect.succeed(present.has(path)),
    readWritable: (path) => Effect.succeed(present.has(path)),
    listDirectory: () => Effect.succeed([]),
    run: (command) => Effect.succeed(overrides.outputs?.[command] ?? null),
    onPath: (command) => Effect.succeed(overrides.onPathCommands?.includes(command) === true),
    deviceApproval: Effect.succeed("uninstalled"),
    ...overrides,
  };
};

it.effect("reads a Linux workstation's devices, sockets and session", () =>
  Effect.gen(function* () {
    const found = yield* HostCapabilities.detect(
      probesFor({
        env: { XDG_RUNTIME_DIR: "/run/user/1000" },
        listDirectory: (path) =>
          Effect.succeed(path === "/run/user/1000" ? ["wayland-0.lock", "wayland-0", "bus"] : []),
        present: [
          "/dev/kvm",
          "/dev/nvidiactl",
          "/dev/dri/renderD128",
          "/run/user/1000/podman/podman.sock",
          "/run/systemd/system",
          `${HOME}/.colima/default/docker.sock`,
        ],
        onPathCommands: ["nix", "limactl"],
        deviceApproval: Effect.succeed("enrolled"),
      }),
    );
    expect(found).toEqual({
      guiSession: true,
      virtualization: ["kvm"],
      gpu: ["cuda", "vulkan"],
      deviceApproval: "enrolled",
      runtimes: ["nix", "podman", "colima", "lima", "systemd"],
    });
  }),
);

it.effect("says a headless Linux server has no session, and names WSL2 but not WSL1", () =>
  Effect.gen(function* () {
    const headless = yield* HostCapabilities.detect(
      probesFor({ env: { DOCKER_HOST: "unix:///srv/docker.sock" }, present: ["/srv/docker.sock"] }),
    );
    expect(headless).toEqual({
      guiSession: false,
      virtualization: [],
      gpu: [],
      deviceApproval: "uninstalled",
      runtimes: ["docker"],
    });
    const wsl2 = yield* HostCapabilities.detect(
      probesFor({ kernelRelease: "5.15.153.1-microsoft-standard-WSL2" }),
    );
    expect(wsl2.virtualization).toEqual(["wsl2"]);
    const wsl1 = yield* HostCapabilities.detect(
      probesFor({ kernelRelease: "4.4.0-19041-Microsoft" }),
    );
    expect(wsl1.virtualization).toEqual([]);
  }),
);

it.effect("reads a Mac from launchctl and sysctl, and leaves out what they do not answer", () =>
  Effect.gen(function* () {
    const signedIn = yield* HostCapabilities.detect(
      probesFor({
        platform: "darwin",
        arch: "arm64",
        outputs: { "/bin/launchctl": "Aqua", "/usr/sbin/sysctl": "1" },
        present: [`${HOME}/.orbstack/run/docker.sock`],
        deviceApproval: Effect.succeed("installed"),
      }),
    );
    expect(signedIn).toEqual({
      guiSession: true,
      virtualization: ["apple-virtualization"],
      gpu: ["apple-silicon", "metal"],
      deviceApproval: "installed",
      runtimes: ["orbstack"],
    });
    const overSsh = yield* HostCapabilities.detect(
      probesFor({ platform: "darwin", arch: "x64", outputs: { "/bin/launchctl": "Background" } }),
    );
    expect(overSsh).toEqual({
      guiSession: false,
      gpu: ["metal"],
      deviceApproval: "uninstalled",
      runtimes: [],
    });
    const unknownManager = yield* HostCapabilities.detect(
      probesFor({ platform: "darwin", outputs: { "/bin/launchctl": "Something" } }),
    );
    expect(unknownManager.guiSession).toBeUndefined();
  }),
);

it.effect("claims on Windows only what its session says", () =>
  Effect.gen(function* () {
    const console = yield* HostCapabilities.detect(
      probesFor({
        platform: "win32",
        env: { SESSIONNAME: "Console" },
        onPathCommands: ["docker"],
        deviceApproval: Effect.succeed("unavailable"),
      }),
    );
    expect(console).toEqual({
      guiSession: true,
      deviceApproval: "unavailable",
      runtimes: ["docker"],
    });
    const service = yield* HostCapabilities.detect(
      probesFor({ platform: "win32", env: { SESSIONNAME: "Services" } }),
    );
    expect(service.guiSession).toBeUndefined();
  }),
);

/** The live layer on a Mac whose `launchctl` answers only when `release` does. */
const layerBlockedMac = (release: Deferred.Deferred<void>, started: Deferred.Deferred<void>) =>
  HostCapabilities.layer.pipe(
    Layer.provide(
      Layer.succeed(
        ProcessRunner.ProcessRunner,
        ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                stdout: input.command === "/bin/launchctl" ? "Aqua\n" : `${HOME}\n`,
                stderr: "",
                code: 0 as never,
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              }),
            ),
        }),
      ),
    ),
    Layer.provide(
      FileSystem.layerNoop({
        exists: (path) => Effect.succeed(path === `${HOME}/.colima/default/docker.sock`),
      }),
    ),
    Layer.provide(Path.layer),
    Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
    Layer.provide(Layer.succeed(HostProcess.Architecture, "arm64")),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, HOME)),
    // No user, so device approval reads nothing from this machine.
    Layer.provide(Layer.succeed(HostProcess.Username, null)),
    Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "" })),
  );

it.effect("warms up in the background, so a snapshot never waits on a slow probe", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const context = yield* Layer.build(layerBlockedMac(release, started));
    const service = Context.get(context, HostCapabilities.HostCapabilities);

    // Building the layer started detection, which now waits on launchctl.
    yield* Deferred.await(started);
    expect(yield* service.peek).toEqual(Option.none());

    yield* Deferred.succeed(release, undefined);
    const found = yield* service.get;
    expect(found).toMatchObject({ guiSession: true, gpu: ["apple-silicon", "metal"] });
    expect(found.runtimes).toEqual(["colima"]);
    expect(yield* service.peek).toEqual(Option.some(found));
    // Only capability words leave the probes: never the home folder a command echoed.
    expect(JSON.stringify(found)).not.toContain(HOME);
  }).pipe(Effect.scoped),
);
