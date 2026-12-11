import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64Url from "effect/encoding/Base64Url";

import {
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

// Formats are specified in docs/internals/device-approval.md; the shared test
// vectors in packages/contracts/test-vectors/device-approval.json pin them.

const ELEVATION_PAYLOAD_MAX_BYTES = 16384;

/** Signatures over a `sudo` payload cover the ASCII bytes of this context, then the payload bytes. */
export const ELEVATION_SIGNATURE_CONTEXT = "t3-elevation-v1\0";
/**
 * latchd's capability leases sign under their own context, so a signature for one verifier can
 * never be replayed to the other.
 */
export const ELEVATION_CAPABILITY_SIGNATURE_CONTEXT = "latch-capability-v1\0";
const ELEVATION_MAX_WINDOW_SECONDS = 300;

const base64UrlOfLength = (length: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^[A-Za-z0-9_-]{${length}}$`)));

/** Unpadded base64url. */
export const ElevationBase64Url = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]*$/),
  Schema.makeFilter((value) => value.length % 4 !== 1),
);

/** First 16 bytes of SHA-256(SPKI DER), base64url. */
export const ElevationKeyId = base64UrlOfLength(22);
export type ElevationKeyId = typeof ElevationKeyId.Type;

export const ElevationRequestId = TrimmedNonEmptyString.pipe(Schema.brand("ElevationRequestId"));
export type ElevationRequestId = typeof ElevationRequestId.Type;

const Bytes32 = base64UrlOfLength(43);
const isBytes32 = Schema.is(Bytes32);

export const ElevationWarning = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^[a-z_]{1,64}$/)),
  arg: Schema.optionalKey(NonNegativeInt),
});
export type ElevationWarning = typeof ElevationWarning.Type;

const withinElevationWindow = Schema.makeFilter(
  (payload: { readonly issuedAt: number; readonly expiresAt: number }) =>
    payload.expiresAt > payload.issuedAt &&
    payload.expiresAt - payload.issuedAt <= ELEVATION_MAX_WINDOW_SECONDS,
);

export const ElevationSudoPayload = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("sudo"),
  nonce: Bytes32,
  issuedAt: NonNegativeInt,
  expiresAt: NonNegativeInt,
  host: Schema.Struct({ name: Schema.String, machineId: Bytes32 }),
  user: Schema.String,
  uid: NonNegativeInt,
  runAs: Schema.String,
  runAsGroup: Schema.NullOr(Schema.String),
  argv: Schema.Array(Schema.String),
  command: Schema.Struct({
    argv: Schema.Array(Schema.String),
    resolvedPath: Schema.NullOr(Schema.String),
    warnings: Schema.Array(ElevationWarning),
  }),
  cwd: Schema.String,
  service: Schema.String,
  keyIds: Schema.Array(ElevationKeyId),
  /**
   * The kernel session the approval also covers: up to `maxUses` other sudos
   * written in `command` pass without the phone while its leader lives,
   * within the window. Absent when only this sudo is approved.
   */
  session: Schema.optionalKey(
    Schema.Struct({
      id: PositiveInt,
      leaderStart: NonNegativeInt,
      maxUses: NonNegativeInt,
      /** The session leader's `-c` string, read from the kernel. Older modules omit it. */
      command: Schema.optionalKey(Schema.String),
    }),
  ),
}).check(withinElevationWindow);
export type ElevationSudoPayload = typeof ElevationSudoPayload.Type;

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

/** What a signed capability lets the caller do, for how long and how often. */
export const ElevationCapability = Schema.Struct({
  /** latch's catalog name, such as `cloudflare.dns.write`. */
  id: NonEmptyString,
  /** How latchd exercises it, such as `http_proxy`. */
  verb: NonEmptyString,
  /** The exact URL pattern, host or command it reaches. */
  target: NonEmptyString,
  /** HTTP methods it allows; empty for verbs that have none. */
  methods: Schema.Array(NonEmptyString),
  leaseTtlSecs: PositiveInt,
  maxUses: PositiveInt,
});
export type ElevationCapability = typeof ElevationCapability.Type;

/**
 * A lease latchd mints only with a signature over `latch-capability-v1\0 || payload`. latchd builds
 * the bytes and keeps the nonce; T3 only relays them.
 */
export const ElevationCapabilityPayload = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("capability"),
  nonce: Bytes32,
  issuedAt: NonNegativeInt,
  expiresAt: NonNegativeInt,
  host: Schema.Struct({ name: Schema.String, machineId: Bytes32 }),
  /** latchd's own signing key, base64url of 16 bytes. */
  brokerKeyId: base64UrlOfLength(22),
  user: Schema.String,
  /** The uid of the process that asked latchd, usually the agent's. */
  callerUid: NonNegativeInt,
  /** The T3 thread the agent runs in, as latchd learned it from the caller. */
  sessionId: Schema.String,
  capability: ElevationCapability,
  keyIds: Schema.Array(ElevationKeyId),
}).check(withinElevationWindow);
export type ElevationCapabilityPayload = typeof ElevationCapabilityPayload.Type;

export const ElevationPayload = Schema.Union([ElevationSudoPayload, ElevationCapabilityPayload]);
export type ElevationPayload = typeof ElevationPayload.Type;
export type ElevationPayloadKind = ElevationPayload["kind"];

/** The context a signature over a payload of this kind covers first. */
const elevationSignatureContext = (kind: ElevationPayloadKind): string =>
  kind === "capability" ? ELEVATION_CAPABILITY_SIGNATURE_CONTEXT : ELEVATION_SIGNATURE_CONTEXT;

/** `context || payload`: what an `es256-der` key signs and a passkey's challenge hashes. */
export function elevationSignedMessage(
  kind: ElevationPayloadKind,
  payloadBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const context = new TextEncoder().encode(elevationSignatureContext(kind));
  const message = new Uint8Array(context.length + payloadBytes.length);
  message.set(context);
  message.set(payloadBytes, context.length);
  return message;
}

export type ElevationPayloadDecodeFailure =
  | "too_large"
  | "invalid_json"
  | "unsupported_version"
  | "unknown_kind"
  | "invalid";

// An unknown field could carry meaning a client would sign without showing.
const decodeSudoFields = Schema.decodeUnknownResult(ElevationSudoPayload, {
  onExcessProperty: "error",
});
const decodeCapabilityFields = Schema.decodeUnknownResult(ElevationCapabilityPayload, {
  onExcessProperty: "error",
});

/** Each object's keys in their signed order; arrays apply their entry to every element. */
interface KeyOrder {
  readonly [key: string]: KeyOrder | null;
}

const HOST_KEYS: KeyOrder = { name: null, machineId: null };
const SUDO_KEYS: KeyOrder = {
  v: null,
  kind: null,
  nonce: null,
  issuedAt: null,
  expiresAt: null,
  host: HOST_KEYS,
  user: null,
  uid: null,
  runAs: null,
  runAsGroup: null,
  argv: null,
  command: { argv: null, resolvedPath: null, warnings: { code: null, arg: null } },
  cwd: null,
  service: null,
  keyIds: null,
  session: { id: null, leaderStart: null, maxUses: null, command: null },
};
const CAPABILITY_KEYS: KeyOrder = {
  v: null,
  kind: null,
  nonce: null,
  issuedAt: null,
  expiresAt: null,
  host: HOST_KEYS,
  brokerKeyId: null,
  user: null,
  callerUid: null,
  sessionId: null,
  capability: {
    id: null,
    verb: null,
    target: null,
    methods: null,
    leaseTtlSecs: null,
    maxUses: null,
  },
  keyIds: null,
};

/** The schema already rejects missing and extra keys, so an in-order subsequence is exact. */
function inKeyOrder(value: unknown, order: KeyOrder): boolean {
  if (Array.isArray(value)) return value.every((item) => inKeyOrder(item, order));
  if (typeof value !== "object" || value === null) return true;
  const expected = Object.keys(order);
  let position = 0;
  for (const [key, child] of Object.entries(value)) {
    const index = expected.indexOf(key, position);
    if (index === -1) return false;
    position = index + 1;
    const nested = order[key];
    if (nested !== null && nested !== undefined && !inKeyOrder(child, nested)) return false;
  }
  return true;
}

/** Decodes payload bytes for display. Clients that sign render only from the result. */
export function decodeElevationPayload(
  bytes: Uint8Array,
): Result.Result<ElevationPayload, ElevationPayloadDecodeFailure> {
  if (bytes.length > ELEVATION_PAYLOAD_MAX_BYTES) return Result.fail("too_large");
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return Result.fail("invalid_json");
  }
  const text = new TextDecoder().decode(bytes);
  // Re-encoding catches invalid UTF-8 without relying on the decoder's
  // `fatal` option, which not every JS runtime honours.
  const reencoded = new TextEncoder().encode(text);
  if (reencoded.length !== bytes.length || reencoded.some((byte, i) => byte !== bytes[i])) {
    return Result.fail("invalid_json");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return Result.fail("invalid_json");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return Result.fail("invalid_json");
  }
  if (!("v" in json) || json.v !== 1) return Result.fail("unsupported_version");
  const kind = "kind" in json ? json.kind : undefined;
  if (kind !== "sudo" && kind !== "capability") return Result.fail("unknown_kind");
  const decoded: Result.Result<ElevationPayload, unknown> =
    kind === "sudo" ? decodeSudoFields(json) : decodeCapabilityFields(json);
  if (Result.isFailure(decoded)) return Result.fail("invalid");
  if (!inKeyOrder(json, kind === "sudo" ? SUDO_KEYS : CAPABILITY_KEYS)) {
    return Result.fail("invalid");
  }
  return Result.succeed(decoded.success);
}

const isElevationBase64Url = Schema.is(ElevationBase64Url);

/** Decodes unpadded base64url; null when the text is not strictly that. */
export function decodeElevationBase64Url(text: string): Uint8Array | null {
  if (!isElevationBase64Url(text)) return null;
  return Result.getOrNull(Base64Url.decode(text));
}

// The explicit ranges are the Default_Ignorable_Code_Point characters outside
// Cf, plus U+2800 (braille blank). Spelled out because not every JS engine
// clients run on knows that property.
const DISPLAY_ESCAPED =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Zs}\\\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFFA0\uFFF0-\uFFF8\u{E0000}-\u{E0FFF}]/u;

/** Makes controls, bidi, zero-width, blank and look-alike characters visible. */
export function escapeElevationDisplayText(text: string): string {
  let out = "";
  for (const char of text) {
    if (char === " " || !DISPLAY_ESCAPED.test(char)) out += char;
    else if (char === "\\") out += "\\\\";
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else out += `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`;
  }
  return out;
}

const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `XXXXX-XXXXX` from SHA-256(SPKI DER); callers hash with their platform's crypto. */
export function elevationComparisonCode(spkiSha256: Uint8Array): string {
  let bits = 0n;
  for (let index = 0; index < 7; index++) bits = (bits << 8n) | BigInt(spkiSha256[index] ?? 0);
  bits >>= 6n;
  let code = "";
  for (let index = 9; index >= 0; index--) {
    code += CROCKFORD_BASE32[Number((bits >> BigInt(index * 5)) & 31n)];
  }
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export function elevationKeyIdFromSpkiSha256(spkiSha256: Uint8Array): ElevationKeyId {
  return Base64Url.encode(spkiSha256.subarray(0, 16));
}

/** Where a passkey signs: assertions must come from exactly this origin, for this rpId. */
export interface ElevationWebauthnSite {
  readonly rpId: string;
  /** `scheme://host[:port]`, as browsers write it into clientDataJSON. */
  readonly origin: string;
}

export interface ElevationEnrollCommand {
  readonly user: string;
  readonly label: string;
  readonly publicKey: string;
  /** The phone's attestation challenge; null with `--unattested`. */
  readonly challenge: string | null;
  readonly allowDevAttestation: boolean;
  readonly allowTestAttestation: boolean;
  /** Nothing proves where the key lives: a Mac's Secure Enclave key, or a passkey. */
  readonly unattested: boolean;
  /** `--rp-id` and `--origin`: a passkey that signs only on this site. */
  readonly site: ElevationWebauthnSite | null;
}

/** Where install leaves the root-owned helper; the only copy the server runs once installed. */
export const ELEVATION_HELPER_INSTALL_PATH = "/usr/local/lib/t3-elevation/t3-elevation";

const ENROLL_VALUE_OPTIONS = {
  "--user": "user",
  "--label": "label",
  "--public-key": "publicKey",
  "--challenge": "challenge",
  "--rp-id": "rpId",
  "--origin": "origin",
} as const;

const isWebauthnHost = (text: string) =>
  text.length > 0 &&
  text.length <= 253 &&
  text
    .split(".")
    .every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) &&
  !/^\d+$/.test(text.split(".").at(-1) ?? "");

