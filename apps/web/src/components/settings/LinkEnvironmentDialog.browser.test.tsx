import { RegistryContext } from "@effect/atom-react";
import { ANOTHER_ADDRESS, type LinkRequestItem } from "@t3tools/client-runtime/link-request";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  link: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  pairThrough: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  through: { allowed: false },
  connected: false,
  peerSaved: true,
  answer: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  mint: vi.fn(async (_environmentId: string, _access: string) => Result.succeed("MINTED")),
}));

vi.mock(import("~/state/peerPairingCode"), () => ({ mintPairingCodeOn: mocks.mint }));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) =>
    options?.label === "pair link through a linked environment"
      ? mocks.pairThrough
      : options?.label === "answer link request"
        ? mocks.answer
        : mocks.link) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const denied = Atom.make(false);
  const allowed = Atom.make(true);
  return {
    ...actual,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      linkBack: { ...actual.peerLinkEnvironment.linkBack, permissionAtom: () => allowed },
      answerRequest: { ...actual.peerLinkEnvironment.answerRequest, permissionAtom: () => allowed },
      pairLink: {
        ...actual.peerLinkEnvironment.pairLink,
        permissionAtom: () => (mocks.through.allowed ? allowed : denied),
      },
    },
    useLinkableMachines: (() =>
      mocks.connected
        ? [
            {
              environmentId: vmId,
              label: "vm",
              connected: true,
              linked: false,
              machine: "server",
              saved: { enabled: true, connection: { phase: "connected" } },
              urls: ["https://vm.example"],
            },
          ]
        : []) as never,
    useLinkThroughRoutes: (() => new Map()) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: savedMachines() })) as never,
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "nucbox"
      ? { environmentId, label: "nucbox" }
      : (savedMachines().find((machine) => machine.environmentId === environmentId) ??
        null)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => (mocks.connected ? Option.some({}) : Option.none())) as never,
  useEnvironmentScope: (() => mocks.connected) as never,
  useEnvironmentsWithScope: () => new Set([sourceId, vmId]),
}));

import { peerLinkListsAtom } from "~/state/peerLinks";
import { environmentSession } from "~/state/session";
import { LinkRequestCard } from "../chat/LinkRequestCard";
import {
  LinkBackAction,
  LinkEnvironmentDialog,
  type LinkEnvironmentPrefill,
} from "./LinkedEnvironmentsSettings";

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");

function savedMachines() {
  if (!mocks.connected) return [];
  return (mocks.peerSaved ? [sourceId, vmId] : [sourceId]).map((environmentId) => ({
    environmentId,
    label: environmentId,
    connection: { phase: "connected" },
    entry: {
      enabled: true,
      target: {
        _tag: "PrimaryConnectionTarget",
        label: environmentId,
        httpBaseUrl: `https://${environmentId}.example`,
      },
    },
    serverConfig: {
      environment: { capabilities: { peerLinks: true, peerReciprocalLink: true }, platform: {} },
    },
  }));
}

const through = {
  viaEnvironmentId: EnvironmentId.make("nucbox"),
  environmentId: vmId,
  label: "vm",
};

function renderDialog(prefill: Partial<LinkEnvironmentPrefill> = {}) {
  mocks.connected = false;
  mocks.link.mockReset();
  // Settles as a cancelled link, so the dialog stays quiet once the request is seen.
  mocks.link.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  mocks.pairThrough.mockReset();
  mocks.pairThrough.mockResolvedValue(
    AsyncResult.success({
      type: "credential",
      urls: ["https://vm.other.example"],
      environmentId: vmId,
      label: "vm",
      credential: "MINTED",
    }),
  );
  mocks.through.allowed = prefill.through !== undefined;
  return render(
    <AppAtomRegistryProvider>
      <LinkEnvironmentDialog
        environmentId={sourceId}
        open
        onOpenChange={() => {}}
        prefill={{
          choice: ANOTHER_ADDRESS,
          address: "https://vm.example.ts.net",
          expected: { environmentId: vmId, label: "vm" },
          ...prefill,
        }}
      />
    </AppAtomRegistryProvider>,
  );
}

