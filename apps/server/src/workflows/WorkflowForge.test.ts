import { assert, it } from "@effect/vitest";
import { IssueTrackerKind, ProjectId, type PullRequestCheck } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IssueService from "../issue/IssueService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

const projectId = ProjectId.make("project-1");
const forge = WorkflowForge.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(IssueService.IssueService)({ comment: () => Effect.void }),
      Layer.mock(PullRequestService.PullRequestService)({
        runAction: () => Effect.void as never,
        detail: () =>
          Effect.succeed({
            projectId,
            repository: "Me/App",
            number: 7,
            title: "Minutes wrap at the hour",
            url: "https://github.com/Me/App/pull/7",
            state: "merged",
          } as never),
      }),
      Layer.mock(ProjectService.ProjectService)({
        getByWorkspaceRoot: () => Effect.succeedSome({ id: projectId } as never),
      }),
    ),
  ),
);

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
    const { issues, pullRequests } = yield* WorkflowForge.WorkflowForge;
    const noted: Array<ReferenceInput> = [];
    const inStep = Context.make(StepReferences, {
      note: (reference) => Effect.sync(() => void noted.push(reference)),
    });
    const issue = {
      projectId,
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
    };
    yield* Effect.provideContext(
      Effect.all([
        // By its address, then as a listing names it: the same pull request either way.
        pullRequests.act(
          { project: "/home/me/app", url: "https://github.com/Me/App/pull/7" },
          "merge",
        ),
        pullRequests.read({ projectId, host: "github.com", repository: "me/app", number: 7 }),
        issues.comment(issue, "Looking at it."),
      ]),
      inStep,
    );
    // Outside a step nothing is kept.
    yield* issues.comment(issue, "Again.");
    assert.deepStrictEqual(
      noted.map(({ kind, key, title, state }) => ({ kind, key, title, state })),
      [
        { kind: "pullRequest", key: noted[1]!.key, title: "", state: undefined },
        {
          kind: "pullRequest",
          key: '["github.com","me/app",7]',
          title: "Minutes wrap at the hour",
          state: "merged",
        },
        { kind: "issue", key: '["github","github.com","me/app","3"]', title: "", state: undefined },
      ],
    );
    assert.deepStrictEqual(noted[1]!.address, {
      projectId,
      host: "github.com",
      repository: "me/app",
      number: 7,
    });
  }).pipe(Effect.provide(forge)),
);

it("a wait for checks stays open only while the host hides checks that may be running", () => {
  const unlisted = (name: string, status: "pending" | "action-required") => ({
    name,
    status,
    description: null,
    url: null,
    placeholder: true,
  });
  const standingWith = (...checks: ReadonlyArray<PullRequestCheck>) =>
    WorkflowForge.standingOf({
      state: "open",
      mergeability: "mergeable",
      url: "https://github.com/me/app/pull/7",
      checks,
    });
  const overall = unlisted("Overall check status", "pending");
  const hidden = standingWith(overall);
  assert.equal(hidden.checks, "pending");
  assert.isFalse(WorkflowForge.isSettled("checks", hidden, 60 * 60_000));
  // One listed pass says nothing of the checks still hidden beside it.
  const partial = { name: "lint", status: "success", description: null, url: null } as const;
  assert.equal(standingWith(overall, partial).checks, "pending");
  // An unread approval lookup on a PR with no CI still settles as having none.
  const approval = standingWith(unlisted("Workflow approval status", "action-required"));
  assert.equal(approval.checks, "none");
  assert.isTrue(WorkflowForge.isSettled("checks", approval, 2 * 60_000));
});
