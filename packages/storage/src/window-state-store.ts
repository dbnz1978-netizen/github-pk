import { PortableJsonStore } from "./portable-store.js";

const WINDOW_STATE_SCHEMA_VERSION = 1;

export interface WindowState {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

export class WindowStateStore {
  constructor(private readonly store: PortableJsonStore) {}

  async load(): Promise<WindowState | null> {
    try {
      const document = await this.store.read<unknown>(
        "settings/window-state.json", WINDOW_STATE_SCHEMA_VERSION
      );
      return validateWindowState(document.data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async save(state: WindowState): Promise<void> {
    await this.store.write(
      "settings/window-state.json", validateWindowState(state), WINDOW_STATE_SCHEMA_VERSION
    );
  }
}

function validateWindowState(value: unknown): WindowState {
  if (!value || typeof value !== "object") throw new Error("Window state has an invalid format.");
  const state = value as Record<string, unknown>;
  for (const field of ["x", "y", "width", "height"] as const) {
    if (typeof state[field] !== "number" || !Number.isFinite(state[field])) {
      throw new Error(`Window state field ${field} has an invalid value.`);
    }
  }
  if ((state.width as number) <= 0 || (state.height as number) <= 0) {
    throw new Error("Window state size must be positive.");
  }
  if (typeof state.maximized !== "boolean") {
    throw new Error("Window state field maximized has an invalid value.");
  }
  return {
    x: state.x as number,
    y: state.y as number,
    width: state.width as number,
    height: state.height as number,
    maximized: state.maximized
  };
}
