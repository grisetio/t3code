// oxlint-disable-next-line effecttsgo/node-builtin-import -- blobs are hashed inside synchronous decode loops, where Effect's async digest cannot run
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

/** An output whose JSON is larger than this many UTF-8 bytes is stored as a compressed blob. */
const TOOL_OUTPUT_BLOB_THRESHOLD_BYTES = 16 * 1024;

const COMPRESSION = { params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 3 } };
// A UTF-16 code unit is at most this many UTF-8 bytes, so short strings skip the exact count.
const MAX_UTF8_BYTES_PER_UNIT = 3;

/** A row names a blob that is gone or does not hold what was stored; its output cannot be read. */
export class ToolOutputBlobError extends Schema.TaggedError<ToolOutputBlobError>()(
  "ToolOutputBlobError",
  {
    /** `unselected` means the query left out the blob columns, so the output's state is unknown. */
    reason: Schema.Literals(["missing", "corrupt", "mismatched", "unselected"]),
    sha256: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Stored tool output ${this.sha256 ?? "reference"} is ${this.reason}.`;
  }
}

export interface ToolOutputBlob {
  readonly sha256: string;
  /** The output's JSON, exactly as hashed. */
  readonly json: string;
}

/** What `selectToolOutput` and `joinToolOutput` add to a row. */
export interface ToolOutputColumns {
  readonly output_blob_sha256: string | null;
  readonly output_blob: Uint8Array | null;
}

interface ToolItem {
  readonly type: string;
  readonly output?: unknown;
}

const hasToolOutput = (type: string) => type === "command_execution" || type === "dynamic_tool";

const sha256Hex = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

/**
 * Takes a large output off an encoded turn item. The property is left out of the row, never null or
 * `outputOmitted`: a reader that skips the blob must not mistake either for what the tool returned.
 */
export function splitToolOutput(item: ToolItem) {
  if (!hasToolOutput(item.type) || item.output === undefined) return undefined;
  const json = JSON.stringify(item.output);
  if (
    json === undefined ||
    json.length * MAX_UTF8_BYTES_PER_UNIT <= TOOL_OUTPUT_BLOB_THRESHOLD_BYTES ||
    Buffer.byteLength(json) <= TOOL_OUTPUT_BLOB_THRESHOLD_BYTES
  ) {
    return undefined;
  }
  const { output: _output, ...rest } = item;
  return { item: rest, blob: { sha256: sha256Hex(json), json } satisfies ToolOutputBlob };
}

/** `splitToolOutput` for an item already serialized. Equal items always give equal results. */
export function splitToolOutputJson(
  type: string,
  payloadJson: string,
): { readonly payloadJson: string; readonly blob: ToolOutputBlob | undefined } {
  const split =
    hasToolOutput(type) &&
    payloadJson.length * MAX_UTF8_BYTES_PER_UNIT > TOOL_OUTPUT_BLOB_THRESHOLD_BYTES
      ? splitToolOutput(JSON.parse(payloadJson) as ToolItem)
      : undefined;
  return split === undefined
    ? { payloadJson, blob: undefined }
    : { payloadJson: JSON.stringify(split.item), blob: split.blob };
}

// The bytes SQLite's json_tree reports for text leaves. A stack, because outputs can nest deeply.
function leafTextBytes(json: string) {
  let bytes = 0;
  const pending: Array<unknown> = [JSON.parse(json)];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value);
    } else if (typeof value === "object" && value !== null) {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return bytes;
}

/** Covered by the span of the write that stores the referencing row. */
const insertToolOutputBlob = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  blob: ToolOutputBlob,
) {
  // An event and its projection row share one blob, so the second write skips the compression.
  const stored = yield* sql`
    SELECT 1 FROM orchestration_v2_content_blobs WHERE sha256 = ${blob.sha256}
  `;
  if (stored.length > 0) return;
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT OR IGNORE INTO orchestration_v2_content_blobs (
      sha256, raw_bytes, leaf_text_bytes, zstd_blob, created_at
    ) VALUES (
      ${blob.sha256},
      ${Buffer.byteLength(blob.json)},
      ${leafTextBytes(blob.json)},
      ${NodeZlib.zstdCompressSync(blob.json, COMPRESSION)},
      ${createdAt}
    )
  `;
});

/** Runs `effect` in the caller's transaction, or in its own when there is none. */
export const inTransaction = <A, E, R>(sql: SqlClient.SqlClient, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.serviceOption(sql.transactionService), (existing) =>
    Option.isSome(existing) ? effect : sql.withTransaction(effect),
  );

/**
 * Stores `blob` and the row that names it in one transaction. Apart, a sweep between the two would
 * find the blob unreferenced and delete it.
 */
export const writeWithToolOutput = <A, E, R>(
  sql: SqlClient.SqlClient,
  blob: ToolOutputBlob | undefined,
  writeRow: Effect.Effect<A, E, R>,
) =>
  blob === undefined
    ? writeRow
    : inTransaction(sql, Effect.andThen(insertToolOutputBlob(sql, blob), writeRow));

/** The columns `restoreToolOutput` needs from a table that `joinToolOutput` joined. */
export const selectToolOutput = (table: string) =>
  `${table}.output_blob_sha256, ob.zstd_blob AS output_blob`;

export const joinToolOutput = (table: string) =>
  `LEFT JOIN orchestration_v2_content_blobs AS ob ON ob.sha256 = ${table}.output_blob_sha256`;

/**
 * Puts an offloaded output back on a parsed payload. Throws `ToolOutputBlobError` rather than
 * return an item whose output silently went missing.
 */
export function restoreToolOutput(payload: unknown, row: ToolOutputColumns): unknown {
  const sha256 = row.output_blob_sha256;
  if (sha256 === null) return payload;
  if (sha256 === undefined) throw new ToolOutputBlobError({ reason: "unselected" });
  if (row.output_blob === null) throw new ToolOutputBlobError({ reason: "missing", sha256 });
  let json: Buffer;
  try {
    json = NodeZlib.zstdDecompressSync(row.output_blob);
  } catch (cause) {
    throw new ToolOutputBlobError({ reason: "corrupt", sha256, cause });
  }
  if (sha256Hex(json) !== sha256) throw new ToolOutputBlobError({ reason: "mismatched", sha256 });
  return { ...(payload as object), output: JSON.parse(json.toString("utf8")) as unknown };
}

const isToolOutputBlobError = Schema.is(ToolOutputBlobError);

/** `restoreToolOutput` with its error in the failure channel. */
export const readToolOutput = (payload: unknown, row: ToolOutputColumns) =>
  row.output_blob_sha256 === null
    ? Effect.succeed(payload)
    : Effect.try({
        try: () => restoreToolOutput(payload, row),
        catch: (cause) =>
          isToolOutputBlobError(cause)
            ? cause
            : new ToolOutputBlobError({ reason: "corrupt", cause }),
      });