const linkInput = () =>
  (mocks.link.mock.calls[0]![0] as { readonly input: Record<string, unknown> }).input;

describe("LinkEnvironmentDialog", () => {
  it("links a map machine at its reported address only if that address answers as it", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(page.getByPlaceholder("From Sharing & access there, or t3 pair"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({
      url: "https://vm.example.ts.net",
      expectedEnvironmentId: vmId,
      expectedLabel: "vm",
    });
  });

  it("still names the map machine when its address only gains surrounding spaces", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      " https://vm.example.ts.net ",
    );
    await userEvent.fill(page.getByPlaceholder("From Sharing & access there, or t3 pair"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ expectedEnvironmentId: vmId });
  });

  it("links again at every address the source saved, with a code got there or through a link", async () => {
    const saved = {
      address: "https://vm.lan",
      alternateAddresses: ["https://vm.example.ts.net"],
      saved: true,
    };
    {
      await using _screen = await renderDialog(saved);
      await userEvent.fill(
        page.getByPlaceholder("From Sharing & access there, or t3 pair"),
        "CODE",
      );
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "CODE",
      });
    }
    {
      await using _screen = await renderDialog({ ...saved, through });
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "MINTED",
      });
    }
  });

  it("links a new link through another machine at that machine's addresses for it", async () => {
    await using _screen = await renderDialog({ through });
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(mocks.pairThrough).toHaveBeenCalledWith({
      environmentId: through.viaEnvironmentId,
      input: { environmentId: vmId, access: "approval-required" },
    });
    expect(linkInput()).toMatchObject({
      url: "https://vm.other.example",
      expectedEnvironmentId: vmId,
      pairingCode: "MINTED",
    });
    expect(linkInput()).not.toHaveProperty("alternateUrls");
  });

  it("links a typed address alone", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "https://other.example",
    );
    await userEvent.fill(page.getByPlaceholder("From Sharing & access there, or t3 pair"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ url: "https://other.example" });
    expect(linkInput()).not.toHaveProperty("expectedEnvironmentId");
  });
});