/**
 * The origin exactly as a browser serializes it: `https://host[:port]`, or
 * `http://localhost[:port]`, with no default port, path or trailing slash; and
 * an rpId that is that host or a parent of it. The helper checks the same
 * (`webauthn_site` in native/t3-elevation/src/enroll.rs).
 */
export function elevationWebauthnSite(rpId: string, origin: string): ElevationWebauthnSite | null {
  const match = /^(https?):\/\/([^:/]*)(?::(\d+))?$/.exec(origin);
  if (match === null) return null;
  const [, scheme, host = "", port] = match;
  if (scheme === "http" && host !== "localhost") return null;
  if (port !== undefined) {
    const value = Number(port);
    if (port.startsWith("0") || value > 65535) return null;
    if (port === (scheme === "https" ? "443" : "80")) return null;
  }
  if (!isWebauthnHost(host) || !isWebauthnHost(rpId)) return null;
  if (host !== rpId && !host.endsWith(`.${rpId}`)) return null;
  return { rpId, origin };
}

/**
 * The enroll grammar the helper accepts, run from its installed root-owned
 * copy. A match makes clients show "Add device" with the comparison code;
 * anything else renders as a plain command. A copy its owner can replace
 * after approval could enroll any key, so it never gets the "Add device" screen.
 */
