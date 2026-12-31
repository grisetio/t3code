import type { ElevationCheck, ElevationStatus } from "@t3tools/contracts/elevation";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deviceApprovalCheckPaths,
  deviceApprovalFailingChecks,
  deviceApprovalHandoff,
  deviceApprovalSetupChanges,
  deviceApprovalState,
  deviceApprovalSyncedPasskeysChange,
  deviceApprovalTurnOff,
  pickDeviceApprovalFixProject,
  planDeviceApprovalFix,
} from "./elevationFix.ts";

const KEY_A = "AAAAAAAAAAAAAAAAAAAAAA";
const KEY_B = "BBBBBBBBBBBBBBBBBBBBBB";

const device = (keyId: string) => ({
  keyId,
  label: "Pixel",
  securityLevel: "strongbox" as const,
  enrolledAt: DateTime.makeUnsafe(0),
  lastUsedAt: null,
});

const check = (id: string, ok: boolean, extra: Partial<ElevationCheck> = {}): ElevationCheck => ({
  id,
  ok,
  message: ok ? `${id} ok` : `${id} failing`,
  ...extra,
});

const status = (overrides: Partial<ElevationStatus> = {}): ElevationStatus => ({
  user: "kim",
  supported: true,
  ready: true,
  ownsApprovals: true,
  setupOutsideT3: false,
  helperInstalled: true,
  checks: [check("pam:sudo_local", true), check("config", true), check("devices", true)],
  plannedChanges: [],
  devices: [device(KEY_A)],
  ...overrides,
});

describe("deviceApprovalState", () => {
  it("is off until anything is installed", () => {
    expect(deviceApprovalState(status({ ownsApprovals: false, devices: [] }), null)).toBe("off");
  });

  it("needs fixing when this phone's key is gone even though another phone keeps it ready", () => {
    const current = status({ devices: [device(KEY_B)] });
    expect(deviceApprovalState(current, { keyId: KEY_B })).toBe("on");
    expect(deviceApprovalState(current, { keyId: KEY_A })).toBe("needs_fixing");
    // A phone that was never set up here doesn't make a working machine look broken.
    expect(deviceApprovalState(current, { keyId: null })).toBe("on");
  });
});

describe("planDeviceApprovalFix", () => {
  it("re-adds this phone's key with enroll when that's all that's wrong", () => {
    const current = status({ devices: [device(KEY_B)] });
    expect(planDeviceApprovalFix(current, { keyId: KEY_A }, { canRepair: true })).toEqual({
      kind: "repair",
      install: false,
      enroll: true,
      agentAfter: false,
    });
  });

  it("repairs a missing PAM line T3 wrote with install, which also adds the key", () => {
    const current = status({
      ready: false,
      checks: [check("pam:sudo_local", false), check("devices", false)],
      devices: [],
    });
    expect(planDeviceApprovalFix(current, { keyId: KEY_A }, { canRepair: true })).toEqual({
      kind: "repair",
      install: true,
      enroll: false,
      agentAfter: false,
    });
  });

  it("follows the server's fixBy, so a Nix-managed PAM line goes to an agent", () => {
    const current = status({
      ready: false,
      checks: [check("pam:sudo_local", false, { fixBy: "agent" })],
    });
    expect(planDeviceApprovalFix(current, { keyId: KEY_A }, { canRepair: true })).toEqual({
      kind: "agent",
    });
  });

  it("repairs the key first and continues into an agent for the rest", () => {
    const current = status({
      ready: false,
      checks: [check("pam:sudo_local", false, { fixBy: "agent" })],
      devices: [device(KEY_B)],
    });
    expect(planDeviceApprovalFix(current, { keyId: KEY_A }, { canRepair: true })).toEqual({
      kind: "repair",
      install: false,
      enroll: true,
      agentAfter: true,
    });
  });

  it("hands parts set up outside T3 to an agent when the server doesn't say", () => {
    const current = status({
      ready: false,
      setupOutsideT3: true,
      checks: [check("pam:sudo_local", false)],
    });
    expect(planDeviceApprovalFix(current, null, { canRepair: true })).toEqual({ kind: "agent" });
  });

  it("points a client that can't create keys at the phone for T3's own repairs", () => {
    const current = status({ ready: false, checks: [check("devices", false)], devices: [] });
    expect(planDeviceApprovalFix(current, null, { canRepair: false })).toEqual({ kind: "phone" });
    const mixed = status({
      ready: false,
      checks: [check("devices", false), check("pam:sudo_local", false, { fixBy: "agent" })],
      devices: [],
    });
    expect(planDeviceApprovalFix(mixed, null, { canRepair: false })).toEqual({ kind: "agent" });
  });
});

