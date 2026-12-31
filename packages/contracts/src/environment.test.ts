import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ExecutionEnvironmentDescriptor,
  HostCapabilities,
  parseEnvironmentTagInput,
} from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeHostCapabilities = Schema.decodeUnknownSync(HostCapabilities);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "t3-launcher", launcher: "/opt/bin/t3", baseDir: "/data/t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "t3-launcher", launcher: "t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });
});

describe("HostCapabilities", () => {
  it("drops values a newer server adds instead of failing the config", () => {
    expect(
      decodeHostCapabilities({
        guiSession: true,
        gpu: ["cuda", "future-gpu"],
        runtimes: ["docker", "future-runtime"],
        deviceApproval: "future-state",
      }),
    ).toEqual({ guiSession: true, gpu: ["cuda"], runtimes: ["docker"] });
  });
});

describe("parseEnvironmentTagInput", () => {
  it("keeps valid tags once, in order, and reports the rest", () => {
    expect(parseEnvironmentTagInput(" GPU, home-lab  gpu,-bad,ok.1 ")).toEqual({
      tags: ["gpu", "home-lab", "ok.1"],
      invalid: ["-bad"],
    });
  });
});
