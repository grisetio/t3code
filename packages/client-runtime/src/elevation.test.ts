import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Base64Url from "effect/encoding/Base64Url";

import capabilityVectorsJson from "../../contracts/test-vectors/capability-approval.json" with { type: "json" };

import {
  decodeElevationItemPayload,
  decodeElevationRequestPayload,
  elevationAgent,
  elevationCapabilityDisplay,
  elevationCapabilityFacts,
  elevationLeaseDuration,
  elevationCommandRows,
  elevationFailureMessage,
  elevationHeadline,
  elevationPasswordWords,
  elevationHiddenTitle,
  elevationNoticeText,
  elevationRequestSource,
  elevationSeriesLine,
  elevationRequestFacts,
  elevationApproverDescription,
  elevationDeviceBlockedReason,
  elevationEndedLine,
  elevationResolvedSummary,
  elevationItemDisplay,
  elevationItemSummary,
  elevationRequestFallbackView,
  elevationRequestStatusView,
  uniqueElevationApproverLabel,
  elevationSudoApproval,
} from "./elevation.ts";
import { ElevationError } from "@t3tools/contracts/elevation";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

const NEW_DEVICE_SPKI =
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEUadYCDOJjqGxg8vXNQpAmQeMbvHB4Y6XDNdoMDXyXn0BEFInErC1p8_wgWhUhphKlOaDHtrEbnNg-p2DSnqBoQ";

function encodePayload(command: {
  readonly argv: readonly string[];
  readonly resolvedPath: string | null;
  readonly warnings: ReadonlyArray<{ readonly code: string; readonly arg?: number }>;
}): string {
  const payload = {
    v: 1,
    kind: "sudo",
    nonce: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
    issuedAt: 1793318400,
    expiresAt: 1793318500,
    host: { name: "mac‮book", machineId: "PrG9Q5lH63YpmOVmzMLgmceREYsvQFecxPfaK1Bht_k" },
    user: "kgriset",
    uid: 501,
    runAs: "root",
    runAsGroup: null,
    argv: ["sudo", ...command.argv],
    command,
    cwd: "/tmp/x\ny",
    service: "sudo",
    keyIds: ["doBaY6aYDBgHVCShPzJ3LQ"],
  };
  return Base64Url.encode(new TextEncoder().encode(JSON.stringify(payload)));
}

