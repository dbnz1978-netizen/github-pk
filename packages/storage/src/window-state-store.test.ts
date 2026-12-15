import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PortableJsonStore } from "./portable-store.js";
import { WindowStateStore } from "./window-state-store.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

describe("window state store", () => {
  it("returns null when no window state file exists", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-window-"));
    const store = new WindowStateStore(new PortableJsonStore(root));
    await expect(store.load()).resolves.toBeNull();
  });

  it("persists and restores window bounds and maximized state", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-window-"));
    const store = new WindowStateStore(new PortableJsonStore(root));
    const state = { x: -960, y: 80, width: 700, height: 800, maximized: true };
    await store.save(state);
    await expect(store.load()).resolves.toEqual(state);
  });

  it("rejects malformed window bounds", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-window-"));
    const store = new WindowStateStore(new PortableJsonStore(root));
    await expect(store.save({ x: 1, y: 2, width: 0, height: 800, maximized: false }))
      .rejects.toThrow("size must be positive");
    await expect(store.save({ x: Number.NaN, y: 2, width: 700, height: 800, maximized: false }))
      .rejects.toThrow("x has an invalid value");
    await expect(store.save({ x: 1, y: 2, width: 700, height: 800, maximized: "yes" as never }))
      .rejects.toThrow("maximized");
  });

  it("rejects a newer unsupported schema", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-window-"));
    const target = path.join(root, "settings");
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "window-state.json"), JSON.stringify({
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      data: { x: 1, y: 2, width: 700, height: 800, maximized: false }
    }));
    const store = new WindowStateStore(new PortableJsonStore(root));
    await expect(store.load()).rejects.toThrow("newer than supported schema");
  });
});
