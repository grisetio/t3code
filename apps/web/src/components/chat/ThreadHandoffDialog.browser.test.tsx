import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import {
  canMoveThreadsAtom,
  openThreadHandoffDialog,
  threadHandoffEnvironment as handoff,
} from "~/state/threadHandoff";
import { makeStreamingTimelineFixture } from "~/test-fixtures";
import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { useThreadHandoffBannerItem } from "./ThreadHandoffBanner";
import { ThreadHandoffDialogHost } from "./ThreadHandoffDialog";

const { threadId, runId, base } = makeStreamingTimelineFixture();
const source = { environmentId: EnvironmentId.make("source"), threadId };
const peer = { environmentId: EnvironmentId.make("peer"), label: "Laptop" };
const provisionProject = {
  action: "clone",
  repository: "https://github.com/acme/repo.git",
  workspaceRoot: "/src/repo",
} as const;
const moving = { ...peer, state: "departing", handoffId: "move-1", provisionProject } as const;

function setup() {
  const resources = new DisposableStack();
  const allowed = Atom.make(true);
  const target = {
    ...peer,
    reason: "Missing project",
    projectId: null,
    projectSelectionRequired: true,
    canProvisionProject: true,
  };
  resources.use(
    vi
      .spyOn(handoff, "options")
      .mockReturnValue(Atom.make(AsyncResult.success({ options: [target] }))),
  );
  resources.use(vi.spyOn(handoff.start, "permissionAtom").mockReturnValue(allowed));
  resources.use(vi.spyOn(handoff.previewProvision, "permissionAtom").mockReturnValue(allowed));
  const preview = resources.use(
    vi.spyOn(handoff.previewProvision, "run").mockReturnValue(
      Effect.succeed({
        ...provisionProject,
        repositoryRoot: provisionProject.workspaceRoot,
        projectId: null,
      }),
    ),
  );
  const start = resources.use(
    vi.spyOn(handoff.start, "run").mockReturnValue(Effect.succeed(moving)),
  );
  return { preview, start, [Symbol.dispose]: () => resources.dispose() };
}

it("ThreadHandoffDialog confirms a clone over the peer link without a direct connection", async () => {
  using rpc = setup();
  openThreadHandoffDialog(source);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadHandoffDialogHost />
    </AppAtomRegistryProvider>,
  );
  await expect
    .element(page.getByText("Clones https://github.com/acme/repo.git into /src/repo"))
    .toBeVisible();
  expect(rpc.preview).toHaveBeenCalledExactlyOnceWith(appAtomRegistry, {
    environmentId: source.environmentId,
    input: { threadId, environmentId: peer.environmentId },
  });
  expect(rpc.start).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Clone and move to Laptop" }).click();
  expect(rpc.start).toHaveBeenCalledExactlyOnceWith(appAtomRegistry, {
    environmentId: source.environmentId,
    input: { threadId, environmentId: peer.environmentId, provisionProject },
  });
});

it("HandoffRequestCard confirms the checked destination instead of an agent's stale project", async () => {
  using rpc = setup();
  const registry = AtomRegistry.make({
    initialValues: [[canMoveThreadsAtom(source.environmentId), true, { skipInitialRun: true }]],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const item = {
    ...base("request", runId, 1),
    ...peer,
    type: "handoff_request",
    handoffStatus: "pending",
    projectId: ProjectId.make("stale"),
  } as const;
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <HandoffRequestCard environmentId={source.environmentId} visibility="local" item={item} />
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: "Clone and move" }).click();
  expect(rpc.start).toHaveBeenCalledExactlyOnceWith(registry, {
    environmentId: source.environmentId,
    input: { threadId, environmentId: peer.environmentId, provisionProject, turnItemId: item.id },
  });
});

it("ThreadHandoffBanner cancels only the clone shown, and not once import is being confirmed", async () => {
  using _allowed = vi.spyOn(handoff.cancel, "permissionAtom").mockReturnValue(Atom.make(true));
  using cancel = vi.spyOn(handoff.cancel, "run").mockReturnValue(Effect.succeed({}));
  function Banner({ confirming = false }: { confirming?: boolean }) {
    const item = useThreadHandoffBannerItem({
      environmentId: source.environmentId,
      id: threadId,
      handoff: confirming ? { ...moving, confirmingImport: true } : moving,
    });
    return <ComposerBannerStack items={item ? [item] : []} />;
  }
  await using screen = await render(<Banner />);
  await expect
    .element(screen.getByText("Cloning https://github.com/acme/repo.git on Laptop…"))
    .toBeVisible();
  const button = screen.getByRole("button", { name: "Cancel" });
  await button.click();
  expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId: source.environmentId,
    input: { threadId, handoffId: moving.handoffId },
  });
  await screen.rerender(<Banner confirming />);
  await expect.element(button).not.toBeInTheDocument();
});