describe("decodeElevationRequestPayload", () => {
  it("shows every payload string escaped and warnings tied to the argument they name", () => {
    const decoded = Result.getOrThrow(
      decodeElevationRequestPayload(
        encodePayload({
          argv: ["python3", "x​.py"],
          resolvedPath: "/Users/kgriset/.local/bin/python3",
          warnings: [{ code: "user_writable_argument", arg: 1 }, { code: "some_future_warning" }],
        }),
      ),
    );
    if (decoded.view.kind !== "sudo") throw new Error("Not a sudo");
    expect(decoded.view.host).toBe("mac\\u{202E}book");
    expect(decoded.view.cwd).toBe("/tmp/x\\ny");
    expect(decoded.view.commandArgv).toEqual(["python3", "x\\u{200B}.py"]);
    expect(decoded.view.warnings.map((warning) => warning.message)).toEqual([
      "x\\u{200B}.py is a file you can write, so anything running as you could change it.",
      "Warning: some_future_warning",
    ]);
    expect(decoded.view.enroll).toBeNull();
  });

  it("recognizes the helper's enroll command so the prompt can say Add device", () => {
    const decoded = Result.getOrThrow(
      decodeElevationRequestPayload(
        encodePayload({
          argv: [
            "/usr/local/lib/t3-elevation/t3-elevation",
            "enroll",
            "--user",
            "kgriset",
            "--label",
            "Pixel‮",
            "--public-key",
            NEW_DEVICE_SPKI,
            "--challenge",
            "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
            "--allow-dev-attestation",
          ],
          resolvedPath: "/usr/local/lib/t3-elevation/t3-elevation",
          warnings: [],
        }),
      ),
    );
    expect(decoded.view.enroll?.label).toBe("Pixel\\u{202E}");
    expect(decoded.view.enroll?.allowDevAttestation).toBe(true);
    expect(decoded.view.warnings.map((warning) => warning.message)).toEqual([
      "Accepts debug builds of the T3 app.",
    ]);
    expect(Base64Url.encode(decoded.view.enroll!.publicKey)).toBe(NEW_DEVICE_SPKI);
  });

  it("flags --allow-test-attestation in the enroll argv when the module doesn't", () => {
    const decoded = Result.getOrThrow(
      decodeElevationRequestPayload(
        encodePayload({
          argv: [
            "/usr/local/lib/t3-elevation/t3-elevation",
            "enroll",
            "--user",
            "kgriset",
            "--label",
            "Pixel",
            "--public-key",
            NEW_DEVICE_SPKI,
            "--challenge",
            "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
            "--allow-test-attestation",
          ],
          resolvedPath: "/usr/local/lib/t3-elevation/t3-elevation",
          warnings: [],
        }),
      ),
    );
    expect(decoded.view.enroll?.allowTestAttestation).toBe(true);
    expect(decoded.view.warnings.map((warning) => warning.message)).toEqual([
      "Accepts emulators and test keys.",
    ]);
  });

  it("names attestation shortcuts once, whether the module or the enroll argv flags them", () => {
    const decoded = Result.getOrThrow(
      decodeElevationRequestPayload(
        encodePayload({
          argv: [
            "/usr/local/lib/t3-elevation/t3-elevation",
            "enroll",
            "--user",
            "kgriset",
            "--label",
            "Pixel",
            "--public-key",
            NEW_DEVICE_SPKI,
            "--challenge",
            "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
            "--allow-dev-attestation",
          ],
          resolvedPath: "/usr/local/lib/t3-elevation/t3-elevation",
          warnings: [{ code: "dev_attestation" }, { code: "test_attestation" }],
        }),
      ),
    );
    expect(decoded.view.warnings.map((warning) => warning.message)).toEqual([
      "Accepts debug builds of the T3 app.",
      "Accepts emulators and test keys.",
    ]);
  });

  it("names the unresolved program and attestation warnings that carry an argument index", () => {
    const decoded = Result.getOrThrow(
      decodeElevationRequestPayload(
        encodePayload({
          argv: [
            "/usr/local/lib/t3-elevation/t3-elevation",
            "enroll",
            "--user",
            "kgriset",
            "--label",
            "Pixel",
            "--public-key",
            NEW_DEVICE_SPKI,
            "--challenge",
            "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
            "--allow-dev-attestation",
          ],
          resolvedPath: null,
          warnings: [{ code: "unresolved_program" }, { code: "dev_attestation", arg: 10 }],
        }),
      ),
    );
    expect(decoded.view.warnings.map((warning) => warning.message)).toEqual([
      "Couldn't determine which program sudo will run.",
      "Accepts debug builds of the T3 app.",
    ]);
  });

  it("names the working directory and environment warnings", () => {
    const decoded = Result.getOrThrow(
      decodeElevationRequestPayload(
        encodePayload({
          argv: ["git", "clean", "-fdx"],
          resolvedPath: "/usr/bin/git",
          warnings: [{ code: "user_writable_cwd" }, { code: "user_environment" }],
        }),
      ),
    );
    expect(decoded.view.warnings.map((warning) => warning.message)).toEqual([
      "You can write to the working directory, so anything running as you could change what the command reads from it.",
      "sudo passes some of your environment variables to the command, so they could point it at your files.",
    ]);
  });

  it("refuses bytes that are not a strict payload", () => {
    expect(decodeElevationRequestPayload("not base64url!")).toEqual(Result.fail("invalid_json"));
    expect(
      decodeElevationRequestPayload(
        Base64Url.encode(new TextEncoder().encode(JSON.stringify({ v: 1, kind: "ssh" }))),
      ),
    ).toEqual(Result.fail("unknown_kind"));
  });
});