export function parseElevationEnrollCommand(
  payload: ElevationSudoPayload,
): ElevationEnrollCommand | null {
  const { resolvedPath, warnings } = payload.command;
  if (resolvedPath !== ELEVATION_HELPER_INSTALL_PATH) return null;
  if (warnings.some((warning) => warning.code === "user_writable_program")) return null;
  const [program, subcommand, ...rest] = payload.command.argv;
  if (program === undefined || program.split("/").at(-1) !== "t3-elevation") return null;
  if (subcommand !== "enroll") return null;
  const values: Partial<
    Record<(typeof ENROLL_VALUE_OPTIONS)[keyof typeof ENROLL_VALUE_OPTIONS], string>
  > = {};
  let allowDevAttestation = false;
  let allowTestAttestation = false;
  let unattested = false;
  for (let index = 0; index < rest.length; index++) {
    const option = rest[index];
    if (option === "--allow-dev-attestation" || option === "--allow-test-attestation") {
      // The helper takes at most one of the two.
      if (allowDevAttestation || allowTestAttestation) return null;
      if (option === "--allow-dev-attestation") allowDevAttestation = true;
      else allowTestAttestation = true;
      continue;
    }
    if (option === "--unattested") {
      if (unattested) return null;
      unattested = true;
      continue;
    }
    if (option === undefined || !Object.hasOwn(ENROLL_VALUE_OPTIONS, option)) return null;
    const field = ENROLL_VALUE_OPTIONS[option as keyof typeof ENROLL_VALUE_OPTIONS];
    const value = rest[index + 1];
    if (value === undefined || values[field] !== undefined) return null;
    values[field] = value;
    index++;
  }
  const { user, label, publicKey, challenge, rpId, origin } = values;
  if (user === undefined || label === undefined || publicKey === undefined) return null;
  if (decodeElevationBase64Url(publicKey) === null) return null;
  const common = { user, label, publicKey, allowDevAttestation, allowTestAttestation };
  if (unattested) {
    // Nothing to attest, so no challenge and no attestation option.
    if (challenge !== undefined || allowDevAttestation || allowTestAttestation) return null;
    if ((rpId === undefined) !== (origin === undefined)) return null;
    const site =
      rpId === undefined || origin === undefined ? null : elevationWebauthnSite(rpId, origin);
    if (rpId !== undefined && site === null) return null;
    return { ...common, challenge: null, unattested, site };
  }
  if (challenge === undefined || !isBytes32(challenge)) return null;
  if (rpId !== undefined || origin !== undefined) return null;
  return { ...common, challenge, unattested, site: null };
}

