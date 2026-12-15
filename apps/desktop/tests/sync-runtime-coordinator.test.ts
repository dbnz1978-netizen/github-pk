import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FSWatcher } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_APP_SETTINGS, type ConnectionRecord } from "@github-pk/shared";
import { isUnavailableFolderError, SyncRuntimeCoordinator } from "../src/main/sync-runtime-coordinator.js";

describe("removable folder recovery classification", () => {
  it.each(["ENOENT", "ENOTDIR", "ENODEV", "EIO", "EBUSY"])(
    "recognizes %s as an unavailable local folder or drive",
    code => {
      expect(isUnavailableFolderError(Object.assign(new Error("drive unavailable"), { code }))).toBe(true);
    }
  );

  it.each(["EACCES", "EPERM", "ECONNRESET", "ETIMEDOUT"])(
    "does not misclassify %s as a missing removable drive",
    code => {
      expect(isUnavailableFolderError(Object.assign(new Error("operation failed"), { code }))).toBe(false);
    }
  );

  it("rejects non-system errors", () => {
    expect(isUnavailableFolderError(new Error("unknown failure"))).toBe(false);
    expect(isUnavailableFolderError(null)).toBe(false);
  });
});

describe("SyncRuntimeCoordinator removable-drive watcher recovery", () => {
  it("notifies the renderer when a connection status changes", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "github-pk-status-"));
    const missingFolder = path.join(temp, "missing");
    let records: ConnectionRecord[] = [{
      id: "connection-1", name: "Status", description: "", owner: "owner", repository: "repo",
      branch: "main", localPath: missingFolder, tokenId: "token-1", enabled: true, hidden: false,
      notificationsEnabled: true, collapsed: false, order: 0, runtimeStatus: "working"
    }];
    const connections = {
      load: vi.fn(async () => records),
      save: vi.fn(async (next: ConnectionRecord[]) => { records = next; })
    };
    const watchImpl = (() => {
      throw Object.assign(new Error("missing folder"), { code: "ENOENT" });
    }) as unknown as typeof import("node:fs").watch;
    const coordinator = new SyncRuntimeCoordinator(
      connections as never, {} as never, {} as never, {} as never,
      {} as never, {} as never, {} as never, watchImpl
    );
    const listener = vi.fn();
    coordinator.setStatusListener(listener);
    try {
      await coordinator.refreshConnections();
      expect(listener).toHaveBeenCalledWith("connection-1", "folder-unavailable");
    } finally {
      await coordinator.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("recreates a watcher after the selected folder disappears and returns", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "github-pk-watch-"));
    const root = path.join(temp, "removable");
    await mkdir(root);
    let records: ConnectionRecord[] = [{
      id: "connection-1", name: "USB", description: "", owner: "owner", repository: "repo",
      branch: "main", localPath: root, tokenId: "token-1", enabled: true, hidden: false,
      notificationsEnabled: true, collapsed: false, order: 0, runtimeStatus: "working"
    }];
    const connections = {
      load: vi.fn(async () => records),
      save: vi.fn(async (next: ConnectionRecord[]) => { records = next; })
    };
    const watchers: Array<EventEmitter & { close: () => void; closed: boolean }> = [];
    const watchImpl = ((filePath: string) => {
      if (!existsSync(filePath)) throw Object.assign(new Error("drive missing"), { code: "ENOENT" });
      const watcher = new EventEmitter() as EventEmitter & { close: () => void; closed: boolean };
      watcher.closed = false;
      watcher.close = () => { watcher.closed = true; };
      watchers.push(watcher);
      return watcher as unknown as FSWatcher;
    }) as unknown as typeof import("node:fs").watch;
    const coordinator = new SyncRuntimeCoordinator(
      connections as never, {} as never, {} as never, {} as never,
      {} as never, {} as never, {} as never, watchImpl
    );

    try {
      await coordinator.refreshConnections();
      expect(watchers).toHaveLength(1);
      await rm(root, { recursive: true, force: true });
      await coordinator.refreshConnections();
      expect(watchers[0]?.closed).toBe(true);
      expect(records[0]?.runtimeStatus).toBe("folder-unavailable");

      await mkdir(root);
      await coordinator.refreshConnections();
      expect(watchers).toHaveLength(2);
      expect(watchers[1]?.closed).toBe(false);
    } finally {
      await coordinator.stop();
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe("SyncRuntimeCoordinator interrupted queue recovery", () => {
  it("recovers durable in-progress operations before polling or planning resumes", async () => {
    const queued = [{
      id: "delete-local:already-deleted.txt", type: "delete-local" as const,
      path: "already-deleted.txt", size: 0, state: "in-progress" as const,
      queuedAt: 10, attempts: 2
    }];
    let saved: readonly typeof queued[number][] | undefined;
    const connections = {
      load: vi.fn(async () => [{
        id: "connection-1", name: "Test", description: "", owner: "owner", repository: "repo",
        branch: "main", localPath: "unused", tokenId: "token-1", enabled: false, hidden: false,
        notificationsEnabled: true, collapsed: false, order: 0, runtimeStatus: "disabled"
      }])
    };
    const queues = {
      load: vi.fn(async () => queued),
      save: vi.fn(async (_id: string, value: readonly typeof queued[number][]) => { saved = value; })
    };
    const coordinator = new SyncRuntimeCoordinator(
      connections as never, {} as never, {} as never, {} as never,
      {} as never, queues as never, {} as never
    );

    await coordinator.start();
    try {
      expect(queues.load).toHaveBeenCalledWith("connection-1");
      expect(saved).toEqual([{
        ...queued[0], state: "pending", attempts: 3,
        lastError: "Операция была прервана завершением приложения."
      }]);
    } finally {
      await coordinator.stop();
    }
  });
});

describe("SyncRuntimeCoordinator graceful shutdown", () => {
  it("waits for the current connection run to finish before resolving stopAndWait", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "github-pk-stop-"));
    try {
      let records: ConnectionRecord[] = [{
        id: "connection-1", name: "Test", description: "", owner: "owner", repository: "repo",
        branch: "main", localPath: temp, tokenId: "token-1", enabled: true, hidden: false,
        notificationsEnabled: true, collapsed: false, order: 0, runtimeStatus: "working"
      }];
      let releaseExecution: (() => void) | undefined;
      let markStarted: (() => void) | undefined;
      const executionStarted = new Promise<void>(resolve => { markStarted = resolve; });
      const execution = {
        execute: vi.fn(() => new Promise<void>(resolve => {
          releaseExecution = resolve;
          markStarted?.();
        }))
      };
      const watchImpl = (() => {
        const watcher = new EventEmitter() as EventEmitter & { close: () => void };
        watcher.close = () => undefined;
        return watcher as unknown as FSWatcher;
      }) as unknown as typeof import("node:fs").watch;
      const coordinator = new SyncRuntimeCoordinator(
        {
          load: vi.fn(async () => records),
          save: vi.fn(async (next: ConnectionRecord[]) => { records = next; })
        } as never,
        { load: vi.fn(async () => ({ local: {}, remote: {}, baseline: new Map() })) } as never,
        { load: vi.fn(async () => DEFAULT_APP_SETTINGS) } as never,
        {
          prepare: vi.fn(async () => ({ conflicts: 0, queueCount: 1 })),
          invalidateLocalSnapshot: vi.fn()
        } as never,
        execution as never,
        { load: vi.fn(async () => []) } as never,
        { read: vi.fn(async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); }) } as never,
        watchImpl
      );

      try {
        await coordinator.start();
        await executionStarted;
        let stopped = false;
        const stopping = coordinator.stopAndWait().then(() => { stopped = true; });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(stopped).toBe(false);
        releaseExecution?.();
        await stopping;
        expect(stopped).toBe(true);
        expect(execution.execute).toHaveBeenCalledOnce();
      } finally {
        await coordinator.stop();
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