describe("capability requests", () => {
  const [basic, hostile] = capabilityVectorsJson.payloads;

  it("renders every field from the signed payload, escaped", () => {
    const decoded = Result.getOrThrow(decodeElevationRequestPayload(hostile!.payload));
    expect(decoded.view).toEqual({
      kind: "capability",
      host: "macbook-pro",
      user: "kgriset",
      callerUid: 502,
      sessionId: "thread-\\u{202E}evil",
      id: "github.app.token",
      verb: "exec_env",
      target: "gh\\nrepo",
      methods: [],
      leaseTtlSecs: 60,
      maxUses: 1,
      warnings: [],
      expiresAt: 1793318500,
      enroll: null,
    });
    expect(decoded.bytes).toEqual(Base64Url.decode(hostile!.payload).pipe(Result.getOrThrow));
  });

  it("leads with the signed capability, never the server's explanation", () => {
    const decoded = decodeElevationRequestPayload(basic!.payload);
    expect(elevationHeadline({ explanation: "Just reading", decoded, agentName: "Codex" })).toBe(
      "Codex wants cloudflare.dns.write",
    );
    expect(elevationHeadline({ explanation: null, decoded, agentName: null })).toBe(
      "An agent wants cloudflare.dns.write",
    );
  });

  it("shows the methods and exact target, then the lease and who asked", () => {
    const { view } = Result.getOrThrow(decodeElevationRequestPayload(basic!.payload));
    if (view.kind !== "capability") throw new Error("Not a capability");
    const line = "POST PUT PATCH https://api.cloudflare.com/client/v4/zones/*/dns_records*";
    expect(elevationCapabilityDisplay(view)).toEqual({
      lines: [line],
      short: line,
      programs: ["cloudflare.dns.write"],
    });
    expect(elevationCapabilityFacts(view)).toEqual([
      { label: "Capability", value: "cloudflare.dns.write (http_proxy)", mono: true },
      { label: "Lease", value: "15 min, up to 20 uses", mono: false },
      { label: "Caller", value: "uid 502", mono: false },
      { label: "Host", value: "macbook-pro", mono: false },
    ]);
    expect(elevationCapabilityFacts({ ...view, maxUses: 1 })[1]?.value).toBe("15 min, once");
    expect(
      elevationCapabilityFacts({ ...view, callerUid: null }).map((fact) => fact.label),
    ).toEqual(["Capability", "Lease", "Host"]);
  });

  it("names lease lengths plainly", () => {
    expect(elevationLeaseDuration(45)).toBe("45 s");
    expect(elevationLeaseDuration(900)).toBe("15 min");
    expect(elevationLeaseDuration(930)).toBe("15 min 30 s");
    expect(elevationLeaseDuration(3600)).toBe("1 h");
    expect(elevationLeaseDuration(5400)).toBe("1 h 30 min");
  });

  it("decodes a thread item's payload only as the kind the item says", () => {
    const sudoPayload = encodePayload({ argv: ["ls"], resolvedPath: "/bin/ls", warnings: [] });
    const asCapability = decodeElevationItemPayload({
      kind: "capability",
      payload: basic!.payload,
    });
    expect(asCapability !== null && Result.isSuccess(asCapability)).toBe(true);
    expect(decodeElevationItemPayload({ kind: "sudo", payload: basic!.payload })).toEqual(
      Result.fail("invalid"),
    );
    expect(decodeElevationItemPayload({ kind: "capability", payload: sudoPayload })).toEqual(
      Result.fail("invalid"),
    );
    expect(decodeElevationItemPayload({ kind: "sudo", payload: null })).toBeNull();
  });
});

describe("elevationItemDisplay", () => {
  const [basic] = capabilityVectorsJson.payloads;
  const capability = {
    id: "cloudflare.dns.write",
    verb: "http_proxy",
    target: "https://api.cloudflare.com/client/v4/zones/*/dns_records*",
    methods: ["POST", "PUT", "PATCH"],
    leaseTtlSecs: 900,
    maxUses: 20,
  };
  const line = "POST PUT PATCH https://api.cloudflare.com/client/v4/zones/*/dns_records*";
  const capabilityItem = (payload: string) =>
    ({
      type: "elevation_request",
      kind: "capability",
      requestId: "req-1",
      host: "macbook-pro",
      capability,
      payload,
      elevationStatus: "approved",
      resolvedBy: null,
    }) as unknown as Parameters<typeof elevationItemDisplay>[0]["item"];

  it("renders a capability item from its signed payload", () => {
    const item = capabilityItem(basic!.payload);
    const display = elevationItemDisplay({
      item,
      decoded: decodeElevationItemPayload(item),
      cwd: "/repo",
      agentName: "Codex",
    });
    expect(display.headline).toBe("Codex wants cloudflare.dns.write");
    expect(display.command.short).toBe(line);
    expect(display.facts.map((fact) => fact.label)).toEqual([
      "Capability",
      "Lease",
      "Caller",
      "Host",
    ]);
    expect(display.explanation).toBeNull();
    expect(display.changes).toBeNull();
    expect(display.enroll).toBeNull();
  });

  it("falls back to the mirrored capability, never an empty sudo command", () => {
    const item = capabilityItem("AAAA");
    const decoded = decodeElevationItemPayload(item);
    expect(decoded !== null && Result.isFailure(decoded)).toBe(true);
    const display = elevationItemDisplay({ item, decoded, cwd: null, agentName: null });
    expect(display.headline).toBe("An agent wants cloudflare.dns.write");
    expect(display.command).toEqual({ lines: [line], short: line, programs: [capability.id] });
    expect(display.facts).toEqual([
      { label: "Capability", value: "cloudflare.dns.write (http_proxy)", mono: true },
      { label: "Lease", value: "15 min, up to 20 uses", mono: false },
      { label: "Host", value: "macbook-pro", mono: false },
    ]);
    expect(elevationItemSummary(item)).toBe(`cloudflare.dns.write · ${line}`);
  });

  it("falls back to the mirrored argv for a sudo item with no payload", () => {
    const item = {
      type: "elevation_request",
      kind: "sudo",
      requestId: "req-2",
      argv: ["sudo", "/bin/ls", "/var/root"],
      runAs: "root",
      cwd: "/repo",
      host: "mac",
      warnings: [],
      explanation: "List root's home",
      payload: null,
      elevationStatus: "cancelled",
      failure: "too_large",
      resolvedBy: null,
    } as unknown as Parameters<typeof elevationItemDisplay>[0]["item"];
    const display = elevationItemDisplay({
      item,
      decoded: decodeElevationItemPayload(item),
      cwd: "/repo",
      agentName: null,
    });
    expect(display.headline).toBe("“List root's home”");
    expect(display.command.short).toContain("/bin/ls /var/root");
    expect(display.facts).toEqual([]);
    expect(display.explanation).toBe("List root's home");
    expect(elevationItemSummary(item)).toBe("sudo /bin/ls /var/root");
  });
});

