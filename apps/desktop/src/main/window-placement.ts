import type { WindowState } from "@github-pk/storage";

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowDisplay {
  workArea: WindowRect;
  primary: boolean;
}

export interface WindowPlacement {
  bounds: WindowRect;
  maximized: boolean;
}

const DEFAULT_WIDTH = 700;
const DEFAULT_HEIGHT = 800;
const MIN_WIDTH = 500;
const MIN_HEIGHT = 600;
const MIN_VISIBLE_WIDTH = 100;
const MIN_VISIBLE_HEIGHT = 40;

export function resolveWindowPlacement(
  saved: WindowState | null,
  displays: readonly WindowDisplay[]
): WindowPlacement {
  if (displays.length === 0) throw new Error("No displays are available to place the window.");
  const primary = displays.find(display => display.primary) ?? displays[0];

  if (!saved) {
    return {
      bounds: centerOnDisplay(primary.workArea, DEFAULT_WIDTH, DEFAULT_HEIGHT),
      maximized: false
    };
  }

  const best = findBestDisplay(saved, displays);
  if (!best || !hasVisibleArea(saved, best.workArea)) {
    return {
      bounds: centerOnDisplay(primary.workArea, saved.width, saved.height),
      maximized: saved.maximized
    };
  }

  const { workArea } = best;
  const width = fitSize(saved.width, MIN_WIDTH, workArea.width);
  const height = fitSize(saved.height, MIN_HEIGHT, workArea.height);
  const minX = workArea.x - width + MIN_VISIBLE_WIDTH;
  const maxX = workArea.x + workArea.width - MIN_VISIBLE_WIDTH;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - MIN_VISIBLE_HEIGHT;
  return {
    bounds: {
      x: clamp(saved.x, minX, maxX),
      y: clamp(saved.y, minY, maxY),
      width,
      height
    },
    maximized: saved.maximized
  };
}

function findBestDisplay(saved: WindowState, displays: readonly WindowDisplay[]): WindowDisplay | null {
  let best: WindowDisplay | null = null;
  let bestArea = 0;
  for (const display of displays) {
    const area = intersectionArea(saved, display.workArea);
    if (area > bestArea) {
      best = display;
      bestArea = area;
    }
  }
  return best;
}

function intersectionArea(saved: WindowState, workArea: WindowRect): number {
  const width = Math.max(0, Math.min(saved.x + saved.width, workArea.x + workArea.width) - Math.max(saved.x, workArea.x));
  const height = Math.max(0, Math.min(saved.y + saved.height, workArea.y + workArea.height) - Math.max(saved.y, workArea.y));
  return width * height;
}

function hasVisibleArea(saved: WindowState, workArea: WindowRect): boolean {
  const width = Math.max(0, Math.min(saved.x + saved.width, workArea.x + workArea.width) - Math.max(saved.x, workArea.x));
  const height = Math.max(0, Math.min(saved.y + saved.height, workArea.y + workArea.height) - Math.max(saved.y, workArea.y));
  return width >= MIN_VISIBLE_WIDTH && height >= MIN_VISIBLE_HEIGHT;
}

function centerOnDisplay(workArea: WindowRect, desiredWidth: number, desiredHeight: number): WindowRect {
  const width = fitSize(desiredWidth, MIN_WIDTH, workArea.width);
  const height = fitSize(desiredHeight, MIN_HEIGHT, workArea.height);
  return {
    x: workArea.x + Math.round(Math.max(0, workArea.width - width) / 2),
    y: workArea.y + Math.round(Math.max(0, workArea.height - height) / 2),
    width,
    height
  };
}

function fitSize(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(value, maximum));
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (minimum > maximum) return minimum;
  return Math.min(Math.max(value, minimum), maximum);
}