function setupConnected() {
  mocks.connected = true;
  mocks.peerSaved = true;
  mocks.mint.mockClear();
  mocks.link.mockReset().mockResolvedValue(AsyncResult.success({}));
  mocks.answer.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const registry = AtomRegistry.make({
    initialValues: [
      [peerLinkListsAtom(vmId), [AsyncResult.success({ links: [] })], { skipInitialRun: true }],
      [
        environmentSession.sessionStateAtom(sourceId),
        AsyncResult.success({
          authenticated: true,
          permissions: ["access:write", "orchestration:read", "orchestration:operate"],
        }),
        { skipInitialRun: true },
      ],
    ],
  });
  registry.mount(peerLinkListsAtom(vmId));
  registry.mount(environmentSession.sessionStateAtom(sourceId));
  const item: LinkRequestItem = {
    type: "link_request",
    id: TurnItemId.make("card"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    status: "pending",
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-19T12:00:00Z"),
    reason: "",
    environmentId: vmId,
    requestedAccess: "full-access",
    linkStatus: "pending",
  };
  return {
    registry,
    [Symbol.dispose]: () => registry.dispose(),
    card: (outcome: Partial<LinkRequestItem> = {}) => (
      <RegistryContext.Provider value={registry}>
        <LinkRequestCard
          environmentId={sourceId}
          item={{ ...item, ...outcome }}
          visibility="local"
        />
      </RegistryContext.Provider>
    ),
  };
}

async function submitCard() {
  await page.getByRole("button", { name: "Review link…" }).click();
  await page.getByRole("checkbox", { name: /Also link vm back to mac/ }).click();
  const submit = page.getByRole("button", { name: "Link", exact: true });
  await expect.element(submit).toBeDisabled();
  await page.getByRole("combobox", { name: "Access on mac" }).click();
  await page.getByRole("option", { name: "Auto", exact: true }).click();
  await submit.click();
  await vi.waitFor(() => expect(mocks.answer).toHaveBeenCalledOnce());
}

describe("agent link requests", () => {
  it("waits for the card to confirm the selected peer, then grants only the chosen access once", async () => {
    using test = setupConnected();
    await using screen = await render(test.card());
    await submitCard();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.link).not.toHaveBeenCalled();
    expect(mocks.mint.mock.calls).toEqual([[vmId, "full-access"]]);
    const linked = { linkStatus: "linked", linkedEnvironmentId: vmId } as const;
    await screen.rerender(test.card(linked));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    await screen.rerender(test.card(linked));
    expect(mocks.mint.mock.calls).toEqual([
      [vmId, "full-access"],
      [sourceId, "auto"],
    ]);
    expect(mocks.link).toHaveBeenCalledExactlyOnceWith({
      environmentId: vmId,
      input: expect.objectContaining({
        access: "auto",
        expectedEnvironmentId: sourceId,
        ifUnlinked: true,
      }),
    });
  });

  it("waits for the accepted answer when the matching card arrives first", async () => {
    using test = setupConnected();
    const response = Promise.withResolvers<unknown>();
    mocks.answer.mockReturnValueOnce(response.promise);
    await using screen = await render(test.card());
    await submitCard();
    await screen.rerender(test.card({ linkStatus: "linked", linkedEnvironmentId: vmId }));
    expect(mocks.link).not.toHaveBeenCalled();
    response.resolve(AsyncResult.success(undefined));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
  });

  it.each(["failed", "declined", "cancelled", "linked"] as const)(
    "drops the opt-in when the card ends as %s without confirming the selected peer",
    async (linkStatus) => {
      using test = setupConnected();
      await using screen = await render(test.card());
      await submitCard();
      await screen.rerender(
        test.card(
          linkStatus === "linked"
            ? { linkStatus, linkedEnvironmentId: EnvironmentId.make("other") }
            : { linkStatus },
        ),
      );
      await screen.rerender(test.card({ linkStatus: "linked", linkedEnvironmentId: vmId }));
      expect(mocks.mint.mock.calls).toEqual([[vmId, "full-access"]]);
      expect(mocks.link).not.toHaveBeenCalled();
    },
  );
});

describe("existing links", () => {
  it.each([
    { direct: true, route: "directly" },
    { direct: false, route: "through the source" },
  ])("creates only the reverse link $route", async ({ direct }) => {
    using test = setupConnected();
    mocks.peerSaved = direct;
    const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00Z");
    const link = {
      environmentId: vmId,
      label: "vm",
      urls: ["https://vm.example"],
      linkedAt,
      expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00Z"),
      lastReachedAt: null,
      lastError: null,
      status: "reachable",
      access: "full-access",
    } as const;
    mocks.link.mockResolvedValue(AsyncResult.success({ kind: "linked" }));
    await using _screen = await render(
      <RegistryContext.Provider value={test.registry}>
        <LinkBackAction sourceId={sourceId} link={link} direct={direct} disabled={false} />
      </RegistryContext.Provider>,
    );
    await page.getByRole("button", { name: "Link back…" }).click();
    await page.getByRole("button", { name: "Link", exact: true }).click();
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(mocks.link).toHaveBeenCalledWith({
      environmentId: direct ? vmId : sourceId,
      input: expect.objectContaining({
        access: "approval-required",
        ifUnlinked: true,
        ...(direct ? { expectedEnvironmentId: sourceId } : { environmentId: vmId }),
      }),
    });
    expect(mocks.mint.mock.calls).toEqual(direct ? [[sourceId, "approval-required"]] : []);
  });
});
