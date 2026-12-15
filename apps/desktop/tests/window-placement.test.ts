import { describe, expect, it } from "vitest";
import { resolveWindowPlacement, type WindowDisplay } from "../src/main/window-placement.js";

const primary: WindowDisplay = {
  primary: true, workArea: { x: 0, y: 0, width: 1920, height: 1040 }
};
const secondary: WindowDisplay = {
  primary: false, workArea: { x: 1920, y: 0, width: 1920, height: 1040 }
};

describe("window placement", () => {
  it("centers the default 700x800 window on the primary display", () => {
    const placement = resolveWindowPlacement(null, [primary, secondary]);
    expect(placement).toEqual({
      bounds: { x: 610, y: 120, width: 700, height: 800 },
      maximized: false
    });
  });

  it("restores a visible window on the secondary display", () => {
    const placement = resolveWindowPlacement(
      { x: 2000, y: 100, width: 700, height: 800, maximized: true },
      [primary, secondary]
    );
    expect(placement).toEqual({
      bounds: { x: 2000, y: 100, width: 700, height: 800 },
      maximized: true
    });
  });

  it("moves a window from a disconnected display to the primary display", () => {
    const placement = resolveWindowPlacement(
      { x: 3000, y: 100, width: 700, height: 800, maximized: false },
      [primary]
    );
    expect(placement.bounds).toEqual({ x: 610, y: 120, width: 700, height: 800 });
  });

  it("clamps a partially visible window into the visible area", () => {
    const placement = resolveWindowPlacement(
      { x: -500, y: -100, width: 700, height: 800, maximized: false },
      [primary]
    );
    expect(placement.bounds.x).toBe(-500);
    expect(placement.bounds.y).toBe(0);
  });

  it("moves a fully off-screen window back to the primary display", () => {
    const placement = resolveWindowPlacement(
      { x: -5000, y: 200, width: 700, height: 800, maximized: false },
      [primary]
    );
    expect(placement.bounds).toEqual({ x: 610, y: 120, width: 700, height: 800 });
  });

  it("clamps saved size to the available work area while respecting minimum size", () => {
    const placement = resolveWindowPlacement(
      { x: 0, y: 0, width: 3000, height: 2000, maximized: false },
      [{ primary: true, workArea: { x: 0, y: 0, width: 1366, height: 728 } }]
    );
    expect(placement.bounds.width).toBe(1366);
    expect(placement.bounds.height).toBe(728);

    const defaultOnSmallDisplay = resolveWindowPlacement(null, [
      { primary: true, workArea: { x: 0, y: 0, width: 1366, height: 728 } }
    ]);
    expect(defaultOnSmallDisplay.bounds).toEqual({ x: 333, y: 0, width: 700, height: 728 });
  });

  it("rejects an empty display list instead of inventing a position", () => {
    expect(() => resolveWindowPlacement(null, [])).toThrow("No displays");
  });
});