export const ElevationSignedResponse = Schema.Struct({
  keyId: ElevationKeyId,
  alg: Schema.Literals(["es256-der", "webauthn-es256"]),
  signature: ElevationBase64Url,
  webauthn: Schema.optionalKey(
    Schema.Struct({ authenticatorData: ElevationBase64Url, clientDataJSON: ElevationBase64Url }),
  ),
});
export type ElevationSignedResponse = typeof ElevationSignedResponse.Type;

/** Deny carries no signature: a forged deny is only a denial of service. */
export const ElevationRespondInput = Schema.Union([
  Schema.Struct({
    requestId: ElevationRequestId,
    decision: Schema.Literal("deny"),
    /** The denying phone's key, so its row reads "Denied on this phone". Names only; proves nothing. */
    keyId: Schema.optionalKey(ElevationKeyId),
  }),
  Schema.Struct({
    requestId: ElevationRequestId,
    decision: Schema.Literal("approve"),
    ...ElevationSignedResponse.fields,
  }),
]);
export type ElevationRespondInput = typeof ElevationRespondInput.Type;

export const ElevationRequestStatus = Schema.Literals([
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
]);
export type ElevationRequestStatus = typeof ElevationRequestStatus.Type;

export const ElevationResolvedBy = Schema.Struct({
  deviceLabel: Schema.String,
  /** The approving key, or the enrolled key a phone named when it denied. */
  keyId: Schema.optionalKey(ElevationKeyId),
});
export type ElevationResolvedBy = typeof ElevationResolvedBy.Type;