describe("elevationRequestFallbackView", () => {
  // The item mirrors sudo's argv, so `arg` would name the wrong entry.
  it("doesn't resolve warning arguments against sudo's own argv", () => {
    const view = elevationRequestFallbackView({
      argv: ["sudo", "-g", "wheel", "python3", "x.py"],
      runAs: "#0 (root)",
      cwd: "/tmp",
      host: "mac",
      warnings: [{ code: "user_writable_argument", arg: 1 }],
    });
    expect(view.warnings.map((warning) => warning.message)).toEqual([
      "An argument is a file you can write, so anything running as you could change it.",
    ]);
  });
});

const phoneHere = { kind: "phone", keyId: "doBaY6aYDBgHVCShPzJ3LQ" } as const;

describe("elevationRequestStatusView", () => {
  const at = DateTime.makeUnsafe(Date.UTC(2026, 9, 31, 13, 18));
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
    at.epochMilliseconds,
  );
  const ended = { updatedAt: at, completedAt: at };

  it("says it was this phone when the approving key is this phone's", () => {
    const item = {
      ...ended,
      elevationStatus: "approved" as const,
      resolvedBy: { deviceLabel: "Fold\n", keyId: "doBaY6aYDBgHVCShPzJ3LQ" },
    };
    expect(elevationRequestStatusView(item, { finished: false, here: phoneHere })).toEqual({
      kind: "approved",
      label: "Approved",
      time,
      how: `Approved on this phone · ${time}`,
      detail: null,
    });
    // The run ending doesn't change the status, only the detail.
    expect(elevationRequestStatusView(item, { finished: true })).toEqual({
      kind: "approved",
      label: "Approved",
      time,
      how: `Approved on Fold\\n · ${time} · finished`,
      detail: null,
    });
  });

  it("names the phone that denied, from the item or from this session", () => {
    const item = {
      ...ended,
      elevationStatus: "denied" as const,
      resolvedBy: { deviceLabel: "Fold", keyId: "doBaY6aYDBgHVCShPzJ3LQ" },
    };
    expect(elevationRequestStatusView(item, { finished: true, here: phoneHere })).toMatchObject({
      label: "Denied",
      how: `Denied on this phone · ${time}`,
    });
    expect(
      elevationRequestStatusView(item, {
        finished: true,
        here: { kind: "mac", keyId: "doBaY6aYDBgHVCShPzJ3LQ" },
      }),
    ).toMatchObject({ how: `Denied on this Mac · ${time}` });
    expect(elevationRequestStatusView(item, { finished: true })).toMatchObject({
      how: `Denied on Fold · ${time}`,
    });
    expect(
      elevationRequestStatusView(
        { ...item, resolvedBy: null },
        { finished: true, deniedHere: true },
      ),
    ).toMatchObject({ how: `Denied on this phone · ${time}` });
    expect(
      elevationRequestStatusView({ ...item, resolvedBy: null }, { finished: true }),
    ).toMatchObject({ how: `Denied · ${time}` });
  });

  it("uses one expired text and keeps the failure reason", () => {
    expect(
      elevationRequestStatusView(
        { ...ended, elevationStatus: "expired", resolvedBy: null },
        { finished: true },
      ),
    ).toMatchObject({ label: "Expired", how: `Nobody approved in time · ${time}` });
    expect(
      elevationRequestStatusView(
        { ...ended, elevationStatus: "cancelled", failure: "too_large", resolvedBy: null },
        { finished: true },
      ),
    ).toEqual({
      kind: "cancelled",
      label: "Cancelled",
      time,
      how: `Cancelled · ${time}`,
      detail: "Too long to approve on a device; use the terminal.",
    });
  });
});

