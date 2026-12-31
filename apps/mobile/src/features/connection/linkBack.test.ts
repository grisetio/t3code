import type { LinkAttemptOutcome } from "@t3tools/client-runtime/link-batch";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  expectLinkBack,
  forgetLinkBack,
  type LinkBackIntent,
  linkBackProgressAtom,
  settleLinkBack,
} from "./linkBack";

const target = "env-target" as EnvironmentId;
const intent: LinkBackIntent = {
  source: { environmentId: "env-source" as EnvironmentId, label: "Mac mini", urls: ["https://a"] },
  targetId: target,
  access: "approval-required",
};
const progress = (key: string) => appAtomRegistry.get(linkBackProgressAtom(key));
const recordingLinkBack = () => {
  const calls: Array<LinkBackIntent> = [];
  const linkBack = async (asked: LinkBackIntent): Promise<LinkAttemptOutcome> => {
    calls.push(asked);
    return { kind: "linked" };
  };
  return { calls, linkBack };
};

describe("settleLinkBack", () => {
  it("links back only once the request's record says the picked machine was linked", async () => {
    const { calls, linkBack } = recordingLinkBack();
    expectLinkBack("a", intent);
    await settleLinkBack("a", { linkStatus: "pending", linkedEnvironmentId: undefined }, linkBack);
    expect(calls).toEqual([]);
    expect(progress("a")).toEqual({ kind: "waiting" });

    const linked = { linkStatus: "linked", linkedEnvironmentId: target } as const;
    await Promise.all([
      settleLinkBack("a", linked, linkBack),
      settleLinkBack("a", linked, linkBack),
    ]);
    expect(calls).toEqual([intent]);
    expect(progress("a")).toEqual({ kind: "linked" });
  });

  it("does not link back when another machine was linked or the request did not link", async () => {
    const { calls, linkBack } = recordingLinkBack();
    expectLinkBack("b", intent);
    await settleLinkBack(
      "b",
      { linkStatus: "linked", linkedEnvironmentId: "env-other" as EnvironmentId },
      linkBack,
    );
    expect(progress("b")).toEqual({ kind: "other_machine" });

    expectLinkBack("c", intent);
    await settleLinkBack("c", { linkStatus: "failed", linkedEnvironmentId: undefined }, linkBack);
    expect(progress("c")).toBeNull();

    expectLinkBack("d", intent);
    forgetLinkBack("d");
    await settleLinkBack("d", { linkStatus: "linked", linkedEnvironmentId: target }, linkBack);
    expect(progress("d")).toBeNull();
    expect(calls).toEqual([]);
  });
});