describe("pickDeviceApprovalFixProject", () => {
  const projects = [
    { id: "home", environmentId: "env", workspaceRoot: "/Users/kim" },
    { id: "nix", environmentId: "env", workspaceRoot: "/Users/kim/nix-hosts" },
    { id: "other-env", environmentId: "env2", workspaceRoot: "/Users/kim/nix-hosts" },
  ];

  it("picks the innermost project on the machine that holds a failing path", () => {
    const paths = deviceApprovalCheckPaths([
      check("pam:sudo_local", false, {
        message:
          "PAM line missing in /etc/pam.d/sudo_local (from /Users/kim/nix-hosts/modules/sudo.nix).",
      }),
    ]);
    expect(paths).toEqual(["/etc/pam.d/sudo_local", "/Users/kim/nix-hosts/modules/sudo.nix"]);
    expect(pickDeviceApprovalFixProject(projects, "env", paths)?.id).toBe("nix");
  });

  it("finds none when no project holds the paths", () => {
    expect(pickDeviceApprovalFixProject(projects, "env", ["/etc/pam.d/sudo_local"])).toBeNull();
    expect(pickDeviceApprovalFixProject(projects, "env", ["/Users/kimberly/x"])).toBeNull();
  });
});

describe("deviceApprovalHandoff", () => {
  it("keeps the draft short and puts the checks and T3's repair attempt in the diagnosis", () => {
    const current = status({
      ready: false,
      checks: [
        check("pam:sudo_local", false, {
          message: "PAM line in /etc/pam.d/sudo_local isn't first or has the wrong control",
          fixBy: "t3",
        }),
        check("config", true, {
          message: "/etc/t3-elevation/users/kim.toml points at this server",
        }),
      ],
    });
    const { draft, diagnosis } = deviceApprovalHandoff({
      purpose: "fix",
      machine: "Mac mini",
      status: current,
      failing: deviceApprovalFailingChecks(current, null),
      repair: { ran: ["install"], error: null },
      projectOwnsConfig: false,
    });
    expect(draft).toBe(
      "Device approval on Mac mini needs fixing: agents' sudo asks for the password again. T3 tried to repair it, but the checks still fail. Find the cause and fix it.",
    );
    expect(diagnosis).toContain("Machine: Mac mini (user kim)");
    expect(diagnosis).toContain(
      "- PAM line in /etc/pam.d/sudo_local isn't first or has the wrong control [pam:sudo_local, fix by t3]",
    );
    expect(diagnosis).toContain("- /etc/t3-elevation/users/kim.toml points at this server");
    expect(diagnosis).toContain(
      "T3's repair attempt: ran t3-elevation install; the re-check still fails.",
    );
  });
});

describe("deviceApprovalTurnOff", () => {
  it("uninstalls what T3 installed and hands a setup from elsewhere to an agent", () => {
    expect(deviceApprovalTurnOff(status())).toBe("uninstall");
    expect(deviceApprovalTurnOff(status({ setupOutsideT3: true }))).toBe("agent");
    expect(deviceApprovalTurnOff(status({ ownsApprovals: false, devices: [] }))).toBeNull();
  });

  it("uninstalls only when the server says T3 installed it", () => {
    expect(deviceApprovalTurnOff(status({ installedByT3: true }))).toBe("uninstall");
    expect(deviceApprovalTurnOff(status({ installedByT3: false }))).toBe("agent");
    expect(deviceApprovalTurnOff(status({ installedByT3: true, helperInstalled: false }))).toBe(
      "agent",
    );
  });
});

describe("deviceApprovalSyncedPasskeysChange", () => {
  it("lets the helper change a config T3 installed and hands any other to an agent", () => {
    expect(deviceApprovalSyncedPasskeysChange(status({ allowSyncedPasskeys: false }))).toBe(
      "helper",
    );
    expect(
      deviceApprovalSyncedPasskeysChange(
        status({ allowSyncedPasskeys: true, setupOutsideT3: true }),
      ),
    ).toBe("agent");
    // Older servers don't send the setting, and can't change it.
    expect(deviceApprovalSyncedPasskeysChange(status())).toBeNull();
  });

  it("asks an agent to change the setting where the config comes from", () => {
    const { draft } = deviceApprovalHandoff({
      purpose: "allow_synced_passkeys",
      machine: "Mac mini",
      status: status({ allowSyncedPasskeys: false, setupOutsideT3: true }),
      failing: [],
      repair: null,
      projectOwnsConfig: false,
    });
    expect(draft).toBe(
      "Set allow_synced_passkeys = true in /etc/t3-elevation/users/kim.toml on Mac mini, so passkeys saved in a password manager can approve agents' sudo. The file comes from config outside T3; change it there rather than editing the machine directly.",
    );
  });
});

describe("deviceApprovalSetupChanges", () => {
  it("lists the files setup writes, leaving out folders that only hold them", () => {
    expect(
      deviceApprovalSetupChanges([
        { path: "/etc/t3-elevation", summary: "create directory" },
        { path: "/etc/t3-elevation/keys/alice", summary: "create directory" },
        { path: "/etc/t3-elevation/users", summary: "create directory" },
        { path: "/etc/t3-elevation/users/alice.toml", summary: "create device approval config" },
        { path: "/etc/pam.d/sudo_local", summary: "can't change: already exists and differs" },
      ]),
    ).toEqual([
      { path: "/etc/t3-elevation/keys/alice", summary: "Create directory", blocked: false },
      {
        path: "/etc/t3-elevation/users/alice.toml",
        summary: "Create device approval config",
        blocked: false,
      },
      { path: "/etc/pam.d/sudo_local", summary: "Already exists and differs", blocked: true },
    ]);
  });
});