describe("elevationPasswordWords", () => {
  it("names the Mac password and Touch ID only on macOS", () => {
    expect(elevationPasswordWords("darwin", "Killian's MacBook Pro")).toEqual({
      password: "Mac password",
      shortPassword: "Mac password",
      machine: "the Mac",
      touchId: true,
    });
    expect(elevationPasswordWords("linux", "oracle")).toEqual({
      password: "oracle password",
      shortPassword: "password",
      machine: "oracle",
      touchId: false,
    });
  });
});

describe("elevationHeadline", () => {
  const decoded = decodeElevationRequestPayload(
    encodePayload({ argv: ["killall", "coreaudiod"], resolvedPath: null, warnings: [] }),
  );

  it("leads with the trimmed reason in quotes, else a fixed line that is never the command", () => {
    expect(
      elevationHeadline({ explanation: "  Restart audio\n", decoded, agentName: "Claude" }),
    ).toBe("“Restart audio”");
    expect(elevationHeadline({ explanation: "  ", decoded, agentName: "Claude" })).toBe(
      "Claude wants admin access",
    );
    expect(
      elevationHeadline({ explanation: null, decoded: Result.fail("too_large"), agentName: null }),
    ).toBe("An agent wants admin access");
  });
});

describe("elevationEndedLine", () => {
  it("names the device that answered, this one by its key and kind", () => {
    const resolvedBy = { deviceLabel: "Fixture key\n", keyId: "doBaY6aYDBgHVCShPzJ3LQ" };
    expect(elevationEndedLine({ elevationStatus: "approved", resolvedBy }, null)).toEqual({
      kind: "approved",
      text: "Approved on Fixture key\\n",
    });
    expect(elevationEndedLine({ elevationStatus: "denied", resolvedBy }, phoneHere)).toEqual({
      kind: "denied",
      text: "Denied on this phone",
    });
    expect(
      elevationEndedLine(
        { elevationStatus: "approved", resolvedBy },
        { kind: "browser", keyId: resolvedBy.keyId },
      ).text,
    ).toBe("Approved on this browser");
    expect(elevationEndedLine({ elevationStatus: "denied", resolvedBy: null }, null).text).toBe(
      "Denied",
    );
    expect(elevationEndedLine({ elevationStatus: "expired", resolvedBy: null }, null).text).toBe(
      "Expired",
    );
  });
});

describe("elevationApproverDescription", () => {
  it("says what each kind of approver is, phones for servers that send no kind", () => {
    expect(elevationApproverDescription({})).toBe("Phone");
    expect(elevationApproverDescription({ kind: "mac" })).toBe("Touch ID");
    expect(
      elevationApproverDescription({
        kind: "browser",
        webauthn: { rpId: "t3.codes", origin: "https://app.t3.codes", credentialId: "AAEC" },
      }),
    ).toBe("Passkey · app.t3.codes");
  });

  it("says a passkey syncs, naming its password manager when known", () => {
    const webauthn = { rpId: "t3.codes", origin: "https://app.t3.codes", credentialId: "AAEC" };
    expect(
      elevationApproverDescription({
        kind: "browser",
        webauthn,
        synced: true,
        provider: "Bitwarden",
      }),
    ).toBe("Passkey · Bitwarden (synced)");
    expect(elevationApproverDescription({ kind: "browser", webauthn, synced: true })).toBe(
      "Passkey (synced) · app.t3.codes",
    );
  });
});

describe("elevationDeviceBlockedReason", () => {
  it("flags a synced passkey only while the machine refuses them", () => {
    const synced = { synced: true };
    expect(elevationDeviceBlockedReason(synced, { allowSyncedPasskeys: false })).toBe(
      "Can't approve while Allow passkeys from password managers is off",
    );
    expect(elevationDeviceBlockedReason(synced, {})).not.toBeNull();
    expect(elevationDeviceBlockedReason(synced, { allowSyncedPasskeys: true })).toBeNull();
    expect(elevationDeviceBlockedReason({}, { allowSyncedPasskeys: false })).toBeNull();
  });
});

