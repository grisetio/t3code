import { isElectron } from "~/env";

export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;
const SELECTION_SCROLL_SETTLE_MS = 150;
const SELECTION_TOOLBAR_GAP = 6;
// What the browser draws below a touch selection: Chromium its handles, iOS Safari its Copy bar.
const TOUCH_HANDLE_HEIGHT = 32;
const IOS_COPY_BAR_HEIGHT = 64;
const SELECTION_TOOLBAR_MARGIN = 8;
// Where the cursor sits across the toolbar: over its first action, past the border and padding.
const RELEASE_INSET = 16;
// Room for the handles and the menu Android draws around a selection.
const TOUCH_TOOLBAR_BOTTOM_CLEARANCE = 112;
const TOUCH_TOOLBAR_TOP_CLEARANCE = 96;
// Minimum gap from a selection end to clear an Android drag handle before falling back to middle.
const TOUCH_TOOLBAR_HANDLE_CLEARANCE = 48;

/** What the reader last selected with. A touch laptop or a foldable with a mouse uses several. */
export type SelectionInputMode = "touch" | "pointer" | "keyboard";

type SelectionToolbarSpace = {
  bounds: SelectionRect;
  viewport: { width: number; height: number };
};

/** The widest a selection toolbar can be inside the visible part of `bounds`. */
function resolveSelectionToolbarMaxWidth({ bounds, viewport }: SelectionToolbarSpace) {
  const width = Math.min(bounds.right, viewport.width) - Math.max(bounds.left, 0);
  return Math.max(0, width - 2 * SELECTION_TOOLBAR_MARGIN);
}

/**
 * Places a selection toolbar below the selection so it never covers the selected text. It lines up
 * with `releaseX`, where a mouse drag let go, or else with `anchorLeft`. Without room below inside
 * `bounds` and the window it goes above. Only a selection that leaves no room on either side is
 * overlapped, at its bottom edge.
 */
