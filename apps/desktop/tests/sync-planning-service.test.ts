import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionRecord } from "@github-pk/shared";
import { DEFAULT_APP_SETTINGS } from "@github-pk/shared";
import type { GitHubClient } from "@github-pk/providers";
import type { ConnectionStore, MirrorStateStore, PortableTokenStore, SettingsStore, SyncQueueStore } from "@github-pk/storage";
import { SyncPlanningService } from "../src/main/sync-planning-service.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

function record(localPath: string): ConnectionRecord {
  return {
    id: "connection-1", name: "Test", description: "", owner: "owner", repository: "repo",
    branch: "main", localPath, tokenId: "token-1", enabled: false, hidden: false,
    notificationsEnabled: true, collapsed: false, order: 0, runtimeStatus: "disabled"
  };
}

function createService(options: {
  connection: ConnectionRecord;
  treeEntries: Array<{ path: string; sha: string; size?: number; mode?: string; type?: "blob" | "commit" }>;
  priorState?: unknown;
}) {
  const queueSaves: unknown[] = [];
  const stateSaves: unknown[] = [];
  const connections = { load: async () => [options.connection] } as unknown as ConnectionStore;
  const tokens = { read: async () => "test-token" } as unknown as PortableTokenStore;
  const settings = { load: async () => DEFAULT_APP_SETTINGS } as unknown as SettingsStore;
  const states = {
    load: async () => options.priorState ?? null,
    save: async (_id: string, state: unknown) => { stateSaves.push(state); }
  } as unknown as MirrorStateStore;
  const queues = {
    load: async () => [],
    save: async (_id: string, queue: unknown) => { queueSaves.push(queue); }
  } as unknown as SyncQueueStore;
  const client = {
    getDefaultBranchTree: vi.fn(async () => ({ sha: "tree-sha", commitSha: "head-sha", entries: options.treeEntries }))
  } as unknown as Pick<GitHubClient, "getDefaultBranchTree">;
  const service = new SyncPlanningService(
    connections, tokens, settings, states, queues, () => client
  );
  return { service, queueSaves, stateSaves, client };
}

describe("sync planning service", () => {
  it("prepares the initial local-authoritative plan and persists the queue", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-plan-"));
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "new.txt"), "new local file");
    const { service, queueSaves, stateSaves, client } = createService({
      connection: record(root),
      treeEntries: [{ path: "old.txt", sha: "remote-sha", size: 11 }]
    });
    const preview = await service.prepare("connection-1");
    expect(preview).toMatchObject({
      firstSync: true, upload: 1, deleteRemote: 1, download: 0, conflicts: 0,
      remoteHeadSha: "head-sha", remoteTreeSha: "tree-sha"
    });
    expect(queueSaves).toHaveLength(1);
    expect((queueSaves[0] as unknown[]).length).toBe(2);
    expect(stateSaves).toHaveLength(0);
    expect(client.getDefaultBranchTree).toHaveBeenCalledOnce();
  });

  it("reuses a local snapshot until watcher invalidation or the five-minute full scan", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-plan-cache-"));
    await writeFile(path.join(root, "first.txt"), "one");
    const { service } = createService({ connection: record(root), treeEntries: [] });

    const first = await service.prepare("connection-1");
    await writeFile(path.join(root, "second.txt"), "two");
    const cached = await service.prepare("connection-1");
    expect(first.upload).toBe(1);
    expect(cached.upload).toBe(1);

    service.invalidateLocalSnapshot("connection-1");
    const refreshed = await service.prepare("connection-1");
    expect(refreshed.upload).toBe(2);
  });

  it("reports existing remote paths as replacements in the initial plan", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-plan-"));
    await writeFile(path.join(root, "same.txt"), "local");
    const { service } = createService({
      connection: record(root),
      treeEntries: [{ path: "same.txt", sha: "a".repeat(40), size: 6 }]
    });
    const preview = await service.prepare("connection-1");
    expect(preview).toMatchObject({ upload: 1, replaceRemote: 1, deleteRemote: 0 });
  });

  it("refuses an incomplete remote snapshot and does not save a destructive queue", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-plan-"));
    const { service, queueSaves } = createService({
      connection: record(root),
      treeEntries: [{ path: "unknown.bin", sha: "remote-sha" }]
    });
    await expect(service.prepare("connection-1")).rejects.toThrow("Полный снимок получить не удалось");
    expect(queueSaves).toHaveLength(0);
  });

  it("stores a baseline when both sides are complete and already identical", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-plan-"));
    const { service, stateSaves, queueSaves } = createService({
      connection: record(root), treeEntries: []
    });
    const preview = await service.prepare("connection-1");
    expect(preview.firstSync).toBe(true);
    expect(preview.queueCount).toBe(0);
    expect(queueSaves).toHaveLength(1);
    expect(stateSaves).toHaveLength(1);
  });
});
