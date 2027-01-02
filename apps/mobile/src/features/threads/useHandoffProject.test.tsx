import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const dispatch = vi.fn();
const source = {
  environmentId: EnvironmentId.make("env-source"),
  threadId: ThreadId.make("thread-1"),
};
const destination = {
  environmentId: EnvironmentId.make("env-target"),
  label: "Laptop",
  projectId: null,
  reason: "Add it there first.",
  projectSelectionRequired: true,
  canProvisionProject: true,
};
const start = vi.fn(() => AsyncResult.success({}));
const checked = vi.fn();
const preview = {
  action: "clone",
  repository: "https://github.com/acme/repo.git",
  workspaceRoot: "/src/repo/apps/web",
  subdirectory: "apps/web",
};
const allowed = Atom.make(true);
const ready = Atom.make(
  AsyncResult.success({ ...preview, projectId: null, repositoryRoot: "/src/repo" }),
);
const idle = Atom.make(AsyncResult.initial());
const Slot = ({ children }: { children?: ReactNode }) => children;
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  Pressable: ({ onPress, children }: { onPress: () => void; children: ReactNode }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: Slot }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: Slot }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    onPress,
    label,
    disabled,
  }: {
    onPress: () => void;
    label: string;
    disabled: boolean;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: Slot }));
vi.mock("../../state/use-thread-outbox", () => ({ useQueuedThreadKeys: () => new Set() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => start }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Atom.make(
    new Map([[source.environmentId, { environment: { capabilities: { peerLinks: true } } }]]),
  ),
}));
vi.mock("@t3tools/client-runtime/state/peerLinks", () => ({
  createThreadHandoffEnvironmentAtoms: () => ({
    start: { permissionAtom: () => allowed },
    options: () =>
      Atom.make(
        AsyncResult.success({
          options: [
            destination,
            { ...destination, label: "Other", environmentId: EnvironmentId.make("other") },
          ],
        }),
      ),
    previewProvisionAtom: (thread: unknown, target: EnvironmentId | undefined) => {
      if (!target) return idle;
      checked(thread, target);
      return ready;
    },
  }),
}));
const projects = vi.hoisted(() => ({ current: [] as ReadonlyArray<object> }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: unknown) => ({ name, params }) },
  useNavigation: () => ({ dispatch, goBack: vi.fn(), isFocused: () => true }),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ projectId: "project-source" }),
  useProject: () => ({
    title: "web",
    workspaceRoot: "/home/me/repo/apps/web",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/repo",
      rootPath: "/home/me/repo",
      locator: { remoteUrl: "https://github.com/acme/repo.git" },
    },
  }),
  useProjects: () => projects.current,
}));
const directTarget = EnvironmentId.make("direct");
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (id: EnvironmentId | null) => id === directTarget,
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({ label }: { label: string }) => <p>{label}</p>,
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => children,
}));

const { useHandoffProject } = await import("./useHandoffProject");

it("clones a nested source project with its folder below the repository root", () => {
  function Probe() {
    const result = useHandoffProject(
      source,
      { ...destination, environmentId: directTarget, canProvisionProject: false },
      false,
    );
    return (
      <button disabled={result.disabled} onClick={result.clone}>
        {result.action.label}
      </button>
    );
  }
  const view = document.createElement("div");
  const root = createRoot(view);
  act(() => root.render(<Probe />));
  expect(view.textContent).toBe("Add project and move");
  act(() => view.querySelector("button")!.click());
  act(() => root.unmount());

  expect(dispatch).toHaveBeenCalledWith({
    name: "AddProjectDestination",
    params: expect.objectContaining({
      environmentId: directTarget,
      remoteUrl: "https://github.com/acme/repo.git",
      subdirectory: "apps/web",
    }),
  });
});

it("links and moves scratch threads without asking for a destination project", () => {
  function Probe() {
    const { action } = useHandoffProject(source, undefined, false, {
      item: { id: TurnItemId.make("scratch-request") },
      access: "full-access",
      toLink: destination,
      scratch: true,
    });
    return <button>{action.label}</button>;
  }
  const view = document.createElement("div");
  const root = createRoot(view);
  act(() => root.render(<Probe />));
  expect(view.textContent).toBe("Link and move");
  act(() => root.unmount());
});

const { ThreadHandoffSheet } = await import("./ThreadHandoffSheet");

it("checks only the tapped machine and waits for confirmation before cloning", async () => {
  const view = document.createElement("div");
  const root = createRoot(view);
  const button = (label: string) => {
    const match = [...view.querySelectorAll("button")].find((item) => item.textContent === label);
    if (!match) throw new Error("Missing button " + label);
    return match;
  };
  act(() => root.render(<ThreadHandoffSheet route={{ params: source }} />));
  expect(checked).not.toHaveBeenCalled();
  act(() => button("Laptop").click());
  expect(checked).toHaveBeenCalledWith(source, destination.environmentId);
  expect(new Set(checked.mock.calls.map(([, target]) => target))).toEqual(
    new Set([destination.environmentId]),
  );
  expect(view.textContent).toContain(preview.workspaceRoot);
  expect(view.textContent).not.toContain("Choose folder…");
  expect(start).not.toHaveBeenCalled();
  await act(async () => button("Clone and move to Laptop").click());
  expect(start).toHaveBeenCalledExactlyOnceWith({
    environmentId: source.environmentId,
    input: {
      threadId: source.threadId,
      environmentId: destination.environmentId,
      provisionProject: preview,
    },
  });
  act(() => root.unmount());
});

it("does not offer No project as the destination of a Git checkout", ({ onTestFinished }) => {
  const environmentId = directTarget;
  onTestFinished(() => {
    projects.current = [];
  });
  projects.current = [
    { id: "local", environmentId, title: "Local repo", workspaceRoot: "/home/me/local" },
    {
      id: "scratch",
      environmentId,
      title: "No project",
      workspaceRoot: "/home/me/.t3/scratch",
      isScratch: true,
    },
  ];
  function Probe() {
    return useHandoffProject(
      source,
      { ...destination, environmentId, canProvisionProject: false },
      false,
    ).picker;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Probe />));
  const offered = [...container.querySelectorAll("p")].map((row) => row.textContent);
  act(() => root.unmount());

  expect(offered).toEqual(["Local repo"]);
});