describe("uniqueElevationApproverLabel", () => {
  it("adds the computer's name only when the label is taken", () => {
    expect(uniqueElevationApproverLabel("MacBook Pro", "studio", ["Galaxy Z Fold"])).toBe(
      "MacBook Pro",
    );
    expect(uniqueElevationApproverLabel("MacBook Pro", " studio ", ["MacBook Pro"])).toBe(
      "MacBook Pro (studio)",
    );
    expect(uniqueElevationApproverLabel("MacBook Pro", null, ["MacBook Pro"])).toBe("MacBook Pro");
    expect(
      uniqueElevationApproverLabel("MacBook Pro", "studio", [
        "MacBook Pro",
        "MacBook Pro (studio)",
      ]),
    ).toBe("MacBook Pro");
    expect(
      uniqueElevationApproverLabel("MacBook Pro", "x".repeat(80), ["MacBook Pro"]),
    ).toHaveLength(64);
  });
});

describe("elevationResolvedSummary", () => {
  it("names the shortened command, so two requests for one program read apart", () => {
    expect(
      elevationResolvedSummary("Approved", { short: "python3 /home/…/deploy.py submit-system" }),
    ).toBe("Approved · python3 /home/…/deploy.py submit-system");
    expect(
      elevationResolvedSummary("Approved", { short: "python3 /home/…/deploy.py status-system" }),
    ).toBe("Approved · python3 /home/…/deploy.py status-system");
    expect(elevationResolvedSummary("Denied", { short: "id, ls" })).toBe("Denied · id, ls");
    expect(elevationResolvedSummary("Expired", { short: "" })).toBe("Expired");
  });
});

describe("elevationRequestFacts", () => {
  it("shows Runs as and Directory only where they differ from root and the checkout", () => {
    expect(elevationRequestFacts({ runAs: "root", cwd: "/w/app" }, { cwd: "/w/app/" })).toEqual([]);
    expect(
      elevationRequestFacts(
        { runAs: "postgres", runAsGroup: "staff", cwd: "/tmp" },
        { cwd: "/w/app" },
      ),
    ).toEqual([
      { label: "Runs as", value: "postgres (group staff)", mono: false },
      { label: "Directory", value: "/tmp", mono: true },
    ]);
    expect(elevationRequestFacts({ runAs: "root", cwd: "/w" }, { cwd: null })).toEqual([
      { label: "Directory", value: "/w", mono: true },
    ]);
  });
});

describe("elevationFailureMessage", () => {
  it("passes server errors through with the helper's detail and hides anything else", () => {
    expect(
      elevationFailureMessage(
        new ElevationError({ reason: "helper_failed", detail: "visudo failed" }),
        "fallback",
      ),
    ).toBe("The device approval helper failed. visudo failed");
    expect(elevationFailureMessage(new Error("password=hunter2"), "fallback")).toBe("fallback");
  });
});

describe("elevationSudoApproval", () => {
  const device = {
    keyId: "doBaY6aYDBgHVCShPzJ3LQ",
    label: "Pixel",
    securityLevel: "strongbox" as const,
    enrolledAt: DateTime.makeUnsafe(0),
    lastUsedAt: null,
  };

  it("needs the password and holds back the test until a device is enrolled", () => {
    const noDevice = elevationSudoApproval({ ownsApprovals: true, devices: [] });
    expect(noDevice.passwordRequired).toBe(true);
    expect(noDevice.testUnavailableReason).toEqual(expect.any(String));

    expect(elevationSudoApproval({ ownsApprovals: true, devices: [device] })).toEqual({
      passwordRequired: false,
      testUnavailableReason: null,
    });
  });

  it("leaves the password optional for setup, which can give a terminal command instead", () => {
    expect(elevationSudoApproval({ ownsApprovals: false, devices: [] }).passwordRequired).toBe(
      false,
    );
  });
});

describe("elevationAgent", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const provider = (instanceId: string, displayName?: string) =>
    ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: claude,
      ...(displayName === undefined ? {} : { displayName }),
    }) as unknown as ServerProvider;

  it("names the agent from its process's driver when no thread is known", () => {
    expect(elevationAgent(null, [provider("claudeAgent", "Claude")], claude)).toMatchObject({
      driver: claude,
      instanceId: "claudeAgent",
      name: "Claude",
    });
    // Several instances run the driver: the driver's name, no instance.
    expect(
      elevationAgent(null, [provider("claudeAgent"), provider("claude-work", "Work")], claude),
    ).toMatchObject({ driver: claude, instanceId: null, name: "Claude" });
    expect(elevationAgent(null, [], undefined)).toBeNull();
  });

  it("prefers the thread's own instance over the driver", () => {
    const thread = {
      modelSelection: { instanceId: ProviderInstanceId.make("claude-work") },
      runtime: null,
    };
    expect(
      elevationAgent(thread, [provider("claudeAgent"), provider("claude-work", "Work")], claude)
        ?.name,
    ).toBe("Work");
  });
});