export function resolveSelectionToolbarPosition(
  options: SelectionToolbarSpace & {
    selection: { top: number; bottom: number };
    anchorLeft: number;
    releaseX?: number | null;
    touchClearance?: number;
    size: { width: number; height: number };
  },
) {
  const { bounds, selection, anchorLeft, releaseX, size, viewport } = options;
  const minLeft = Math.max(bounds.left, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxLeft = Math.min(bounds.right, viewport.width) - SELECTION_TOOLBAR_MARGIN - size.width;
  const minTop = Math.max(bounds.top, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxTop = Math.min(bounds.bottom, viewport.height) - SELECTION_TOOLBAR_MARGIN - size.height;
  const left = releaseX == null ? anchorLeft : releaseX - RELEASE_INSET;
  const below = Math.max(
    selection.bottom + (options.touchClearance ?? 0) + SELECTION_TOOLBAR_GAP,
    minTop,
  );
  const above = Math.min(selection.top - SELECTION_TOOLBAR_GAP - size.height, maxTop);
  return {
    x: Math.max(minLeft, Math.min(left, maxLeft)),
    y: below <= maxTop ? below : above >= minTop ? above : Math.max(minTop, maxTop),
  };
}

type SelectionRect = { left: number; top: number; right: number; bottom: number };

/** The boxes that clip `element`'s content, from itself up to but excluding `until`. */
export function selectionClipRects(element: Element | null, until: Element | null = null) {
  const clips: SelectionRect[] = [];
  for (let current = element; current && current !== until; current = current.parentElement) {
    const style = getComputedStyle(current);
    const clipX = style.overflowX !== "visible";
    const clipY = style.overflowY !== "visible";
    if (!clipX && !clipY) continue;
    const bounds = current.getBoundingClientRect();
    const left = bounds.left + current.clientLeft;
    const top = bounds.top + current.clientTop;
    clips.push({
      left: clipX ? left : -Infinity,
      right: clipX ? left + current.clientWidth : Infinity,
      top: clipY ? top : -Infinity,
      bottom: clipY ? top + current.clientHeight : Infinity,
    });
  }
  return clips;
}

/**
 * The part of `bounds` on screen, less `bottomInset` covered by an overlay. Browser zoom and
 * an on-screen keyboard shrink the visual viewport without moving `bounds`.
 */
export function resolveSelectionViewportBounds(
  view: {
    innerWidth: number;
    innerHeight: number;
    visualViewport: Pick<VisualViewport, "offsetLeft" | "offsetTop" | "width" | "height"> | null;
  },
  bounds: SelectionRect,
  bottomInset = 0,
): SelectionRect {
  const {
    offsetLeft: left,
    offsetTop: top,
    width,
    height,
  } = view.visualViewport ?? {
    offsetLeft: 0,
    offsetTop: 0,
    width: view.innerWidth,
    height: view.innerHeight,
  };
  return {
    left: Math.max(bounds.left, left),
    top: Math.max(bounds.top, top),
    right: Math.min(bounds.right, left + width),
    bottom: Math.min(Math.max(bounds.top, bounds.bottom - bottomInset), top + height),
  };
}

export type TouchSelectionToolbarPlacement = "bottom" | "top" | "middle";

function resolveTouchPlacement(
  clearance: { bottom: number; top: number },
  previous: TouchSelectionToolbarPlacement | null,
  touchClearance: number,
): TouchSelectionToolbarPlacement {
  const previousEdge = previous === "middle" ? null : previous;
  const roomy = {
    bottom: clearance.bottom >= TOUCH_TOOLBAR_BOTTOM_CLEARANCE,
    top: clearance.top >= TOUCH_TOOLBAR_TOP_CLEARANCE,
  };
  if (previousEdge && roomy[previousEdge]) return previousEdge;
  if (roomy.bottom) return "bottom";
  if (roomy.top) return "top";
  const widerEdge = clearance.bottom >= clearance.top ? "bottom" : "top";
  // When neither edge clears a drag handle, sit inside the selection away from both ends.
  const minimumGap = Math.max(
    TOUCH_TOOLBAR_HANDLE_CLEARANCE,
    touchClearance + SELECTION_TOOLBAR_GAP,
  );
  return clearance[widerEdge] >= minimumGap ? widerEdge : "middle";
}

/**
 * Docks a touch toolbar to an edge of `available`, away from the native handles and menu that
 * sit next to the selection. `previousPlacement` keeps it on its edge while a handle is dragged.
 */
export function resolveTouchSelectionToolbarPosition({
  available,
  selection,
  size,
  previousPlacement = null,
  touchClearance = 0,
}: {
  available: SelectionRect;
  selection: { top: number; bottom: number };
  size: { width: number; height: number };
  previousPlacement?: TouchSelectionToolbarPlacement | null;
  touchClearance?: number;
}): { x: number; y: number; placement: TouchSelectionToolbarPlacement } {
  const minLeft = available.left + SELECTION_TOOLBAR_MARGIN;
  const maxLeft = available.right - SELECTION_TOOLBAR_MARGIN - size.width;
  const minTop = available.top + SELECTION_TOOLBAR_MARGIN;
  const maxTop = Math.max(minTop, available.bottom - SELECTION_TOOLBAR_MARGIN - size.height);
  const placement = resolveTouchPlacement(
    { bottom: maxTop - selection.bottom, top: selection.top - (minTop + size.height) },
    previousPlacement,
    touchClearance,
  );
  const middle = (available.top + available.bottom - size.height) / 2;
  const y = { bottom: maxTop, top: minTop, middle: Math.max(minTop, Math.min(middle, maxTop)) };
  return {
    x: Math.max(minLeft, Math.min((available.left + available.right - size.width) / 2, maxLeft)),
    y: y[placement],
    placement,
  };
}

/** Sizes and places a mounted toolbar. Returns the touch edge to pass back on the next call. */
export function placeSelectionToolbar(
  toolbar: HTMLElement,
  {
    view,
    placement,
    inputMode,
    bottomInset = 0,
    previousPlacement,
  }: {
    view: Window;
    placement: {
      bounds: SelectionRect;
      selection: { top: number; bottom: number };
      anchorLeft: number;
      releaseX?: number | null;
      touchClearance?: number;
    };
    inputMode: SelectionInputMode;
    bottomInset?: number;
    previousPlacement: TouchSelectionToolbarPlacement | null;
  },
): TouchSelectionToolbarPlacement | null {
  const viewport = { width: view.innerWidth, height: view.innerHeight };
  const touch = inputMode === "touch";
  const bounds = touch
    ? resolveSelectionViewportBounds(view, placement.bounds, bottomInset)
    : placement.bounds;
  // Set before measuring: a narrow pane wraps the actions, which changes the height, and an
  // earlier position near the right edge would wrap them sooner.
  toolbar.style.left = "0px";
  toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds, viewport })}px`;
  const size = { width: toolbar.offsetWidth, height: toolbar.offsetHeight };
  const touchPosition = touch
    ? resolveTouchSelectionToolbarPosition({
        available: bounds,
        selection: placement.selection,
        touchClearance: placement.touchClearance ?? 0,
        size,
        previousPlacement,
      })
    : null;
  const position =
    touchPosition ?? resolveSelectionToolbarPosition({ ...placement, size, viewport });
  toolbar.style.left = `${position.x}px`;
  toolbar.style.top = `${position.y}px`;
  return touchPosition?.placement ?? null;
}

export function isSelectionRectVisible(rect: SelectionRect, clips: readonly SelectionRect[]) {
  const { left, top, right, bottom } = intersectSelectionRects(rect, clips);
  return right > left && bottom > top;
}

export function intersectSelectionRects(rect: SelectionRect, clips: readonly SelectionRect[]) {
  let { left, top, right, bottom } = rect;
  for (const clip of clips) {
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  return { left, top, right, bottom };
}

/**
 * Interactive popovers pass getActionElement to keep editing their fields from replacing the
 * captured source selection.
 */
export function observeSelectionActions({
  element,
  getActionElement,
  restoreAfterScroll = false,
  immediateMultiClick = false,
  canHandleTouchSelection,
  onSelection,
  onDismiss,
}: {
  element: HTMLElement;
  getActionElement?: () => HTMLElement | null;
  restoreAfterScroll?: boolean;
  /**
   * Show double- and triple-click selections at once instead of waiting out the multi-click
   * interval. The action must then sit clear of the spot where a following click lands.
   */
  immediateMultiClick?: boolean;
  /** Only take over a touch context menu when this surface can act on the selection. */
  canHandleTouchSelection?: (target: EventTarget | null) => boolean;
  /**
   * `releaseX` is where a single-click mouse or pen drag let go; null for every other selection.
   * `touchClearance` is the space to leave below a touch selection; 0 for every other one.
   */
  onSelection: (
    releaseX: number | null,
    inputMode: SelectionInputMode,
    touchClearance: number,
  ) => void;
  onDismiss: (reason: "interaction" | "cancel") => void;
}) {
  const document = element.ownerDocument;
  const view = document.defaultView!;
  const visualViewport = view.visualViewport;
  let recordedInputMode: SelectionInputMode | null = null;
  let pointerDown = false;
  let pointerId: number | null = null;
  /** The pointer pressing the toolbar, which must not change the selection it acts on. */
  let actionPointerId: number | null = null;
  let gestureActive = false;
  let dismissed = false;
  let restorable = false;
  let restoreOnFocus = false;
  let releaseX: number | null = null;
  let timer: number | null = null;
  let frame: number | null = null;
  // Above 0 while the browser's own handles own the selection.
  let touchClearance = 0;
  let clearanceBeforePress = 0;
  let selectedDuringPress = false;

  const isActionTarget = (target: EventTarget | null) =>
    target !== null && (getActionElement?.()?.contains(target as Node) ?? false);
  const inputMode = () =>
    recordedInputMode ?? (view.matchMedia("(pointer: coarse)").matches ? "touch" : "pointer");

  const cancelPending = () => {
    if (timer !== null) view.clearTimeout(timer);
    if (frame !== null) view.cancelAnimationFrame(frame);
    timer = frame = null;
  };
  const cancel = () => {
    cancelPending();
    pointerDown = gestureActive = false;
    actionPointerId = null;
    touchClearance = clearanceBeforePress = 0;
    dismissed = true;
    restorable = restoreOnFocus = false;
  };
  const dismiss = () => {
    cancel();
    onDismiss("cancel");
  };
  const schedule = (delay: number, x: number | null = null) => {
    restorable = true;
    releaseX = x;
    cancelPending();
    timer = view.setTimeout(() => {
      timer = null;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        onSelection(x, inputMode(), touchClearance);
      });
    }, delay);
  };
  // A read already pending sees the latest selection, and a scroll keeps its settle time.
  const scheduleRead = () => {
    if (!dismissed && timer === null && frame === null) schedule(0);
  };
  const onContextMenu = (event: MouseEvent) => {
    const pointerType = "pointerType" in event ? event.pointerType : "";
    const fromTouch = pointerType
      ? pointerType === "touch"
      : event.button === 0 && recordedInputMode === "touch";
    // Android Chrome sends another contextmenu without a pointer type on handle release.
    if ((fromTouch || touchClearance > 0) && !dismissed) {
      if (!canHandleTouchSelection) return;
      if (touchClearance > 0 || canHandleTouchSelection(event.target)) {
        // Keep the browser's Copy bar, but not Electron's edit menu over the handles.
        if (isElectron) event.preventDefault();
        recordedInputMode = "touch";
        touchClearance = TOUCH_HANDLE_HEIGHT;
        pointerDown = gestureActive = false;
        schedule(0);
        return;
      }
    }
    cancel();
    onDismiss("interaction");
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    if (isActionTarget(event.target)) {
      cancelPending();
      pointerDown = gestureActive = false;
      // The press can end without an action, so the selection stays live for the next change.
      actionPointerId = event.pointerId;
      return;
    }
    clearanceBeforePress = event.pointerType === "touch" ? touchClearance : 0;
    touchClearance = 0;
    cancelPending();
    recordedInputMode = event.pointerType === "touch" ? "touch" : "pointer";
    pointerId = event.pointerId;
    pointerDown = event.button === 0;
    actionPointerId = null;
    const inside = element.contains(event.target as Node);
    gestureActive = false;
    dismissed = true;
    restorable = restoreOnFocus = false;
    if (inside) onDismiss("interaction");
    else if (getActionElement?.()) onDismiss("cancel");
  };
  const onSelectionStart = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    const target = event.target as Element | null;
    if (target?.closest("button, [role=button]")) return;
    gestureActive = event.button === 0 && !event.defaultPrevented;
    dismissed = !gestureActive;
    selectedDuringPress = false;
  };
  const onPointerUp = (event: PointerEvent) => {
    if (event.pointerId === actionPointerId) actionPointerId = null;
    if (!event.isPrimary || event.pointerId !== pointerId || event.button !== 0) return;
    // Preventing pointerdown (for example on a toolbar) can suppress mouseup.
    pointerDown = false;
    clearanceBeforePress = 0;
    // A long press or a pen can end without the mouseup that finishes a mouse selection.
    if (gestureActive && (event.pointerType === "touch" || event.pointerType === "pen")) {
      gestureActive = false;
      if (event.pointerType === "pen") schedule(0, event.clientX);
      else if (selectedDuringPress && canHandleTouchSelection?.(event.target)) {
        // iOS Safari ends a long press here, without contextmenu or mouseup.
        touchClearance = IOS_COPY_BAR_HEIGHT;
        schedule(0);
      } else scheduleRead();
    }
  };
  const onPointerCancel = (event: PointerEvent) => {
    if (event.pointerId === actionPointerId) {
      actionPointerId = null;
      return;
    }
    const active = event.pointerId === pointerId;
    if (event.pointerType !== "touch" && !(active && recordedInputMode === "touch")) {
      dismiss();
      return;
    }
    if (!active) return;
    // The browser took the touch over, to scroll or to select natively.
    pointerDown = gestureActive = false;
    clearanceBeforePress = 0;
    scheduleRead();
  };
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) return;
    pointerDown = false;
    if (!gestureActive) return;
    gestureActive = false;
    if (event.detail >= 2) {
      schedule(immediateMultiClick ? 0 : SELECTION_MULTI_CLICK_INTERVAL_MS);
    } else {
      schedule(0, inputMode() === "touch" ? null : event.clientX);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.currentTarget === document && event.composedPath().includes(element)) return;
    if (isActionTarget(event.target) && event.key !== "Escape") return;
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (getActionElement?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    } else if (!pointerDown) {
      cancelPending();
      recordedInputMode = "keyboard";
      gestureActive = false;
      touchClearance = clearanceBeforePress = 0;
      dismissed = false;
    }
  };
  const onFocusIn = (event: FocusEvent) => {
    if (isActionTarget(event.target)) cancelPending();
    else if (!pointerDown && getActionElement?.()) dismiss();
  };
  const onBlur = () => {
    // Focus inside the action element cancels the observer while its actions stay shown.
    const restore = (!dismissed && restorable) || Boolean(getActionElement?.());
    dismiss();
    restoreOnFocus = restore;
  };
  const onFocus = () => {
    if (!restoreOnFocus) return;
    restoreOnFocus = dismissed = false;
    schedule(0, releaseX);
  };
  const scrollMovesSelection = (scroller: Node) => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed) return true;
    const range = selection.getRangeAt(0);
    const common = range.commonAncestorContainer;
    // A selection in a shadow tree is outside `element` here, so what moves it is unknown.
    if (!element.contains(common) || scroller.contains(common)) return true;
    if (!range.intersectsNode(scroller)) return false;
    // A triple-click range can end at offset 0 of the next block without selecting its text.
    const inside = range.cloneRange();
    if (!scroller.contains(range.startContainer)) inside.setStart(scroller, 0);
    if (!scroller.contains(range.endContainer)) inside.setEnd(scroller, scroller.childNodes.length);
    return inside.toString() !== "";
  };
  const onScroll = (event: Event) => {
    if (!scrollMovesSelection(event.target as Node)) return;
    cancelPending();
    releaseX = null;
    // Autoscroll during a drag must not cancel that gesture's eventual release.
    if (!pointerDown) {
      if (restoreAfterScroll && !dismissed && restorable) schedule(SELECTION_SCROLL_SETTLE_MS);
      else dismissed = true;
    }
    onDismiss("cancel");
  };
  const remeasureTouch = () => {
    if (restorable && inputMode() === "touch") scheduleRead();
  };
  const onResize = () => {
    // Android resizes for its URL bar, its keyboard, and a fold, with the selection intact.
    if (inputMode() === "touch") remeasureTouch();
    else dismiss();
  };

  /** Places the actions again when the page moved the selection without changing it. */
  const refresh = () => {
    if (actionPointerId !== null || isActionTarget(document.activeElement)) return;
    // Android selects during the press, and its handles then move the ends without one.
    if (inputMode() !== "touch" && (pointerDown || gestureActive)) onDismiss("cancel");
    else scheduleRead();
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  element.addEventListener("pointerdown", onSelectionStart);
  view.addEventListener("pointerup", onPointerUp);
  view.addEventListener("mouseup", onMouseUp);
  view.addEventListener("pointercancel", onPointerCancel);
  element.addEventListener("keydown", onKeyDown);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("focusin", onFocusIn);
  element.addEventListener("contextmenu", onContextMenu, true);
  element.addEventListener("scroll", onScroll, true);
  view.addEventListener("blur", onBlur);
  view.addEventListener("focus", onFocus);
  view.addEventListener("resize", onResize);
  visualViewport?.addEventListener("resize", remeasureTouch);
  visualViewport?.addEventListener("scroll", remeasureTouch);

  return {
    get pending() {
      return timer !== null || frame !== null;
    },
    cancel,
    refresh,
    selectionChanged() {
      if (actionPointerId !== null || isActionTarget(document.activeElement)) return;
      // Safari reports the press on a handle but never its end. A tap collapses the selection.
      if (
        !dismissed &&
        clearanceBeforePress > 0 &&
        document.getSelection()?.isCollapsed === false
      ) {
        pointerDown = gestureActive = dismissed = false;
        touchClearance = clearanceBeforePress;
        clearanceBeforePress = 0;
      }
      if (touchClearance > 0 && !dismissed) {
        // Native handle drags only deliver selectionchange. Wait for the range to settle.
        onDismiss("cancel");
        schedule(SELECTION_SCROLL_SETTLE_MS);
        return;
      }
      if (gestureActive) selectedDuringPress = true;
      refresh();
    },
    dispose() {
      cancel();
      document.removeEventListener("pointerdown", onPointerDown, true);
      element.removeEventListener("pointerdown", onSelectionStart);
      view.removeEventListener("pointerup", onPointerUp);
      view.removeEventListener("mouseup", onMouseUp);
      view.removeEventListener("pointercancel", onPointerCancel);
      element.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("contextmenu", onContextMenu, true);
      element.removeEventListener("scroll", onScroll, true);
      view.removeEventListener("blur", onBlur);
      view.removeEventListener("focus", onFocus);
      view.removeEventListener("resize", onResize);
      visualViewport?.removeEventListener("resize", remeasureTouch);
      visualViewport?.removeEventListener("scroll", remeasureTouch);
    },
  };
}
