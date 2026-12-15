import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PortableJsonStore } from "./portable-store.js";
import { SyncQueueStore } from "./sync-queue-store.js";
import type { SyncQueueItem } from "@github-pk/core";
let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });
const item: SyncQueueItem = {
  id: "upload:docs/readme.md", type: "upload", path: "docs/readme.md", size: 120,
  state: "pending", queuedAt: 100, attempts: 1, lastError: "temporary failure"
};
describe("sync queue store", () => {
  it("persists pending operations between application runs", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-queue-"));
    const store = new SyncQueueStore(new PortableJsonStore(root));
    await store.save("connection-1", [item]);
    await expect(store.load("connection-1")).resolves.toEqual([item]);
  });
  it("returns an empty queue for a connection without queued work", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-queue-"));
    await expect(new SyncQueueStore(new PortableJsonStore(root)).load("connection-1")).resolves.toEqual([]);
  });
  it("rejects unsafe paths and duplicate operations for one path", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-queue-"));
    const store = new SyncQueueStore(new PortableJsonStore(root));
    await expect(store.save("connection-1", [{ ...item, path: "../secret" }])).rejects.toThrow("небезопасен");
    await expect(store.save("connection-1", [item, { ...item, id: "upload:copy" }])).rejects.toThrow("повторяется");
  });
  it("deletes only the selected connection queue", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-queue-"));
    const store = new SyncQueueStore(new PortableJsonStore(root));
    await store.save("connection-1", [item]); await store.save("connection-2", [item]);
    await store.delete("connection-1");
    await expect(store.load("connection-1")).resolves.toEqual([]);
    await expect(store.load("connection-2")).resolves.toEqual([item]);
  });
});
