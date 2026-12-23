// oxlint-disable effecttsgo/node-builtin-import -- Pure synchronous hashing, so adapters can call it while they build a payload.
import * as NodeCrypto from "node:crypto";
import type { OrchestrationV2WireTelemetry } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

const MAX_WIRE_TEXT_LENGTH = 256;

const wireText = (value: unknown): string | undefined =>
  typeof value === "string" ? value.trim().slice(0, MAX_WIRE_TEXT_LENGTH) || undefined : undefined;

const compact = <T extends object>(fields: T): T =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;

type WireRefusal = NonNullable<OrchestrationV2WireTelemetry["refusal"]>;

function wireRefusal(value: unknown): WireRefusal | undefined {
  if (!Predicate.isObject(value)) return undefined;
  if (value.outcome !== "fallback" && value.outcome !== "blocked") return undefined;
  return compact<WireRefusal>({
    outcome: value.outcome,
    scope: wireText(value.scope),
    category: wireText(value.category),
    fromModel: wireText(value.fromModel),
    toModel: wireText(value.toModel),
  });
}

/**
 * Builds a turn's wire telemetry from values a provider sent. Drops whatever is not usable text, so
 * a malformed report costs its own field and never the turn that carries it.
 */
export function sanitizeWireTelemetry(value: unknown): OrchestrationV2WireTelemetry | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const wire = compact({
    stopReason: wireText(value.stopReason),
    refusal: wireRefusal(value.refusal),
    t3InstructionsHash: wireText(value.t3InstructionsHash),
  });
  return Object.keys(wire).length === 0 ? undefined : wire;
}

export const hashT3Instructions = (instructions: string): string =>
  NodeCrypto.createHash("sha256").update(instructions).digest("hex");