/**
 * This request is not the first of its turn, or, with no thread, of its machine within a few
 * minutes. A script's second sudo otherwise reads as the first one still waiting.
 */
export const ElevationRequestSeries = Schema.Struct({
  /** 2 for the second request. */
  ordinal: PositiveInt,
  first: Schema.Struct({
    elevationStatus: ElevationRequestStatus,
    /** Absent while the first still waits. */
    resolvedAt: Schema.optionalKey(Schema.DateTimeUtc),
  }),
});
export type ElevationRequestSeries = typeof ElevationRequestSeries.Type;

/** A waiting request, including ones attributed to no thread. */
export const ElevationPendingRequest = Schema.Struct({
  requestId: ElevationRequestId,
  threadId: Schema.NullOr(ThreadId),
  turnItemId: Schema.NullOr(TurnItemId),
  payload: ElevationBase64Url,
  explanation: Schema.NullOr(Schema.String),
  /** The agent's shell command line from its tool call; unverified. */
  agentCommand: Schema.optionalKey(Schema.String),
  changes: Schema.optionalKey(
    Schema.Struct({ files: NonNegativeInt, additions: NonNegativeInt, deletions: NonNegativeInt }),
  ),
  /**
   * The provider that runs the asking agent, from its process. Set even when no thread could be
   * told apart, so the card can still name the agent. Older servers omit it.
   */
  driver: Schema.optionalKey(ProviderDriverKind),
  /** T3 raised this sudo itself, such as the setup test or removing a phone. */
  raisedByT3: Schema.optionalKey(Schema.Boolean),
  /** Absent for the first request. */
  series: Schema.optionalKey(ElevationRequestSeries),
  createdAt: Schema.DateTimeUtc,
});
export type ElevationPendingRequest = typeof ElevationPendingRequest.Type;

/** How a request that left the pending set ended. */
export const ElevationEndedRequest = Schema.Struct({
  requestId: ElevationRequestId,
  elevationStatus: Schema.Literals(["approved", "denied", "expired", "cancelled"]),
  /** The device that answered; null when none did or it didn't say. */
  resolvedBy: Schema.NullOr(ElevationResolvedBy),
});
export type ElevationEndedRequest = typeof ElevationEndedRequest.Type;

/** Each stream element is the complete current set. */
export const ElevationPendingRequests = Schema.Struct({
  requests: Schema.Array(ElevationPendingRequest),
  /**
   * The last few requests that left the set, newest last, so a client still showing one can say
   * how it ended. A request with no thread has no turn item to say it. Older servers omit it.
   */
  ended: Schema.optionalKey(Schema.Array(ElevationEndedRequest)),
});
export type ElevationPendingRequests = typeof ElevationPendingRequests.Type;

/**
 * Where a key lives. Phones attest StrongBox or TEE (`software` only with test attestation); a
 * Mac's `secure_enclave` key and a browser's `webauthn` passkey are enrolled unattested.
 */
export const ElevationSecurityLevel = Schema.Literals([
  "strongbox",
  "tee",
  "software",
  "secure_enclave",
  "webauthn",
]);
export type ElevationSecurityLevel = typeof ElevationSecurityLevel.Type;

/** What approves: the Android app, a Mac's Touch ID, or a browser's passkey. */
export const ElevationApproverKind = Schema.Literals(["phone", "mac", "browser"]);
export type ElevationApproverKind = typeof ElevationApproverKind.Type;

/** Only the Android app attests, so an unattested key is a Mac's or a browser's. */
export const elevationApproverKind = (
  securityLevel: ElevationSecurityLevel,
): ElevationApproverKind =>
  securityLevel === "webauthn" ? "browser" : securityLevel === "secure_enclave" ? "mac" : "phone";

