import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionRecord } from "@github-pk/shared";
import { DEFAULT_APP_SETTINGS } from "@github-pk/shared";
import type { GitHubClient, GitHubTreeSnapshot } from "@github-pk/providers";
import type { ConnectionStore, MirrorStateStore, PortableTokenStore, SettingsStore, SyncQueueStore } from "@github-pk/storage";
import type { SyncQueueItem } from "@github-pk/core";
import { SyncExecutionService } from "../src/main/sync-execution-service.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

function connection(localPath: string): ConnectionRecord {
  return {
    id: "connection-1", name: "Test", description: "", owner: "owner", repository: "repo",
    branch: "main", localPath, tokenId: "token-1", enabled: false, hidden: false,
    notificationsEnabled: true, collapsed: false, order: 0, runtimeStatus: "disabled"
  };
}

describe("sync execution service", () => {
  it("executes an upload batch, persists queue completion and stores a fresh baseline", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-execute-"));
    await writeFile(path.join(root, "new.txt"), "new local file");
    const fileInfo = await stat(path.join(root, "new.txt"));
    const contentHash = createHash("sha256").update("new local file").digest("hex");
    const queue: SyncQueueItem[] = [{
      id: "upload:new.txt", type: "upload", path: "new.txt",
      size: 14, localFingerprint: { size: 14, modifiedAt: fileInfo.mtimeMs, contentHash },
      state: "pending", queuedAt: 1, attempts: 0
    }];
    const saves: SyncQueueItem[][] = [];
    const stateSave = vi.fn(async () => undefined);
    const remoteBefore: GitHubTreeSnapshot = { sha: "tree-before", commitSha: "head-before", entries: [] };
    const expectedBlobSha = createHash("sha1")
      .update(Buffer.from("blob 14\0", "utf8"))
      .update("new local file")
      .digest("hex");
    const remoteAfter: GitHubTreeSnapshot = {
      sha: "tree-after", commitSha: "head-after",
      entries: [{ path: "new.txt", mode: "100644", type: "blob", sha: expectedBlobSha, size: 14 }]
    };
    const client = {
      getDefaultBranchTree: vi.fn()
        .mockResolvedValueOnce(remoteBefore)
        .mockResolvedValueOnce(remoteAfter),
      getBranchRef: vi.fn(async () => ({ sha: "head-before" })),
      createBlobFromStream: vi.fn(async (_owner: string, _repo: string, source: AsyncIterable<Uint8Array>) => {
        let bytes = 0;
        for await (const chunk of source) bytes += chunk.length;
        expect(bytes).toBe(14);
        return { sha: "blob-created" };
      }),
      publishBatch: vi.fn(async () => ({ commitSha: "head-after", treeSha: "tree-after" }))
    } as unknown as GitHubClient;
    const service = new SyncExecutionService(
      { load: async () => [connection(root)] } as unknown as ConnectionStore,
      { read: async () => "token" } as unknown as PortableTokenStore,
      { load: async () => DEFAULT_APP_SETTINGS } as unknown as SettingsStore,
      { save: stateSave } as unknown as MirrorStateStore,
      {
        load: async () => queue,
        save: async (_id: string, value: readonly SyncQueueItem[]) => { saves.push([...value]); }
      } as unknown as SyncQueueStore,
      () => client
    );

    const result = await service.execute("connection-1");
    expect(result).toMatchObject({ completed: 1, remaining: 0, commitCount: 1, uploaded: 1 });
    expect(client.createBlobFromStream).toHaveBeenCalledOnce();
    expect(client.publishBatch).toHaveBeenCalledOnce();
    expect(saves.at(-1)).toEqual([]);
    expect(stateSave).toHaveBeenCalledOnce();
  });

  it("downloads a remote blob atomically and verifies its Git object hash", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-download-"));
    const remoteContent = "remote content";
    const remoteSize = Buffer.byteLength(remoteContent);
    const remoteBlobSha = createHash("sha1")
      .update(Buffer.from(`blob ${remoteSize}\0`, "utf8"))
      .update(remoteContent)
      .digest("hex");
    const remoteTree: GitHubTreeSnapshot = {
      sha: "tree-remote", commitSha: "head-remote",
      entries: [{ path: "folder/remote.txt", mode: "100644", type: "blob", sha: remoteBlobSha, size: remoteSize }]
    };
    const queue: SyncQueueItem[] = [{
      id: "download:folder/remote.txt", type: "download", path: "folder/remote.txt",
      size: remoteSize, remoteFingerprint: { size: remoteSize, gitObjectSha: remoteBlobSha },
      state: "pending", queuedAt: 1, attempts: 0
    }];
    const stateSave = vi.fn(async () => undefined);
    const client = {
      getDefaultBranchTree: vi.fn(async () => remoteTree),
      getRawBlobStream: vi.fn(async () => new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(remoteContent));
          controller.close();
        }
      }))
    } as unknown as GitHubClient;
    const service = new SyncExecutionService(
      { load: async () => [connection(root)] } as unknown as ConnectionStore,
      { read: async () => "token" } as unknown as PortableTokenStore,
      { load: async () => DEFAULT_APP_SETTINGS } as unknown as SettingsStore,
      { save: stateSave } as unknown as MirrorStateStore,
      {
        load: async () => queue,
        save: vi.fn(async () => undefined)
      } as unknown as SyncQueueStore,
      () => client
    );

    const result = await service.execute("connection-1");
    expect(result).toMatchObject({ completed: 1, remaining: 0, downloaded: 1 });
    expect(await readFile(path.join(root, "folder", "remote.txt"), "utf8")).toBe(remoteContent);
    expect(client.getRawBlobStream).toHaveBeenCalledOnce();
    expect(stateSave).toHaveBeenCalledOnce();
  });

  it("stops before publishing when GitHub branch changed and preserves the operation for retry", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-execute-"));
    await writeFile(path.join(root, "new.txt"), "new local file");
    const fileInfo = await stat(path.join(root, "new.txt"));
    const contentHash = createHash("sha256").update("new local file").digest("hex");
    const queue: SyncQueueItem[] = [{
      id: "upload:new.txt", type: "upload", path: "new.txt",
      size: 14, localFingerprint: { size: 14, modifiedAt: fileInfo.mtimeMs, contentHash },
      state: "pending", queuedAt: 1, attempts: 0
    }];
    let latest: readonly SyncQueueItem[] = queue;
    const client = {
      getDefaultBranchTree: vi.fn(async () => ({ sha: "tree-before", commitSha: "head-before", entries: [] })),
      getBranchRef: vi.fn(async () => ({ sha: "different-head" })),
      createBlobFromStream: vi.fn(),
      publishBatch: vi.fn()
    } as unknown as GitHubClient;
    const service = new SyncExecutionService(
      { load: async () => [connection(root)] } as unknown as ConnectionStore,
      { read: async () => "token" } as unknown as PortableTokenStore,
      { load: async () => DEFAULT_APP_SETTINGS } as unknown as SettingsStore,
      { save: vi.fn() } as unknown as MirrorStateStore,
      {
        load: async () => [...latest],
        save: async (_id: string, value: readonly SyncQueueItem[]) => { latest = [...value]; }
      } as unknown as SyncQueueStore,
      () => client
    );

    await expect(service.execute("connection-1")).rejects.toThrow("Ветка GitHub изменилась");
    expect(client.createBlobFromStream).not.toHaveBeenCalled();
    expect(client.publishBatch).not.toHaveBeenCalled();
    expect(latest).toHaveLength(1);
    expect(latest[0]).toMatchObject({ state: "pending", attempts: 1 });
  });

  it("finishes the current batch and stops before the next batch after shutdown is requested", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-execute-"));
    const queue: SyncQueueItem[] = [];
    for (let index = 0; index < 26; index += 1) {
      const name = `file-${String(index).padStart(2, "0")}.txt`;
      const content = `content ${index}`;
      const filePath = path.join(root, name);
      await writeFile(filePath, content);
      const fileInfo = await stat(filePath);
      queue.push({
        id: `upload:${name}`, type: "upload", path: name,
        size: Buffer.byteLength(content),
        localFingerprint: {
          size: Buffer.byteLength(content),
          modifiedAt: fileInfo.mtimeMs,
          contentHash: createHash("sha256").update(content).digest("hex")
        },
        state: "pending", queuedAt: index, attempts: 0
      });
    }
    let latest: readonly SyncQueueItem[] = queue;
    const stateSave = vi.fn(async () => undefined);
    const client = {
      getDefaultBranchTree: vi.fn(async () => ({
        sha: "tree-before", commitSha: "head-before", entries: []
      })),
      getBranchRef: vi.fn(async () => ({ sha: "head-before" })),
      createBlobFromStream: vi.fn(async (_owner: string, _repo: string, source: AsyncIterable<Uint8Array>) => {
        for await (const _chunk of source) { /* consume the stream */ }
        return { sha: "blob-created" };
      }),
      publishBatch: vi.fn(async () => {
        service.requestStop();
        return { commitSha: "head-after", treeSha: "tree-after" };
      })
    } as unknown as GitHubClient;
    let service: SyncExecutionService;
    service = new SyncExecutionService(
      { load: async () => [connection(root)] } as unknown as ConnectionStore,
      { read: async () => "token" } as unknown as PortableTokenStore,
      { load: async () => DEFAULT_APP_SETTINGS } as unknown as SettingsStore,
      { save: stateSave } as unknown as MirrorStateStore,
      {
        load: async () => [...latest],
        save: async (_id: string, value: readonly SyncQueueItem[]) => { latest = [...value]; }
      } as unknown as SyncQueueStore,
      () => client
    );

    const result = await service.execute("connection-1");
    expect(result).toMatchObject({ completed: 25, remaining: 1, uploaded: 25, commitCount: 1 });
    expect(client.createBlobFromStream).toHaveBeenCalledTimes(25);
    expect(client.publishBatch).toHaveBeenCalledOnce();
    expect(client.getDefaultBranchTree).toHaveBeenCalledOnce();
    expect(latest).toHaveLength(1);
    expect(latest[0]).toMatchObject({ path: "file-25.txt", state: "pending" });
    expect(stateSave).not.toHaveBeenCalled();
    await expect(service.waitForIdle()).resolves.toBeUndefined();
  });
});
