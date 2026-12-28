import { OrchestrationV2TurnItemJson, hasUnknownUnionTag } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  readToolOutput,
  restoreToolOutput,
  type ToolOutputColumns,
} from "../persistence/ToolOutputBlobStore.ts";

/** A turn item row as stored: a large tool output is in its blob, not in `payload_json`. */
export interface StoredTurnItemPayload extends ToolOutputColumns {
  readonly payload_json: string;
}

/** For queries that only match item types with no output, such as errors and request cards. */
export const payloadWithoutToolOutput = (payloadJson: string): StoredTurnItemPayload => ({
  payload_json: payloadJson,
  output_blob_sha256: null,
  output_blob: null,
});

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const parseJsonSync = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeTurnItemJson = Schema.decodeUnknownEffect(OrchestrationV2TurnItemJson);
const decodeTurnItemJsonSync = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const isUnknownTurnItemJson = hasUnknownUnionTag(OrchestrationV2TurnItemJson.members, "type");
const warnedUnknownTurnItemTypes = new Set<string>();

const asNotice = (raw: Record<string, unknown>) => {
  const inProgress =
    raw.status === "idle" ||
    raw.status === "pending" ||
    raw.status === "running" ||
    raw.status === "waiting";
  return {
    ...raw,
    type: "system_notice",
    status: inProgress ? "cancelled" : raw.status,
    message: `This item (${String(raw.type)}) was recorded by a newer version of T3 Code and can't be shown here.`,
  };
};

/**
 * Rows written by a newer server can carry item types this one lacks; one such row must not make
 * the whole thread unreadable. It reads as a notice that keeps the row's place, and the stored row
 * is left as is. Malformed rows of known types still fail.
 */
export const decodeTurnItemPayload = Effect.fnUntraced(function* (row: StoredTurnItemPayload) {
  const parsed = yield* readToolOutput(yield* parseJson(row.payload_json), row);
  if (!isUnknownTurnItemJson(parsed)) return yield* decodeTurnItemJson(parsed);
  const raw = parsed as Record<string, unknown>;
  const unknownType = String(raw.type);
  if (!warnedUnknownTurnItemTypes.has(unknownType)) {
    warnedUnknownTurnItemTypes.add(unknownType);
    yield* Effect.logWarning("Showing turn items of an unknown type as notices", {
      type: unknownType,
      firstItemId: raw.id,
    });
  }
  return yield* decodeTurnItemJson(asNotice(raw));
});

/** `decodeTurnItemPayload` for synchronous loops: it throws instead of failing and does not log. */
export const decodeTurnItemPayloadSync = (row: StoredTurnItemPayload) => {
  const parsed = restoreToolOutput(parseJsonSync(row.payload_json), row);
  return decodeTurnItemJsonSync(
    isUnknownTurnItemJson(parsed) ? asNotice(parsed as Record<string, unknown>) : parsed,
  );
};
