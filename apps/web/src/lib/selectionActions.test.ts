import { describe, expect, it } from "vite-plus/test";
import {
  resolveSelectionViewportBounds,
  resolveTouchSelectionToolbarPosition,
  type TouchSelectionToolbarPlacement,
} from "./selectionActions";

describe("resolveTouchSelectionToolbarPosition", () => {
  const pane = { left: 0, top: 60, right: 360, bottom: 800 };
  const cover = { offsetLeft: 0, offsetTop: 0, width: 360, height: 800 };

  it("leaves out the composer and what the visual viewport cuts off", () => {
    const view = { innerWidth: 360, innerHeight: 800, visualViewport: cover };
    expect(resolveSelectionViewportBounds(view, pane, 150)).toEqual({ ...pane, bottom: 650 });
    expect(
      resolveSelectionViewportBounds(
        { ...view, visualViewport: { offsetLeft: 20, offsetTop: 100, width: 300, height: 400 } },
        pane,
        150,
      ),
    ).toEqual({ left: 20, top: 100, right: 320, bottom: 500 });
  });

  it.each<{
    name: string;
    selection: [top: number, bottom: number];
    previous?: TouchSelectionToolbarPlacement;
    expected: { placement: TouchSelectionToolbarPlacement; y: number };
  }>([
    { name: "room below", selection: [200, 300], expected: { placement: "bottom", y: 590 } },
    { name: "room above only", selection: [400, 520], expected: { placement: "top", y: 68 } },
    {
      name: "handle-only room above",
      selection: [180, 560],
      expected: { placement: "top", y: 68 },
    },
    {
      name: "neither edge clearing a drag handle",
      selection: [140, 574],
      expected: { placement: "middle", y: 329 },
    },
    { name: "no room", selection: [70, 640], expected: { placement: "middle", y: 329 } },
    {
      name: "a handle drag that keeps the top clear",
      selection: [240, 300],
      previous: "top",
      expected: { placement: "top", y: 68 },
    },
    {
      name: "a handle drag extending down toward the bottom edge",
      selection: [200, 580],
      previous: "bottom",
      expected: { placement: "top", y: 68 },
    },
    {
      name: "a handle drag that reaches the strip",
      selection: [400, 520],
      previous: "bottom",
      expected: { placement: "top", y: 68 },
    },
  ])("docks for $name", ({ selection: [top, bottom], previous, expected }) => {
    for (const { right, x } of [
      { right: 360, x: 8 },
      { right: 720, x: 188 },
    ]) {
      expect(
        resolveTouchSelectionToolbarPosition({
          available: { left: 0, top: 60, right, bottom: 650 },
          selection: { top, bottom },
          size: { width: 344, height: 52 },
          previousPlacement: previous ?? null,
        }),
      ).toEqual({ x, ...expected });
    }
  });
});