describe("elevationRequestSource", () => {
  it("says a request no thread claims wasn't placed, its icon there when a driver names the agent", () => {
    expect(
      elevationRequestSource({
        explanation: null,
        threadId: null,
        raisedByT3: undefined,
        machine: "Killian's MacBook Pro",
      }),
    ).toEqual({
      agentMark: true,
      agentNamed: false,
      parts: ["Killian's MacBook Pro", "thread not found"],
    });
    // In the threads list the section header names the machine.
    expect(
      elevationRequestSource({
        explanation: null,
        threadId: null,
        raisedByT3: false,
        machine: null,
      }),
    ).toEqual({ agentMark: true, agentNamed: false, parts: ["thread not found"] });
  });

  it("always leads with the agent's icon, naming it only under its reason", () => {
    // "Claude wants admin access" already names it.
    expect(
      elevationRequestSource({
        explanation: null,
        threadId: "thread:a",
        raisedByT3: undefined,
        machine: "mac",
      }),
    ).toEqual({ agentMark: true, agentNamed: false, parts: ["mac"] });
    expect(
      elevationRequestSource({
        explanation: "Deploy",
        threadId: "thread:a",
        raisedByT3: undefined,
        machine: "mac",
      }),
    ).toEqual({ agentMark: true, agentNamed: true, parts: ["mac"] });
  });

  it("says T3 for its own sudo, without an agent", () => {
    expect(
      elevationRequestSource({
        explanation: "Test device approval",
        threadId: null,
        raisedByT3: true,
        machine: "mac",
      }),
    ).toEqual({ agentMark: false, agentNamed: false, parts: ["T3 Code", "mac"] });
  });
});

describe("elevationSeriesLine", () => {
  const at = (millis: number) => DateTime.makeUnsafe(millis);
  it("says which request this is and how long ago the first ended", () => {
    const line = (series: Parameters<typeof elevationSeriesLine>[0], threadId: string | null) => {
      const { ordinal, rest } = elevationSeriesLine(series, threadId, 10_000);
      return ordinal + rest;
    };
    expect(
      line({ ordinal: 2, first: { elevationStatus: "approved", resolvedAt: at(6_000) } }, "t"),
    ).toBe("2nd request this turn · first approved 4 s ago");
    expect(
      line({ ordinal: 3, first: { elevationStatus: "denied", resolvedAt: at(9_500) } }, null),
    ).toBe("3rd request in a few minutes · first denied just now");
    expect(line({ ordinal: 11, first: { elevationStatus: "pending" } }, "t")).toBe(
      "11th request this turn · first still waiting",
    );
  });
});

describe("elevationNoticeText", () => {
  const base = {
    headline: "“Deploying release .7 to the Mac”",
    threadId: "thread:a",
    threadTitle: "Deploy device approval .7",
    raisedByT3: undefined,
    machine: "Killian's MacBook Pro",
  };
  it("leads with the headline, then the thread and machine", () => {
    expect(elevationNoticeText({ ...base, kind: "sudo", series: undefined })).toEqual({
      title: "“Deploying release .7 to the Mac”",
      detail: "Deploy device approval .7 · Killian's MacBook Pro",
    });
  });

  it("says a repeat is one, the reason moving underneath", () => {
    expect(
      elevationNoticeText({
        ...base,
        kind: "sudo",
        series: { ordinal: 2, first: { elevationStatus: "approved" } },
      }),
    ).toEqual({
      title: "2nd admin request this turn",
      detail: "“Deploying release .7 to the Mac” · Killian's MacBook Pro",
    });
  });

  it("calls a repeat capability request an access request", () => {
    expect(
      elevationNoticeText({
        ...base,
        headline: "Claude wants cloudflare.dns.write",
        kind: "capability",
        series: { ordinal: 2, first: { elevationStatus: "approved" } },
      }),
    ).toEqual({
      title: "2nd access request this turn",
      detail: "Claude wants cloudflare.dns.write · Killian's MacBook Pro",
    });
    expect(
      elevationNoticeText({
        ...base,
        headline: "Claude wants cloudflare.dns.write",
        kind: "capability",
        threadId: null,
        threadTitle: null,
        series: { ordinal: 3, first: { elevationStatus: "pending" } },
      }).title,
    ).toBe("3rd access request in a few minutes");
  });

  it("takes a repeat whose payload didn't decode for sudo", () => {
    expect(
      elevationNoticeText({
        ...base,
        kind: undefined,
        series: { ordinal: 2, first: { elevationStatus: "approved" } },
      }).title,
    ).toBe("2nd admin request this turn");
  });

  it("says a request no thread claims wasn't placed", () => {
    expect(
      elevationNoticeText({
        ...base,
        headline: "Claude wants admin access",
        kind: "sudo",
        threadId: null,
        threadTitle: null,
        series: undefined,
      }),
    ).toEqual({
      title: "Claude wants admin access",
      detail: "Killian's MacBook Pro · thread not found",
    });
  });
});

