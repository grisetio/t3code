import type { HostCapabilities } from "@t3tools/contracts/environment";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

const DEVICE_APPROVAL_LABELS = {
  unavailable: msg("Device approval unavailable"),
  uninstalled: msg("Device approval not installed"),
  installed: msg("Device approval installed"),
  enrolled: msg("Device approval enrolled"),
} as const;

/** A machine's OS and architecture as the server reports them, such as `darwin/arm64`. */
export const platformLabel = (platform: NonNullable<PeerLink["platform"]>) =>
  `${platform.os}/${platform.arch}`;

/**
 * One short label per thing the host reports, for chips. Detected values (`cuda`, `kvm`,
 * `docker`) are technical names and stay as the server sends them.
 */
export function hostCapabilityLabels(
  capabilities: HostCapabilities,
  resolve: MessageResolver,
): ReadonlyArray<string> {
  const labels: Array<string> = [];
  if (capabilities.guiSession === true) labels.push(resolve(msg("GUI session")));
  if (capabilities.gpu !== undefined && capabilities.gpu.length > 0) {
    labels.push(resolve(msg`GPU: ${{ gpu: capabilities.gpu.join(", ") }}`));
  }
  if (capabilities.virtualization !== undefined && capabilities.virtualization.length > 0) {
    labels.push(resolve(msg`Virtualization: ${{ kinds: capabilities.virtualization.join(", ") }}`));
  }
  if (capabilities.runtimes !== undefined && capabilities.runtimes.length > 0) {
    labels.push(resolve(msg`Runtimes: ${{ runtimes: capabilities.runtimes.join(", ") }}`));
  }
  if (capabilities.deviceApproval !== undefined) {
    labels.push(resolve(DEVICE_APPROVAL_LABELS[capabilities.deviceApproval]));
  }
  return labels;
}
