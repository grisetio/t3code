/* oxlint-disable t3code/no-untranslated-copy -- Device approval copy (fork) builds sentences from parts and stays English until it is rewritten for translation. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  decodeElevationBase64Url,
  decodeElevationPayload,
  ELEVATION_SYNCED_PASSKEYS_SETTING,
  escapeElevationDisplayText,
  parseElevationEnrollCommand,
  type ElevationApproverKind,
  type ElevationDevice,
  type ElevationEndedRequest,
  type ElevationCapabilityPayload,
  type ElevationPayloadDecodeFailure,
  type ElevationSudoPayload,
  type ElevationRequestSeries,
  type ElevationStatus,
  type ElevationWarning,
} from "@t3tools/contracts/elevation";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ElevationRequestFailure,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ProviderDriverKind,
  defaultInstanceIdForDriver,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Result from "effect/Result";

import { elevationCommandDisplay, type ElevationCommandDisplay } from "./elevationCommand.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

// Formats: docs/internals/device-approval.md. Every string a client shows from a
// request goes through `escapeElevationDisplayText`, so this module returns only
// escaped text.

export type ElevationRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "elevation_request" }
>;
export type ElevationSudoRequestItem = Extract<ElevationRequestItem, { readonly kind: "sudo" }>;
export type ElevationCapabilityRequestItem = Extract<
  ElevationRequestItem,
  { readonly kind: "capability" }
>;

export const ELEVATION_APPROVE_ON_PHONE = "Approve on your phone";
/** The approval window is configurable, so the text names no duration. */
const ELEVATION_EXPIRED_TEXT = "Nobody approved in time";
/** Every surface that can't sign says so in these words. */
export const ELEVATION_CANT_APPROVE_HERE =
  "Approving needs the T3 app on Android 11 or later with a fingerprint sensor.";
/** pam_tid sits before the password in a nix-darwin or Apple sudo stack; no sudo option skips it. */
export const ELEVATION_TOUCH_ID_HINT =
  "On a Mac that uses Touch ID for sudo, a Touch ID prompt may appear there first; Cancel continues with the password.";

/** The approver the user is looking at: this phone, this Mac or this browser, and its key. */
export interface ElevationApproverHere {
  readonly kind: ElevationApproverKind;
  readonly keyId: string;
}

const HERE_WORDS: Record<ElevationApproverKind, string> = {
  phone: "this phone",
  mac: "this Mac",
  browser: "this browser",
};

/** " on this Mac" when this approver answered, " on Galaxy Z Fold" when another did. */
function answeredOn(
  resolvedBy: ElevationEndedRequest["resolvedBy"],
  here: ElevationApproverHere | null | undefined,
): string {
  if (resolvedBy === null) return "";
  return resolvedBy.keyId !== undefined && resolvedBy.keyId === here?.keyId
    ? ` on ${HERE_WORDS[here.kind]}`
    : ` on ${escapeElevationDisplayText(resolvedBy.deviceLabel)}`;
}

/** Older servers send no kind; every device they enrolled is a phone. */
export const elevationDeviceKind = (device: Pick<ElevationDevice, "kind">): ElevationApproverKind =>
  device.kind ?? "phone";

/**
 * What an approver row says it is, before its dates: "Phone", "Touch ID", "Passkey ·
 * app.t3.codes", or for a synced passkey "Passkey · Bitwarden (synced)".
 */