export const ElevationWebauthnBinding = Schema.Struct({
  rpId: TrimmedNonEmptyString,
  origin: TrimmedNonEmptyString,
  /** base64url; approvals pass it in `allowCredentials`. */
  credentialId: ElevationBase64Url.check(Schema.isMinLength(2), Schema.isMaxLength(1364)),
});
export type ElevationWebauthnBinding = typeof ElevationWebauthnBinding.Type;

/**
 * A passkey being enrolled: its site, plus the registration's authenticator data, whose BE flag
 * says whether it can sync. Unsigned with `attestation: "none"`, so it only stops an honest
 * mistake early; the module refusing BE in every assertion is the guarantee.
 */
export const ElevationWebauthnEnrollment = Schema.Struct({
  ...ElevationWebauthnBinding.fields,
  authenticatorData: ElevationBase64Url,
});
export type ElevationWebauthnEnrollment = typeof ElevationWebauthnEnrollment.Type;

const AUTHENTICATOR_DATA_FLAGS = { BE: 0x08, AT: 0x40 } as const;

/**
 * Why a passkey's registration can't be enrolled: `synced` when it is backup eligible, so it can
 * sync to devices nobody enrolled, which the machine accepts only with `allowSyncedPasskeys`;
 * `invalid` when its authenticator data isn't for this site or doesn't carry this credential. The
 * helper checks the same (`check_registration` in native/t3-elevation/src/enroll.rs).
 */
export function elevationWebauthnRegistrationRefusal(input: {
  readonly authenticatorData: Uint8Array;
  /** SHA-256 of the rpId; callers hash with their platform's crypto. */
  readonly rpIdHash: Uint8Array;
  readonly credentialId: Uint8Array;
}): "synced" | "invalid" | null {
  const data = input.authenticatorData;
  // rpIdHash, flags, signCount, then the attested credential: AAGUID and the ID's length.
  const idStart = 37 + 16 + 2;
  if (data.length < idStart || input.rpIdHash.length !== 32) return "invalid";
  if (!input.rpIdHash.every((byte, index) => byte === data[index])) return "invalid";
  const flags = data[32] ?? 0;
  if ((flags & AUTHENTICATOR_DATA_FLAGS.AT) === 0) return "invalid";
  const idLength = ((data[53] ?? 0) << 8) | (data[54] ?? 0);
  const id = data.subarray(idStart, idStart + idLength);
  if (
    idLength !== input.credentialId.length ||
    id.length !== idLength ||
    !id.every((byte, index) => byte === input.credentialId[index])
  ) {
    return "invalid";
  }
  return (flags & AUTHENTICATOR_DATA_FLAGS.BE) === 0 ? null : "synced";
}

