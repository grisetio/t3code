import { ELEVATION_CANT_APPROVE_HERE } from "@t3tools/client-runtime/elevation";
import type { ElevationPayloadKind } from "@t3tools/contracts/elevation";
import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

// The Android signer module (modules/t3-device-approval). It is optional: builds
// without it, and iOS, report `unavailable` and the app only shows requests.

const DeviceApprovalErrorCode = Schema.Literals([
  "unavailable",
  "no_biometrics",
  "cancelled",
  /** The user backed out of the prompt: its negative button or Back. */
  "declined",
  "lockout",
  "key_invalidated",
  "not_found",
  "failed",
]);
export type DeviceApprovalErrorCode = typeof DeviceApprovalErrorCode.Type;

export interface DeviceApprovalAvailability {
  readonly available: boolean;
  readonly strongBox: boolean;
  readonly reason?: string;
}

export interface DeviceApprovalKey {
  readonly keyId: string;
  /** base64url SPKI DER. */
  readonly publicKeySpki: string;
  /** base64url DER certificates, leaf first. */
  readonly attestationChain: readonly string[];
  readonly securityLevel: "strongbox" | "tee";
}

export interface DeviceApprovalPrompt {
  readonly title: string;
  readonly subtitle?: string;
  readonly description?: string;
  /** The prompt's negative button; Android's Cancel when absent. */
  readonly negative?: string;
}

interface NativeDeviceApproval {
  getAvailability(): Promise<DeviceApprovalAvailability>;
  generateKey(alias: string, attestationChallengeB64url: string): Promise<DeviceApprovalKey>;
  /**
   * Signs `context || payload` after a strong biometric: `t3-elevation-v1\0` when `context` is
   * omitted, `latch-capability-v1\0` for "capability". Builds from before capabilities reject a
   * fourth argument, so they never sign a capability under the sudo context.
   */
  sign(
    alias: string,
    payloadB64url: string,
    prompt: DeviceApprovalPrompt,
    context?: "capability",
  ): Promise<{ readonly signature: string }>;
  deleteKey(alias: string): Promise<void>;
  hasKey(alias: string): Promise<boolean>;
  /** False for keys from builds that required an unlocked phone; absent on older builds. */
  signsWhileLocked?(alias: string): Promise<boolean>;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<NativeDeviceApproval>("T3DeviceApproval")
    : null;

const isErrorCode = Schema.is(DeviceApprovalErrorCode);

export class DeviceApprovalSignerError extends Schema.TaggedError<DeviceApprovalSignerError>()(
  "DeviceApprovalSignerError",
  { code: DeviceApprovalErrorCode },
) {
  override get message(): string {
    return `Device approval signer failed: ${this.code}`;
  }
}
const isSignerError = Schema.is(DeviceApprovalSignerError);

async function call<A>(run: (module: NativeDeviceApproval) => Promise<A>): Promise<A> {
  if (native === null) throw new DeviceApprovalSignerError({ code: "unavailable" });
  try {
    return await run(native);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
    throw new DeviceApprovalSignerError({ code: isErrorCode(code) ? code : "failed" });
  }
}

export const deviceApprovalSigner = {
  isPresent: () => native !== null,
  getAvailability: (): Promise<DeviceApprovalAvailability> =>
    native === null
      ? Promise.resolve({ available: false, strongBox: false, reason: "unavailable" })
      : call((module) => module.getAvailability()),
  generateKey: (alias: string, attestationChallengeB64url: string) =>
    call((module) => module.generateKey(alias, attestationChallengeB64url)),
  sign: (
    alias: string,
    payloadB64url: string,
    prompt: DeviceApprovalPrompt,
    kind: ElevationPayloadKind,
  ) =>
    call((module) =>
      kind === "capability"
        ? module.sign(alias, payloadB64url, prompt, "capability")
        : module.sign(alias, payloadB64url, prompt),
    ),
  deleteKey: (alias: string) => call((module) => module.deleteKey(alias)),
  hasKey: (alias: string) => call((module) => module.hasKey(alias)),
  /** Whether the key can sign from the lock screen; keys from earlier builds can't. */
  signsWhileLocked: (alias: string) =>
    call((module) => module.signsWhileLocked?.(alias) ?? Promise.resolve(true)),
};

export function deviceApprovalSignerErrorCode(error: unknown): DeviceApprovalErrorCode {
  return isSignerError(error) ? error.code : "failed";
}

const SIGNER_ERROR_MESSAGES: Record<DeviceApprovalErrorCode, string> = {
  unavailable: ELEVATION_CANT_APPROVE_HERE,
  no_biometrics: "Add a fingerprint in Android settings first.",
  cancelled: "Cancelled.",
  declined: "Cancelled.",
  lockout: "Too many attempts. Unlock the phone with its PIN, then try again.",
  key_invalidated:
    "A fingerprint was added or removed on this phone, so its key no longer works. Set it up again in Settings → Device approval.",
  not_found: "This phone isn't set up for this machine. Set it up in Settings → Device approval.",
  failed: "Signing failed. Try again.",
};

export function deviceApprovalSignerErrorMessage(code: DeviceApprovalErrorCode): string {
  return SIGNER_ERROR_MESSAGES[code];
}