export function elevationApproverDescription(
  device: Pick<ElevationDevice, "kind" | "webauthn" | "synced" | "provider">,
): string {
  switch (elevationDeviceKind(device)) {
    case "phone":
      return "Phone";
    case "mac":
      return "Touch ID";
    case "browser": {
      if (device.synced === true && device.provider !== undefined) {
        return `Passkey · ${escapeElevationDisplayText(device.provider)} (synced)`;
      }
      const passkey = device.synced === true ? "Passkey (synced)" : "Passkey";
      const host = device.webauthn?.origin.replace(/^https?:\/\//, "");
      return host === undefined ? passkey : `${passkey} · ${escapeElevationDisplayText(host)}`;
    }
  }
}

/** Why a listed device can't approve now: a synced passkey while the machine refuses them. */
export function elevationDeviceBlockedReason(
  device: Pick<ElevationDevice, "synced">,
  status: Pick<ElevationStatus, "allowSyncedPasskeys">,
): string | null {
  return device.synced === true && status.allowSyncedPasskeys !== true
    ? `Can't approve while ${ELEVATION_SYNCED_PASSKEYS_SETTING} is off`
    : null;
}

/** What turning the setting on risks, said before it is turned on. */
export const ELEVATION_SYNCED_PASSKEYS_WARNING =
  "Anyone with access to your password manager account could approve agents' sudo here. Some password managers count an unlocked vault as verification, so an approval may be one click without a fingerprint; turn on your manager's re-prompt for this passkey to be asked every time.";

/**
 * A new approver's label: the model name ("MacBook Pro", "Chrome on Mac"), with the computer's
 * name added only when another approver on the machine already has that label. With no name to
 * add, or when that collides too, the label stays as it is; there is no rename.
 */
export function uniqueElevationApproverLabel(
  base: string,
  computerName: string | null,
  existing: ReadonlyArray<string>,
): string {
  if (!existing.includes(base)) return base;
  const name = computerName?.trim() ?? "";
  if (name === "" || name === base) return base;
  // The helper caps labels at 64 characters.
  const labeled = `${base} (${name.slice(0, Math.max(0, 61 - base.length))})`;
  return labeled.length > 64 || existing.includes(labeled) ? base : labeled;
}

export interface ElevationPasswordWords {
  /** On its own, in titles, fields and buttons: "Mac password", "oracle password". */
  readonly password: string;
  /** In a sentence that already names the machine: "oracle needs your password". */
  readonly shortPassword: string;
  /** "the Mac", or the machine's name. */
  readonly machine: string;
  /** Only a Mac puts Touch ID in front of sudo's password. */
  readonly touchId: boolean;
}

/** What the machine's sudo password is called, from the platform its server reports. */
export function elevationPasswordWords(
  os: ExecutionEnvironmentPlatformOs | null | undefined,
  machine: string,
): ElevationPasswordWords {
  return os === "darwin"
    ? { password: "Mac password", shortPassword: "Mac password", machine: "the Mac", touchId: true }
    : { password: `${machine} password`, shortPassword: "password", machine, touchId: false };
}

export interface ElevationWarningView {
  readonly code: string;
  readonly message: string;
}

export interface ElevationEnrollView {
  readonly label: string;
  /** SPKI DER; callers hash it for the comparison code with their platform's SHA-256. */
  readonly publicKey: Uint8Array;
  readonly allowDevAttestation: boolean;
  readonly allowTestAttestation: boolean;
}

/** What a client shows for one sudo request, all text escaped. */
export interface ElevationSudoRequestView {
  readonly kind: "sudo";
  readonly host: string;
  readonly user: string;
  readonly runAs: string;
  readonly runAsGroup: string | null;
  /** What will run, one element per entry, never truncated. */
  readonly commandArgv: readonly string[];
  /** sudo's own argv, for when the parse in `commandArgv` needs checking. */
  readonly sudoArgv: readonly string[];
  readonly resolvedPath: string | null;
  readonly cwd: string;
  readonly warnings: readonly ElevationWarningView[];
  /** Unix seconds, the PAM module's clock. */
  readonly expiresAt: number;
  /** Set when the command is the helper's `enroll`: the prompt reads "Add device". */
  readonly enroll: ElevationEnrollView | null;
}

/** What a client shows for one latch capability request, all text escaped. */
export interface ElevationCapabilityRequestView {
  readonly kind: "capability";
  readonly host: string;
  readonly user: string;
  /** The uid of the process that asked latchd. */
  readonly callerUid: number;
  /** The thread the agent named; unverified, so it only labels. */
  readonly sessionId: string;
  /** Catalog name, such as `cloudflare.dns.write`. */
  readonly id: string;
  readonly verb: string;
  /** The exact URL pattern, host or command, never truncated. */
  readonly target: string;
  readonly methods: readonly string[];
  readonly leaseTtlSecs: number;
  readonly maxUses: number;
  readonly warnings: readonly ElevationWarningView[];
  /** Unix seconds, latchd's clock. */
  readonly expiresAt: number;
  readonly enroll: null;
}

/** Every field comes from the signed payload; `kind` says which one was signed. */
export type ElevationRequestView = ElevationSudoRequestView | ElevationCapabilityRequestView;

const ELEVATION_DECODE_FAILURE_MESSAGES: Record<ElevationPayloadDecodeFailure, string> = {
  too_large: "Too long to approve on a device; use the terminal.",
  invalid_json: "This request can't be read; use the terminal.",
  unsupported_version: "This request needs a newer version of the app.",
  unknown_kind: "This kind of request needs a newer version of the app.",
  invalid: "This request is malformed and can't be approved.",
};

/** Why a request can't be shown or signed here, for the card under its headline. */
export function elevationDecodeFailureMessage(failure: ElevationPayloadDecodeFailure): string {
  return ELEVATION_DECODE_FAILURE_MESSAGES[failure];
}

function warningMessage(warning: ElevationWarning, argv: readonly string[]): string {
  switch (warning.code) {
    case "user_writable_program":
      return "You can write to the program it runs, so anything running as you could have replaced it.";
    case "user_writable_argument": {
      const arg = warning.arg === undefined ? undefined : argv[warning.arg];
      return arg === undefined
        ? "An argument is a file you can write, so anything running as you could change it."
        : `${escapeElevationDisplayText(arg)} is a file you can write, so anything running as you could change it.`;
    }
    case "shell":
      return "Starts a shell, which can run anything.";
    case "unparsed_options":
      return "sudo's options weren't understood; the full command is shown as given.";
    case "edit":
      return "Edits files as the target user.";
    case "unresolved_program":
      return "Couldn't determine which program sudo will run.";
    case "user_writable_cwd":
      return "You can write to the working directory, so anything running as you could change what the command reads from it.";
    case "user_environment":
      return "sudo passes some of your environment variables to the command, so they could point it at your files.";
    case "dev_attestation":
      return "Accepts debug builds of the T3 app.";
    case "test_attestation":
      return "Accepts emulators and test keys.";
    default:
      return `Warning: ${escapeElevationDisplayText(warning.code)}`;
  }
}

function capabilityViewFromPayload(
  payload: ElevationCapabilityPayload,
): ElevationCapabilityRequestView {
  const { capability } = payload;
  return {
    kind: "capability",
    host: escapeElevationDisplayText(payload.host.name),
    user: escapeElevationDisplayText(payload.user),
    callerUid: payload.callerUid,
    sessionId: escapeElevationDisplayText(payload.sessionId),
    id: escapeElevationDisplayText(capability.id),
    verb: escapeElevationDisplayText(capability.verb),
    target: escapeElevationDisplayText(capability.target),
    methods: capability.methods.map(escapeElevationDisplayText),
    leaseTtlSecs: capability.leaseTtlSecs,
    maxUses: capability.maxUses,
    warnings: [],
    expiresAt: payload.expiresAt,
    enroll: null,
  };
}

function elevationRequestViewFromPayload(payload: ElevationSudoPayload): ElevationSudoRequestView {
  const enroll = parseElevationEnrollCommand(payload);
  const publicKey = enroll === null ? null : decodeElevationBase64Url(enroll.publicKey);
  // Flagged even when the module doesn't warn, as the enroll grammar requires.
  const attestationCode = enroll?.allowTestAttestation
    ? "test_attestation"
    : enroll?.allowDevAttestation
      ? "dev_attestation"
      : null;
  const warnings: ReadonlyArray<ElevationWarning> =
    attestationCode !== null &&
    !payload.command.warnings.some((warning) => warning.code === attestationCode)
      ? [{ code: attestationCode }, ...payload.command.warnings]
      : payload.command.warnings;
  return {
    kind: "sudo",
    host: escapeElevationDisplayText(payload.host.name),
    user: escapeElevationDisplayText(payload.user),
    runAs: escapeElevationDisplayText(payload.runAs),
    runAsGroup: payload.runAsGroup === null ? null : escapeElevationDisplayText(payload.runAsGroup),
    commandArgv: payload.command.argv.map(escapeElevationDisplayText),
    sudoArgv: payload.argv.map(escapeElevationDisplayText),
    resolvedPath:
      payload.command.resolvedPath === null
        ? null
        : escapeElevationDisplayText(payload.command.resolvedPath),
    cwd: escapeElevationDisplayText(payload.cwd),
    warnings: warnings.map((warning) => ({
      code: warning.code,
      message: warningMessage(warning, payload.command.argv),
    })),
    expiresAt: payload.expiresAt,
    enroll:
      enroll === null || publicKey === null
        ? null
        : {
            label: escapeElevationDisplayText(enroll.label),
            publicKey,
            allowDevAttestation: enroll.allowDevAttestation,
            allowTestAttestation: enroll.allowTestAttestation,
          },
  };
}

export interface DecodedElevationSudoPayload {
  /** The exact bytes to sign. */
  readonly bytes: Uint8Array;
  readonly payload: ElevationSudoPayload;
  readonly view: ElevationSudoRequestView;
}

export interface DecodedElevationCapabilityPayload {
  /** The exact bytes to sign. */
  readonly bytes: Uint8Array;
  readonly payload: ElevationCapabilityPayload;
  readonly view: ElevationCapabilityRequestView;
}

/** The exact bytes to sign, what they decoded to, and the view rendered from that alone. */
export type DecodedElevationPayload =
  | DecodedElevationSudoPayload
  | DecodedElevationCapabilityPayload;

const isDecodedElevationSudo = (
  decoded: DecodedElevationPayload,
): decoded is DecodedElevationSudoPayload => decoded.payload.kind === "sudo";

/** Decodes base64url payload bytes; renders only from what decoded. */
export function decodeElevationRequestPayload(
  payloadBase64Url: string,
): Result.Result<DecodedElevationPayload, ElevationPayloadDecodeFailure> {
  const bytes = decodeElevationBase64Url(payloadBase64Url);
  if (bytes === null) return Result.fail("invalid_json");
  return Result.map(decodeElevationPayload(bytes), (payload): DecodedElevationPayload =>
    payload.kind === "sudo"
      ? { bytes, payload, view: elevationRequestViewFromPayload(payload) }
      : { bytes, payload, view: capabilityViewFromPayload(payload) },
  );
}

/**
 * A thread item's payload, refused when it was signed as another kind than the item says, so a
 * sudo row never asks to sign a lease or the other way round. Null when the item has none.
 */
export function decodeElevationItemPayload(
  item: Pick<ElevationRequestItem, "kind" | "payload">,
): Result.Result<DecodedElevationPayload, ElevationPayloadDecodeFailure> | null {
  if (item.payload === null) return null;
  const decoded = decodeElevationRequestPayload(item.payload);
  if (Result.isFailure(decoded)) return decoded;
  return decoded.success.payload.kind === item.kind ? decoded : Result.fail("invalid");
}

/** "15 min", "1 h 30 min", "45 s": a lease's length from its signed seconds. */
export function elevationLeaseDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours} h` : `${hours} h ${restMinutes} min`;
}

/**
 * What a capability card's command line shows: the methods it allows and its exact target.
 * Shaped like a sudo command's display, so cards lay both out the same way.
 */
export function elevationCapabilityDisplay(
  view: Pick<ElevationCapabilityRequestView, "id" | "methods" | "target">,
): ElevationCommandDisplay {
  const line = view.methods.length === 0 ? view.target : `${view.methods.join(" ")} ${view.target}`;
  return { lines: [line], short: line, programs: [view.id] };
}

/** Everything else the capability says, under its command line. No caller when it isn't known. */
export function elevationCapabilityFacts(
  view: Pick<
    ElevationCapabilityRequestView,
    "id" | "verb" | "leaseTtlSecs" | "maxUses" | "host"
  > & {
    readonly callerUid: number | null;
  },
): readonly ElevationRequestFact[] {
  const uses = view.maxUses === 1 ? "once" : `up to ${view.maxUses} uses`;
  return [
    { label: "Capability", value: `${view.id} (${view.verb})`, mono: true },
    { label: "Lease", value: `${elevationLeaseDuration(view.leaseTtlSecs)}, ${uses}`, mono: false },
    ...(view.callerUid === null
      ? []
      : [{ label: "Caller" as const, value: `uid ${view.callerUid}`, mono: false }]),
    { label: "Host", value: view.host, mono: false },
  ];
}

/** The agent's reason, trimmed and escaped, or null when it gave none. */
function elevationReason(explanation: string | null | undefined): string | null {
  const trimmed = explanation?.trim() ?? "";
  return trimmed === "" ? null : escapeElevationDisplayText(trimmed);
}

/**
 * What a request leads with on every surface: the agent's reason in quotes, "Add device X" for a
 * new approver, or T3's fixed line, unquoted so it never reads as the agent's words. Never the
 * command: a command as the headline is the line nobody reads.
 */
export function elevationHeadline(input: {
  readonly explanation: string | null;
  readonly decoded: Result.Result<DecodedElevationPayload, ElevationPayloadDecodeFailure>;
  /** The asking agent's display name, when known. */
  readonly agentName: string | null;
}): string {
  const decoded = Result.isSuccess(input.decoded) ? input.decoded.success : null;
  if (decoded?.view.enroll) return `Add device ${decoded.view.enroll.label}`;
  const agent = elevationAgentLabel(input.agentName);
  // Only the signed capability names what a capability request is for.
  if (decoded?.view.kind === "capability") return `${agent} wants ${decoded.view.id}`;
  const reason = elevationReason(input.explanation);
  if (reason !== null) return `“${reason}”`;
  return `${agent} wants admin access`;
}

const elevationAgentLabel = (agentName: string | null) =>
  agentName === null ? "An agent" : escapeElevationDisplayText(agentName);

/**
 * "Approved · python3 /home/…/deploy.py --wait": a resolved row's one line, for its accessible
 * name. The command, not the reason, because two requests with the same reason or program must
 * still read apart; the reason stays in the expanded detail.
 */
export function elevationResolvedSummary(
  label: string,
  display: Pick<ElevationCommandDisplay, "short">,
): string {
  return display.short === "" ? label : `${label} · ${display.short}`;
}

export interface ElevationRequestFact {
  readonly label: "Runs as" | "Directory" | "Capability" | "Lease" | "Caller" | "Host";
  readonly value: string;
  readonly mono: boolean;
}

/**
 * Runs as and Directory, only where they differ from what a reader assumes: root, and the
 * thread's own checkout. With no checkout to compare to, the directory is always shown.
 */
export function elevationRequestFacts(
  view: Pick<ElevationSudoRequestView, "runAs" | "cwd"> &
    Partial<Pick<ElevationSudoRequestView, "runAsGroup">>,
  defaults: { readonly cwd: string | null },
): readonly ElevationRequestFact[] {
  const facts: ElevationRequestFact[] = [];
  const runAsGroup = view.runAsGroup ?? null;
  if (view.runAs !== "root" || runAsGroup !== null) {
    facts.push({
      label: "Runs as",
      value: runAsGroup === null ? view.runAs : `${view.runAs} (group ${runAsGroup})`,
      mono: false,
    });
  }
  const trim = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
  if (defaults.cwd === null || trim(view.cwd) !== trim(escapeElevationDisplayText(defaults.cwd))) {
    facts.push({ label: "Directory", value: view.cwd, mono: true });
  }
  return facts;
}

/** A card's command line and the facts under it, for whichever kind was signed. */
export function elevationRequestDetails(
  decoded: DecodedElevationPayload,
  defaults: { readonly cwd: string | null },
): { readonly command: ElevationCommandDisplay; readonly facts: readonly ElevationRequestFact[] } {
  return isDecodedElevationSudo(decoded)
    ? {
        command: elevationCommandDisplay(decoded.payload),
        facts: elevationRequestFacts(decoded.view, defaults),
      }
    : {
        command: elevationCapabilityDisplay(decoded.view),
        facts: elevationCapabilityFacts(decoded.view),
      };
}

/**
 * Whether a request has no card in a thread, so it is listed at the top of the threads list:
 * T3's own, and ones no live run claimed, such as a capability asked for from a terminal.
 */
export const elevationRequestListedApart = (request: {
  readonly turnItemId: string | null;
}): boolean => request.turnItemId === null;

export interface ElevationAgent {
  readonly driver: ServerProvider["driver"];
  /** Null when only the driver is known and several instances run it. */
  readonly instanceId: ServerProvider["instanceId"] | null;
  readonly iconUrl: ServerProvider["iconUrl"];
  readonly name: string;
}

const agentOf = (provider: ServerProvider): ElevationAgent => ({
  driver: provider.driver,
  instanceId: provider.instanceId,
  iconUrl: provider.iconUrl,
  name: resolveProviderInstanceDisplayName(provider),
});

/**
 * The agent that asked: the provider instance its thread ran on, or else the driver the server
 * found on its process. Null when neither is known here, in which case surfaces show no mark
 * rather than a guess.
 */
export function elevationAgent(
  thread: {
    readonly modelSelection: { readonly instanceId: ServerProvider["instanceId"] };
    readonly runtime: { readonly providerInstanceId: ServerProvider["instanceId"] } | null;
  } | null,
  providers: readonly ServerProvider[],
  driver?: ProviderDriverKind,
): ElevationAgent | null {
  if (thread !== null) {
    const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider !== undefined) return agentOf(provider);
  }
  if (driver === undefined) return null;
  const running = providers.filter((candidate) => candidate.driver === driver);
  if (running.length === 1) return agentOf(running[0]!);
  return {
    driver,
    instanceId: null,
    iconUrl: running[0]?.iconUrl,
    name: resolveProviderInstanceDisplayName({
      driver,
      instanceId: defaultInstanceIdForDriver(driver),
    }),
  };
}

/** Who a card names for a request T3 raised itself, such as the setup test. */
const ELEVATION_T3_NAME = "T3 Code";

/** Under the headline, for a request that reached this flow but matched no thread. */
const ELEVATION_THREAD_NOT_FOUND = "thread not found";

/**
 * The quiet line under a card's headline. An agent's icon leads it, with the agent's name only
 * when the headline is the reason rather than a sentence naming the agent. Agents always run in a
 * thread, so a request with none is one T3 couldn't place, and says so. Pass a null machine where
 * a header above already names it.
 */
export function elevationRequestSource(input: {
  readonly explanation: string | null;
  readonly threadId: string | null;
  readonly raisedByT3: boolean | undefined;
  readonly machine: string | null;
}): {
  /** Lead with the agent's icon, when the agent is known. */
  readonly agentMark: boolean;
  /** Name the agent beside its icon. */
  readonly agentNamed: boolean;
  readonly parts: readonly string[];
} {
  const byT3 = input.raisedByT3 === true;
  const parts = [
    ...(byT3 ? [ELEVATION_T3_NAME] : []),
    ...(input.machine === null ? [] : [input.machine]),
    ...(input.threadId === null && !byT3 ? [ELEVATION_THREAD_NOT_FOUND] : []),
  ];
  return {
    agentMark: !byT3,
    agentNamed: !byT3 && elevationReason(input.explanation) !== null,
    parts,
  };
}

function ordinal(value: number): string {
  const tens = value % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][value % 10] ?? "th");
  return `${value}${suffix}`;
}

/** "4 s ago", coarse enough not to need repainting more than every few seconds. */
function elevationAgo(epochMillis: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - epochMillis) / 1000));
  if (seconds < 1) return "just now";
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

/** How soon `elevationAgo` would read differently, for a surface that keeps it current. */
export function elevationAgoRefreshMs(epochMillis: number, now: number): number {
  return now - epochMillis < 60_000 ? 1_000 : 30_000;
}

/** A request no thread claims counts within its machine's last few minutes, not a turn. */
const seriesScope = (threadId: string | null) =>
  threadId === null ? "in a few minutes" : "this turn";

/**
 * "2nd request this turn · first approved 4 s ago", under the headline from the second request
 * on. `ordinal` is "2nd request", the part a surface may set in the foreground colour.
 */
export function elevationSeriesLine(
  series: ElevationRequestSeries,
  threadId: string | null,
  now: number,
): { readonly ordinal: string; readonly rest: string } {
  const { first } = series;
  const firstText =
    first.elevationStatus === "pending" || first.resolvedAt === undefined
      ? "first still waiting"
      : `first ${first.elevationStatus} ${elevationAgo(first.resolvedAt.epochMilliseconds, now)}`;
  return {
    ordinal: `${ordinal(series.ordinal)} request`,
    rest: ` ${seriesScope(threadId)} · ${firstText}`,
  };
}

/**
 * What a request is called where it isn't quoted: sudo asks for admin, a latch capability for
 * access. A request whose payload didn't decode is taken for sudo, the only kind older servers send.
 */
const elevationRequestNoun = (kind: ElevationRequestView["kind"] | undefined) =>
  kind === "capability" ? "access request" : "admin request";

/** A lock-screen card's title, which names neither the agent nor what it asked for. */
export function elevationHiddenTitle(input: {
  readonly kind: ElevationRequestView["kind"] | undefined;
  readonly machine: string;
}): string {
  const noun = elevationRequestNoun(input.kind);
  return `${noun.charAt(0).toUpperCase()}${noun.slice(1)} on ${input.machine}`;
}

/**
 * A banner's two lines. The first request leads with the card's headline, then its thread and
 * machine; from the second on it says which request this is, the headline moving underneath.
 */
export function elevationNoticeText(input: {
  readonly headline: string;
  /** The signed payload's kind; undefined when it didn't decode. */
  readonly kind: ElevationRequestView["kind"] | undefined;
  readonly series: ElevationRequestSeries | undefined;
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly raisedByT3: boolean | undefined;
  readonly machine: string;
}): { readonly title: string; readonly detail: string } {
  const byT3 = input.raisedByT3 === true;
  if (input.series !== undefined) {
    return {
      title: `${ordinal(input.series.ordinal)} ${elevationRequestNoun(input.kind)} ${seriesScope(input.threadId)}`,
      detail: [input.headline, input.machine].join(" · "),
    };
  }
  const where =
    input.threadId === null
      ? [...(byT3 ? [ELEVATION_T3_NAME] : []), input.machine]
      : [...(input.threadTitle === null ? [] : [input.threadTitle]), input.machine];
  const notFound = input.threadId === null && !byT3 ? [ELEVATION_THREAD_NOT_FOUND] : [];
  return { title: input.headline, detail: [...where, ...notFound].join(" · ") };
}

const ELEVATION_FAILURE_MESSAGES: Record<OrchestrationV2ElevationRequestFailure, string> = {
  too_large: "Too long to approve on a device; use the terminal.",
  invalid_encoding: "The command has text that can't be shown faithfully; use the terminal.",
  bad_signature: "The device's signature didn't verify.",
};

export type ElevationRequestStatusView =
  | { readonly kind: "pending"; readonly label: string }
  | {
      readonly kind: "approved" | "denied" | "expired" | "cancelled";
      /** "Approved", "Denied", "Expired" or "Cancelled". */
      readonly label: string;
      /** When it ended, for the collapsed row: "1:18 PM". */
      readonly time: string;
      /** How and when it ended: "Approved on this phone · 1:18 PM · finished". */
      readonly how: string;
      /** Why the module refused it, when it did. */
      readonly detail: string | null;
    };

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** The same status words on every surface, for rows that show a request after it ended. */
export function elevationRequestStatusView(
  item: Pick<ElevationRequestItem, "elevationStatus" | "failure" | "resolvedBy"> & {
    readonly completedAt?: ElevationRequestItem["completedAt"];
    readonly updatedAt: ElevationRequestItem["updatedAt"];
  },
  options: {
    /** The approved command's run has ended. */
    readonly finished: boolean;
    /** The approver on this client; null on clients without one. */
    readonly here?: ElevationApproverHere | null;
    /** This approver denied it, for servers that don't record the denying device. */
    readonly deniedHere?: boolean;
  },
): ElevationRequestStatusView {
  if (item.elevationStatus === "pending") return { kind: "pending", label: "Waiting for approval" };
  const time = timeFormat.format((item.completedAt ?? item.updatedAt).epochMilliseconds);
  const detail = item.failure === undefined ? null : ELEVATION_FAILURE_MESSAGES[item.failure];
  const approvedOn = answeredOn(item.resolvedBy, options.here);
  switch (item.elevationStatus) {
    case "approved":
      // "Approved" stays the status after the run ends; only the detail says it finished.
      return {
        kind: "approved",
        label: "Approved",
        time,
        how: `Approved${approvedOn} · ${time}${options.finished ? " · finished" : ""}`,
        detail,
      };
    case "denied":
      return {
        kind: "denied",
        label: "Denied",
        time,
        how: `Denied${options.deniedHere ? ` on ${HERE_WORDS[options.here?.kind ?? "phone"]}` : approvedOn} · ${time}`,
        detail,
      };
    case "expired":
      return {
        kind: "expired",
        label: "Expired",
        time,
        how: `${ELEVATION_EXPIRED_TEXT} · ${time}`,
        detail,
      };
    case "cancelled":
      return { kind: "cancelled", label: "Cancelled", time, how: `Cancelled · ${time}`, detail };
  }
}

const projectedItemKey = (
  row: Pick<OrchestrationV2ProjectedTurnItem, "sourceThreadId">,
  id: string,
) => `${row.sourceThreadId}:${id}`;

export interface ElevationCommandRows {
  /** The agent's command row each settled request takes over, by `elevationCommandRowKey`. */
  readonly commandFor: ReadonlyMap<string, OrchestrationV2ProjectedTurnItem>;
  /** `elevationCommandRowKey` of each command row a request took over. */
  readonly hidden: ReadonlySet<string>;
}

export function elevationCommandRowKey(row: OrchestrationV2ProjectedTurnItem): string {
  return projectedItemKey(row, row.sourceItemId);
}

/** `elevationCommandRowKey` of the command row the server linked this request to, if any. */
export function elevationLinkedCommandKey(row: OrchestrationV2ProjectedTurnItem): string | null {
  const { item } = row;
  return item.type === "elevation_request" &&
    item.kind === "sudo" &&
    item.commandItemId !== undefined
    ? projectedItemKey(row, item.commandItemId)
    : null;
}

/**
 * One row per sudo: a settled request takes over the command row the server linked it to
 * (`commandItemId`), staying where its card was; a pending one leaves the command row alone.
 * Only the first request linked to a command merges: in `sudo a && sudo b` the second keeps its own.
 * `besideCards` holds command rows whose card is still on screen, so both can ease out together.
 */
export function elevationCommandRows(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  besideCards: ReadonlySet<string> = new Set(),
): ElevationCommandRows {
  const commandFor = new Map<string, OrchestrationV2ProjectedTurnItem>();
  const hidden = new Set<string>();
  let commands: Map<string, OrchestrationV2ProjectedTurnItem> | null = null;
  const claimed = new Set<string>();
  for (const row of rows) {
    const { item } = row;
    const commandKey = elevationLinkedCommandKey(row);
    if (commandKey === null || claimed.has(commandKey)) continue;
    claimed.add(commandKey);
    if (item.type !== "elevation_request" || item.elevationStatus === "pending") continue;
    commands ??= new Map(
      rows.flatMap((candidate) =>
        candidate.item.type === "command_execution"
          ? [[elevationCommandRowKey(candidate), candidate] as const]
          : [],
      ),
    );
    const command = commands.get(commandKey);
    if (command === undefined) continue;
    commandFor.set(elevationCommandRowKey(row), command);
    if (!besideCards.has(commandKey)) hidden.add(commandKey);
  }
  return { commandFor, hidden };
}

/** The merged command has returned, so an approved request's row can say it finished. */
export function elevationCommandFinished(command: OrchestrationV2ProjectedTurnItem): boolean {
  const { status } = command.item;
  return status !== "pending" && status !== "running" && status !== "waiting";
}

export interface ElevationEndedView {
  readonly kind: ElevationEndedRequest["elevationStatus"];
  readonly text: string;
}

/**
 * "Approved on Pixel": the last moment of a card whose request ended elsewhere, before it leaves.
 * A request with no thread has no row to settle into, so this line is all that says how it went.
 */
export function elevationEndedLine(
  ended: Pick<ElevationEndedRequest, "elevationStatus" | "resolvedBy">,
  here: ElevationApproverHere | null,
): ElevationEndedView {
  const on = answeredOn(ended.resolvedBy, here);
  switch (ended.elevationStatus) {
    case "approved":
      return { kind: "approved", text: `Approved${on}` };
    case "denied":
      return { kind: "denied", text: `Denied${on}` };
    case "expired":
      return { kind: "expired", text: "Expired" };
    case "cancelled":
      return { kind: "cancelled", text: "Cancelled" };
  }
}

/** The display fields the server mirrored, for sudo items that have no payload to decode. */
export function elevationRequestFallbackView(
  item: Pick<ElevationSudoRequestItem, "argv" | "runAs" | "cwd" | "host" | "warnings">,
): Pick<ElevationSudoRequestView, "host" | "runAs" | "commandArgv" | "cwd" | "warnings"> {
  return {
    host: escapeElevationDisplayText(item.host),
    runAs: escapeElevationDisplayText(item.runAs ?? "root"),
    commandArgv: item.argv.map(escapeElevationDisplayText),
    cwd: escapeElevationDisplayText(item.cwd),
    // `arg` indexes the payload's `command.argv`, but the item mirrors sudo's own argv.
    warnings: item.warnings.map((warning) => ({
      code: warning.code,
      message: warningMessage(warning, []),
    })),
  };
}

/** The capability the server mirrored, for history whose payload no longer decodes. */
function elevationCapabilityFallbackView(item: ElevationCapabilityRequestItem) {
  const { capability } = item;
  return {
    host: escapeElevationDisplayText(item.host),
    id: escapeElevationDisplayText(capability.id),
    verb: escapeElevationDisplayText(capability.verb),
    target: escapeElevationDisplayText(capability.target),
    methods: capability.methods.map(escapeElevationDisplayText),
    leaseTtlSecs: capability.leaseTtlSecs,
    maxUses: capability.maxUses,
    callerUid: null,
  };
}

/** What a thread's card and row show for one request, whichever kind it is. */
export interface ElevationItemDisplay {
  readonly headline: string;
  readonly host: string;
  readonly command: ElevationCommandDisplay;
  readonly facts: readonly ElevationRequestFact[];
  readonly warnings: readonly ElevationWarningView[];
  readonly enroll: ElevationEnrollView | null;
  /** The agent's reason from its tool call; latch passes none on. */
  readonly explanation: string | null;
  readonly changes: ElevationSudoRequestItem["changes"] | null;
}

/**
 * Renders from the signed payload when it decoded as the item's kind, else from what the server
 * mirrored, which only history shows: a card that signs needs `decoded` to succeed.
 */
export function elevationItemDisplay(input: {
  readonly item: ElevationRequestItem;
  /** `decodeElevationItemPayload(item)`, kept by the caller so its bytes stay stable. */
  readonly decoded: ReturnType<typeof decodeElevationItemPayload>;
  readonly cwd: string | null;
  readonly agentName: string | null;
}): ElevationItemDisplay {
  const { item, decoded } = input;
  const explanation = item.kind === "sudo" ? item.explanation : null;
  const changes = item.kind === "sudo" ? (item.changes ?? null) : null;
  const headline = elevationHeadline({
    explanation,
    decoded: decoded ?? Result.fail("invalid"),
    agentName: input.agentName,
  });
  if (decoded !== null && Result.isSuccess(decoded)) {
    const { view } = decoded.success;
    return {
      headline,
      host: view.host,
      ...elevationRequestDetails(decoded.success, { cwd: input.cwd }),
      warnings: view.warnings,
      enroll: view.enroll,
      explanation,
      changes,
    };
  }
  if (item.kind === "capability") {
    const view = elevationCapabilityFallbackView(item);
    return {
      headline: `${elevationAgentLabel(input.agentName)} wants ${view.id}`,
      host: view.host,
      command: elevationCapabilityDisplay(view),
      facts: elevationCapabilityFacts(view),
      warnings: [],
      enroll: null,
      explanation,
      changes,
    };
  }
  const view = elevationRequestFallbackView(item);
  return {
    headline,
    host: view.host,
    command: elevationCommandDisplay({ command: { argv: item.argv } }),
    facts: elevationRequestFacts(view, { cwd: input.cwd }),
    warnings: view.warnings,
    // Unsigned fallbacks never claim to be an enrollment.
    enroll: null,
    explanation,
    changes,
  };
}

/** A request's one line in plain text: sudo's argv, or the capability and its target. */
export function elevationItemSummary(item: ElevationRequestItem): string {
  if (item.kind === "sudo") return item.argv.map(escapeElevationDisplayText).join(" ");
  const view = elevationCapabilityFallbackView(item);
  return `${view.id} · ${elevationCapabilityDisplay(view).short}`;
}

/** One signer key per environment and user; the Android module rejects other aliases. */
export function elevationKeyAlias(environmentId: EnvironmentId, user: string): string {
  return `t3-elevation:${encodeURIComponent(environmentId)}:${encodeURIComponent(user)}`;
}

const USER_FACING_FAILURE_TAGS = new Set(["ElevationError", "EnvironmentAuthorizationError"]);

/** Only known server errors pass their message through; everything else gets generic copy. */
export function elevationFailureMessage(failure: unknown, fallback: string): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    const detail =
      "detail" in failure && typeof failure.detail === "string" && failure.detail.trim() !== ""
        ? ` ${failure.detail.trim()}`
        : "";
    return `${failure.message}${detail}`;
  }
  return fallback;
}

/**
 * Who can approve a change made through sudo. Without an enrolled device only
 * the password can; setup alone can fall back to a terminal command instead.
 */
export function elevationSudoApproval(status: Pick<ElevationStatus, "ownsApprovals" | "devices">): {
  readonly passwordRequired: boolean;
  readonly testUnavailableReason: string | null;
} {
  const enrolled = status.devices.length > 0;
  return {
    passwordRequired: status.ownsApprovals && !enrolled,
    testUnavailableReason: enrolled ? null : "Add a phone first; the test is approved on a phone.",
  };
}