/** A registration's AAGUID as a lowercase UUID; null when absent or zeroed, as `attestation: "none"` may. */
export function elevationWebauthnAaguid(authenticatorData: Uint8Array): string | null {
  const aaguid = authenticatorData.subarray(37, 53);
  if (aaguid.length !== 16 || aaguid.every((byte) => byte === 0)) return null;
  const hex = Array.from(aaguid, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Well-known passkey providers by AAGUID, as passkeydeveloper/passkey-authenticator-aaguids
 * (aaguid.json at 22c5ac904d) names them. Only entries checked against that list belong here.
 */
const PASSKEY_PROVIDERS: Readonly<Record<string, string>> = {
  "d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
  "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
  "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Password Manager",
  "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "Apple Passwords",
  "531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
  "50726f74-6f6e-5061-7373-50726f746f6e": "Proton Pass",
  "adce0002-35bc-c60a-648b-0b25f1f05503": "Chrome on Mac",
  "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
  "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
  "6028b017-b1d4-4c02-b4b3-afcdafc96bb2": "Windows Hello",
};

/** The password manager or platform an AAGUID names; null for one this table doesn't know. */
export const elevationPasskeyProvider = (aaguid: string | null | undefined): string | null =>
  (aaguid === null || aaguid === undefined ? undefined : PASSKEY_PROVIDERS[aaguid]) ?? null;

/** The setting's name wherever a client points to it. */
export const ELEVATION_SYNCED_PASSKEYS_SETTING = "Allow passkeys from password managers";

/**
 * Why a synced passkey wasn't set up, and the two ways forward. `saveTo` names where a
 * device-bound passkey goes, when the browser knows ("Windows Hello").
 */
export function elevationSyncedPasskeyRefusal(input: {
  readonly provider: string | null;
  readonly saveTo?: string;
}): string {
  const first =
    input.provider === null
      ? "That passkey syncs to your other devices."
      : `${input.provider} saved this passkey and syncs it to your other devices.`;
  return `${first} To use it, turn on ${ELEVATION_SYNCED_PASSKEYS_SETTING} under Details, or set up again and save it to ${input.saveTo ?? "this device"}.`;
}

export const ElevationDevice = Schema.Struct({
  keyId: ElevationKeyId,
  label: Schema.String,
  securityLevel: ElevationSecurityLevel,
  /** Older servers omit it; their devices are all phones. */
  kind: Schema.optionalKey(ElevationApproverKind),
  /** Set for a browser's passkey. */
  webauthn: Schema.optionalKey(ElevationWebauthnBinding),
  /** A passkey a password manager syncs; it approves only while `allowSyncedPasskeys` is on. */
  synced: Schema.optionalKey(Schema.Boolean),
  /** The password manager that holds the passkey, when its AAGUID is a known one. */
  provider: Schema.optionalKey(Schema.String),
  enrolledAt: Schema.DateTimeUtc,
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type ElevationDevice = typeof ElevationDevice.Type;

/** A generic, tool-agnostic result, e.g. "PAM line missing in /etc/pam.d/sudo". */
export const ElevationCheck = Schema.Struct({
  id: Schema.String,
  ok: Schema.Boolean,
  message: Schema.String,
  /** The file or directory the check looked at; Settings shows it under the message. */
  path: Schema.optionalKey(Schema.String),
  /** Who repairs it when failing: T3 itself, or an agent given the diagnosis. Absent when ok. */
  fixBy: Schema.optionalKey(Schema.Literals(["t3", "agent"])),
  /**
   * Who owns a failing part when it isn't T3, if the server can tell: `nix` when a rebuild would
   * undo a direct edit, `hand` when it was customised by hand. Settings names it beside the check.
   */
  managedBy: Schema.optionalKey(Schema.Literals(["nix", "hand"])),
});
export type ElevationCheck = typeof ElevationCheck.Type;

export const ElevationStatus = Schema.Struct({
  /** The OS user whose sudo this server approves; phones name their key after it. */
  user: Schema.optionalKey(Schema.String),
  /** False on platforms or accounts that can't use it (e.g. confined SELinux users). */
  supported: Schema.Boolean,
  unsupportedReason: Schema.optionalKey(Schema.String),
  /** Why setup can't run here, such as a build without the helper; clients say so before setup starts. */
  setupUnavailableReason: Schema.optionalKey(Schema.String),
  /** Static checks pass, this server owns the socket, and a device is enrolled. */
  ready: Schema.Boolean,
  /** The installed config points at this server's socket. */
  ownsApprovals: Schema.Boolean,
  /** Parts exist that `installed-by-t3.json` doesn't record; uninstall leaves them. */
  setupOutsideT3: Schema.Boolean,
  /** `installed-by-t3.json` records an install for this user, so uninstall has something to undo. */
  installedByT3: Schema.optionalKey(Schema.Boolean),
  /** The root-owned helper that adds and removes devices is in place, so T3 can manage them. */
  helperInstalled: Schema.Boolean,
  /**
   * The installed config lets passkeys a password manager syncs enroll and approve. Absent when
   * there is no config, and from older servers, which can't change it.
   */
  allowSyncedPasskeys: Schema.optionalKey(Schema.Boolean),
  checks: Schema.Array(ElevationCheck),
  /** What install would change, shown before it runs. */
  plannedChanges: Schema.Array(Schema.Struct({ path: Schema.String, summary: Schema.String })),
  devices: Schema.Array(ElevationDevice),
});
export type ElevationStatus = typeof ElevationStatus.Type;

const EnrollmentLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/** A phone's key, admitted by its Android key attestation. */
export const ElevationAttestedEnrollmentDevice = Schema.Struct({
  label: EnrollmentLabel,
  /** SPKI DER. */
  publicKey: ElevationBase64Url,
  /** 32 random bytes from the phone, also the key's attestation challenge. */
  challenge: Bytes32,
  /** DER certificates, leaf first. */
  attestationChain: Schema.NonEmptyArray(ElevationBase64Url),
});

/**
 * A Mac's Secure Enclave key or a browser's passkey. Nothing proves where it lives, so only an
 * enrolled device approving its comparison code, or the password, admits it (`--unattested`).
 */
export const ElevationUnattestedEnrollmentDevice = Schema.Struct({
  label: EnrollmentLabel,
  /** SPKI DER. */
  publicKey: ElevationBase64Url,
  /** A passkey's site and registration; absent for a Secure Enclave key. */
  webauthn: Schema.optionalKey(ElevationWebauthnEnrollment),
  // A phone's object with a bad chain must fail, not decode as unattested without it.
  challenge: Schema.optionalKey(Schema.Never),
  attestationChain: Schema.optionalKey(Schema.Never),
});

export const ElevationEnrollmentDevice = Schema.Union([
  ElevationAttestedEnrollmentDevice,
  ElevationUnattestedEnrollmentDevice,
]);
export type ElevationEnrollmentDevice = typeof ElevationEnrollmentDevice.Type;

/** An unattested device carries no attestation chain. */
export const isElevationUnattestedDevice = (
  device: ElevationEnrollmentDevice,
): device is typeof ElevationUnattestedEnrollmentDevice.Type => !("attestationChain" in device);

/** The sudo password goes to the server once and is never stored. */
const ElevationPassword = Schema.String;

export const ElevationInstallInput = Schema.Struct({
  /** Null asks for a command to paste into a terminal instead. */
  password: Schema.NullOr(ElevationPassword),
  device: ElevationEnrollmentDevice,
});
export type ElevationInstallInput = typeof ElevationInstallInput.Type;

export const ElevationInstallResult = Schema.Union([
  Schema.Struct({ type: Schema.Literal("installed"), status: ElevationStatus }),
  Schema.Struct({ type: Schema.Literal("terminal_command"), command: Schema.String }),
]);
export type ElevationInstallResult = typeof ElevationInstallResult.Type;

/** Without a password, an enrolled device approves the helper's sudo call. */
export const ElevationEnrollInput = Schema.Struct({
  device: ElevationEnrollmentDevice,
  password: Schema.optionalKey(ElevationPassword),
});
export type ElevationEnrollInput = typeof ElevationEnrollInput.Type;

export const ElevationRevokeInput = Schema.Struct({
  keyId: ElevationKeyId,
  password: Schema.optionalKey(ElevationPassword),
});
export type ElevationRevokeInput = typeof ElevationRevokeInput.Type;

export const ElevationUninstallInput = Schema.Struct({
  password: Schema.optionalKey(ElevationPassword),
});
export type ElevationUninstallInput = typeof ElevationUninstallInput.Type;

/** Like revoke, an enrolled device approves the helper's sudo call, or the password does. */
export const ElevationSetPolicyInput = Schema.Struct({
  allowSyncedPasskeys: Schema.Boolean,
  password: Schema.optionalKey(ElevationPassword),
});
export type ElevationSetPolicyInput = typeof ElevationSetPolicyInput.Type;

const ELEVATION_FAILURE_MESSAGES = {
  not_available: "Device approval isn't available on this server.",
  unsupported: "Device approval isn't supported on this machine.",
  not_found: "This approval request no longer exists.",
  already_resolved: "This approval request was already answered.",
  invalid_signature: "The device's signature didn't verify.",
  wrong_password: "The password was not accepted.",
  password_required: "No device approved this, so sudo needs the password.",
  helper_failed: "The device approval helper failed.",
  synced_passkey: elevationSyncedPasskeyRefusal({ provider: null }),
  invalid_passkey: "This passkey's registration doesn't match this site.",
} as const;

export const ElevationFailureReason = Schema.Literals(
  Object.keys(ELEVATION_FAILURE_MESSAGES) as Array<keyof typeof ELEVATION_FAILURE_MESSAGES>,
);
export type ElevationFailureReason = typeof ElevationFailureReason.Type;

export class ElevationError extends Schema.TaggedError<ElevationError>()("ElevationError", {
  reason: ElevationFailureReason,
  /** Text written for the user (the helper's or sudo's own error), shown under the message. */
  detail: Schema.optionalKey(Schema.String),
  /** For `synced_passkey`: the password manager that saved it, when known. */
  provider: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    if (this.reason === "synced_passkey" && this.provider !== undefined) {
      return elevationSyncedPasskeyRefusal({ provider: this.provider });
    }
    return ELEVATION_FAILURE_MESSAGES[this.reason];
  }
}
