import { describe, expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../../test/render";
import { observeSelectionActions, type SelectionInputMode } from "./selectionActions";

function observeSurface() {
  using stack = new DisposableStack();
  stack.use(fakeTimers());
  const mount = () =>
    stack.adopt(document.body.appendChild(document.createElement("div")), (e) => e.remove());
  const element = mount();
  const toolbar = mount();
  let shown: SelectionInputMode | null = null;
  const actions = observeSelectionActions({
    element,
    getActionElement: () => (shown ? toolbar : null),
    restoreAfterScroll: true,
    onSelection: (inputMode) => {
      shown = inputMode;
    },
    onDismiss: () => {
      shown = null;
    },
  });
  stack.defer(() => actions.dispose());
  const pointer = (type: string, init: PointerEventInit = {}, target: HTMLElement = element) => {
    const event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerId: 7,
      pointerType: "touch",
      ...init,
    });
    target.dispatchEvent(event);
    return event;
  };
  /** Runs a read that is due now, but not one waiting for a scroll to settle. */
  const flush = () => void vi.advanceTimersByTime(40);
  const resources = stack.move();
  return {
    element,
    toolbar,
    actions,
    pointer,
    flush,
    shown: () => shown,
    longPress: () => {
      pointer("pointerdown");
      actions.selectionChanged();
      pointer("contextmenu");
      pointer("pointercancel");
      flush();
    },
    [Symbol.dispose]: () => resources.dispose(),
  };
}

describe("observeSelectionActions", () => {
  it("consumes Escape only while an action element is shown", () => {
    using stack = new DisposableStack();
    // A side chat pane listens around the viewport; the main chat listens on the window.
    const pane = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const element = pane.appendChild(document.createElement("div"));
    let actionElement: HTMLElement | null = document.createElement("button");
    const onDismiss = vi.fn(() => {
      actionElement = null;
    });
    const actions = observeSelectionActions({
      element,
      getActionElement: () => actionElement,
      onSelection: () => {},
      onDismiss,
    });
    stack.defer(() => actions.dispose());
    const reached: string[] = [];
    const onPane = () => reached.push("pane");
    const onWindow = () => reached.push("window");
    pane.addEventListener("keydown", onPane);
    window.addEventListener("keydown", onWindow);
    stack.defer(() => {
      pane.removeEventListener("keydown", onPane);
      window.removeEventListener("keydown", onWindow);
    });
    const escape = (target: EventTarget) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(escape(element)).toBe(true);
    expect(reached).toEqual([]);
    expect(escape(element)).toBe(false);
    expect(reached).toEqual(["pane", "window"]);

    reached.length = 0;
    actionElement = document.createElement("button");
    expect(escape(document.body)).toBe(true);
    expect(reached).toEqual([]);
    expect(onDismiss).toHaveBeenCalledTimes(3);
  });

  it.each([
    { ending: ["pointerup"] },
    { ending: ["contextmenu", "pointercancel"] },
    { ending: ["pointercancel", "contextmenu"] },
  ])("shows a touch selection that ends with $ending and follows its handles", ({ ending }) => {
    using surface = observeSurface();
    surface.pointer("pointerdown");
    surface.actions.selectionChanged();
    surface.flush();
    expect(surface.shown()).toBe("touch");
    for (const type of ending) expect(surface.pointer(type).defaultPrevented).toBe(false);
    surface.flush();
    expect(surface.shown()).toBe("touch");

    // Dragging a native handle reports selection changes and no pointer events.
    surface.actions.selectionChanged();
    expect(surface.actions.pending).toBe(true);
    surface.flush();
    expect(surface.shown()).toBe("touch");

    surface.element.dispatchEvent(new Event("scroll"));
    surface.actions.selectionChanged();
    surface.flush();
    expect(surface.shown()).toBeNull();
    vi.advanceTimersByTime(200);
    expect(surface.shown()).toBe("touch");
  });

  it("keeps mouse selections hidden until release and dismissed by a right click", () => {
    using surface = observeSurface();
    const mouse = { pointerType: "mouse", pointerId: 1 };
    surface.pointer("pointerdown", mouse);
    surface.actions.selectionChanged();
    surface.pointer("pointerup", mouse);
    expect(surface.actions.pending).toBe(false);
    surface.element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    surface.flush();
    expect(surface.shown()).toBe("pointer");

    // The mouse press replaces the touch that came before it.
    surface.longPress();
    expect(surface.shown()).toBe("touch");
    surface.pointer("pointerdown", { ...mouse, button: 2 });
    surface.pointer("contextmenu", { ...mouse, button: 2 });
    surface.actions.selectionChanged();
    expect(surface.actions.pending).toBe(false);
    expect(surface.shown()).toBeNull();
  });

  it.each(["pointerup", "pointercancel"])(
    "follows the handles after a toolbar press that ends in %s without an action",
    (ending) => {
      using surface = observeSurface();
      surface.longPress();
      const press = { pointerId: 8 };
      surface.pointer("pointerdown", press, surface.toolbar);
      surface.actions.selectionChanged();
      expect(surface.actions.pending).toBe(false);
      surface.pointer(ending, press, surface.toolbar);
      expect(surface.shown()).toBe("touch");
      surface.actions.selectionChanged();
      expect(surface.actions.pending).toBe(true);
    },
  );

  it("measures a touch selection again on resize and dismisses a mouse selection", () => {
    using surface = observeSurface();
    const mouse = { pointerType: "mouse", pointerId: 1 };
    surface.longPress();
    for (const target of [window, window.visualViewport!]) {
      target.dispatchEvent(new Event("resize"));
      expect(surface.shown()).toBe("touch");
      expect(surface.actions.pending).toBe(true);
      surface.flush();
    }
    surface.actions.cancel();
    window.dispatchEvent(new Event("resize"));
    expect(surface.actions.pending).toBe(false);

    surface.pointer("pointerdown", mouse);
    surface.pointer("pointerup", mouse);
    surface.element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    surface.flush();
    expect(surface.shown()).toBe("pointer");
    window.dispatchEvent(new Event("resize"));
    expect(surface.shown()).toBeNull();
    expect(surface.actions.pending).toBe(false);
  });
});