describe("elevationHiddenTitle", () => {
  it("names the kind of request and the machine only", () => {
    const machine = "Killian's MacBook Pro";
    expect(elevationHiddenTitle({ kind: "sudo", machine })).toBe(
      "Admin request on Killian's MacBook Pro",
    );
    expect(elevationHiddenTitle({ kind: "capability", machine })).toBe(
      "Access request on Killian's MacBook Pro",
    );
    expect(elevationHiddenTitle({ kind: undefined, machine })).toBe(
      "Admin request on Killian's MacBook Pro",
    );
  });
});

describe("elevationCommandRows", () => {
  // Only the fields the pairing reads.
  const row = (item: Record<string, unknown>, sourceThreadId = "thread-a") =>
    ({
      visibility: "local",
      sourceThreadId,
      sourceItemId: item.id,
      item,
    }) as unknown as OrchestrationV2ProjectedTurnItem;
  const command = (id: string, sourceThreadId?: string) =>
    row({ id, type: "command_execution", status: "completed" }, sourceThreadId);
  const request = (
    id: string,
    elevationStatus: string,
    commandItemId?: string,
    sourceThreadId?: string,
  ) =>
    row(
      {
        id,
        type: "elevation_request",
        kind: "sudo",
        elevationStatus,
        ...(commandItemId === undefined ? {} : { commandItemId }),
      },
      sourceThreadId,
    );

  it("gives a settled request the command row it was linked to and hides that row", () => {
    const cp = command("cmd-1");
    const rows = elevationCommandRows([cp, request("el-1", "denied", "cmd-1")]);
    expect([...rows.hidden]).toEqual(["thread-a:cmd-1"]);
    expect(rows.commandFor.get("thread-a:el-1")).toBe(cp);
  });

  it("leaves both rows while the request waits", () => {
    const rows = elevationCommandRows([command("cmd-1"), request("el-1", "pending", "cmd-1")]);
    expect(rows.hidden.size).toBe(0);
    expect(rows.commandFor.size).toBe(0);
  });

  it("keeps a request's own row when nothing links it or the command isn't loaded", () => {
    const rows = elevationCommandRows([
      command("cmd-1"),
      request("el-1", "approved"),
      request("el-2", "approved", "cmd-9"),
    ]);
    expect(rows.hidden.size).toBe(0);
    expect(rows.commandFor.size).toBe(0);
  });

  it("merges only the first request of a call that ran sudo twice", () => {
    const rows = elevationCommandRows([
      command("cmd-1"),
      request("el-1", "approved", "cmd-1"),
      request("el-2", "approved", "cmd-1"),
    ]);
    expect([...rows.commandFor.keys()]).toEqual(["thread-a:el-1"]);
  });

  it("doesn't let a later request take a command whose first request still waits", () => {
    const rows = elevationCommandRows([
      command("cmd-1"),
      request("el-1", "pending", "cmd-1"),
      request("el-2", "approved", "cmd-1"),
    ]);
    expect(rows.commandFor.size).toBe(0);
  });

  it("keeps a settled request's command row while its card is still on screen", () => {
    const cp = command("cmd-1");
    const rows = elevationCommandRows(
      [cp, request("el-1", "approved", "cmd-1")],
      new Set(["thread-a:cmd-1"]),
    );
    expect(rows.hidden.size).toBe(0);
    expect(rows.commandFor.get("thread-a:el-1")).toBe(cp);
  });

  it("matches the link within the request's own source thread", () => {
    const rows = elevationCommandRows([
      command("cmd-1", "thread-parent"),
      request("el-1", "approved", "cmd-1", "thread-a"),
    ]);
    expect(rows.commandFor.size).toBe(0);
  });
});
