import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { DelegatedCheckoutPackMetadata } from "./orchestratorMcp.ts";

const decodePack = Schema.decodeUnknownExit(DelegatedCheckoutPackMetadata);
const head = "a".repeat(40);
const pack = {
  mode: "head",
  headCommit: head,
  snapshotCommit: head,
  bundleAttachmentId: "attachment-1",
  bundleSha256: "b".repeat(64),
  bundleByteSize: 1024,
};

describe("DelegatedCheckoutPackMetadata", () => {
  it("keeps the child's folder below the repository root", () => {
    expect(decodePack({ ...pack, repositorySubdirectory: "apps/web" })._tag).toBe("Success");
    for (const repositorySubdirectory of [
      "/etc",
      "../outside",
      "apps/../..",
      "apps\\web",
      "a//b",
    ]) {
      expect(decodePack({ ...pack, repositorySubdirectory })._tag).toBe("Failure");
    }
  });

  it("refuses a head checkout that carries uncommitted work", () => {
    expect(decodePack({ ...pack, snapshotCommit: "c".repeat(40) })._tag).toBe("Failure");
    expect(decodePack({ ...pack, stagedCommit: "c".repeat(40) })._tag).toBe("Failure");
    expect(
      decodePack({
        ...pack,
        mode: "working-tree",
        snapshotCommit: "c".repeat(64),
        stagedCommit: "d".repeat(40),
      })._tag,
    ).toBe("Success");
  });
});
