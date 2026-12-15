import { describe, expect, it } from "vitest";
import { buildOperationBatches, markOperationCompleted, markOperationFailed, markOperationStarted, MAX_BATCH_BYTES, MAX_BATCH_FILES, reconcileSyncQueue } from "./operation-queue.js";
import type { MirrorPlan } from "./mirror-planner.js";
import type { SideSnapshot } from "./snapshot.js";

const local: SideSnapshot = {
  side: "local", complete: true, capturedAt: 10,
  files: new Map([["a.txt", { path: "a.txt", size: 20, extension: ".txt", contentHash: "a" }]])
};
const remote: SideSnapshot = {
  side: "remote", complete: true, capturedAt: 10,
  files: new Map([["b.txt", { path: "b.txt", size: 30, extension: ".txt", gitObjectSha: "b" }]])
};

describe("persistent sync queue rules", () => {
  it("creates one queued operation per path and ignores metadata/conflict actions", () => {
    const plan: MirrorPlan = {
      actions: [
        { type: "upload", path: "a.txt", replacesRemote: false },
        { type: "download", path: "b.txt", replacesLocal: false },
        { type: "metadata-only", path: "photo.jpg", reason: "excluded-extension" },
        { type: "conflict", path: "conflict.txt", reason: "both-sides-changed" }
      ],
      counts: { upload: 1, download: 1, deleteLocal: 0, deleteRemote: 0, metadataOnly: 1, conflicts: 1 }
    };
    const queue = reconcileSyncQueue([], plan, local, remote, 100);
    expect(queue.map(item => [item.type, item.path, item.size])).toEqual([
      ["upload", "a.txt", 20], ["download", "b.txt", 30]
    ]);
  });

  it("coalesces stale pending operations but preserves an active file operation", () => {
    const plan: MirrorPlan = {
      actions: [{ type: "upload", path: "a.txt", replacesRemote: false }],
      counts: { upload: 1, download: 0, deleteLocal: 0, deleteRemote: 0, metadataOnly: 0, conflicts: 0 }
    };
    const existing = [
      { id: "download:old.txt", type: "download" as const, path: "old.txt", size: 4, state: "pending" as const, queuedAt: 1, attempts: 0 },
      { id: "download:active.txt", type: "download" as const, path: "active.txt", size: 4, state: "in-progress" as const, queuedAt: 2, attempts: 1 }
    ];
    const queue = reconcileSyncQueue(existing, plan, local, remote, 200);
    expect(queue.map(item => item.path)).toContain("active.txt");
    expect(queue.map(item => item.path)).toContain("a.txt");
    expect(queue.map(item => item.path)).not.toContain("old.txt");
    expect(queue.find(item => item.path === "active.txt")?.state).toBe("in-progress");
  });

  it("restores in-progress operations as pending after an application crash", async () => {
    const { recoverInterruptedQueue } = await import("./operation-queue.js");
    const item = { id: "upload:a.txt", type: "upload" as const, path: "a.txt", size: 20, state: "in-progress" as const, queuedAt: 1, attempts: 2 };
    expect(recoverInterruptedQueue([item])).toEqual([{
      ...item, state: "pending", attempts: 3, lastError: "Операция была прервана завершением приложения."
    }]);
  });


  it("drops a recovered operation when a fresh plan proves it already completed", async () => {
    const { recoverInterruptedQueue } = await import("./operation-queue.js");
    const interrupted = {
      id: "delete-local:gone.txt", type: "delete-local" as const, path: "gone.txt",
      size: 0, state: "in-progress" as const, queuedAt: 1, attempts: 0
    };
    const recovered = recoverInterruptedQueue([interrupted]);
    const empty: SideSnapshot = { side: "local", complete: true, capturedAt: 20, files: new Map() };
    const remoteEmpty: SideSnapshot = { side: "remote", complete: true, capturedAt: 20, files: new Map() };
    const noActions: MirrorPlan = {
      actions: [],
      counts: { upload: 0, download: 0, deleteLocal: 0, deleteRemote: 0, metadataOnly: 0, conflicts: 0 }
    };
    expect(reconcileSyncQueue(recovered, noActions, empty, remoteEmpty, 20)).toEqual([]);
  });

  it("supports starting, retrying and completing an operation", () => {
    const item = { id: "upload:a.txt", type: "upload" as const, path: "a.txt", size: 20, state: "pending" as const, queuedAt: 1, attempts: 0 };
    const started = markOperationStarted([item], item.id);
    expect(started[0].state).toBe("in-progress");
    const failed = markOperationFailed(started, item.id, "temporary network error");
    expect(failed[0]).toMatchObject({ state: "pending", attempts: 1, lastError: "temporary network error" });
    expect(markOperationCompleted(failed, item.id)).toEqual([]);
  });

  it("splits work into batches within the 25-file and 100 MiB limits", () => {
    const queue = Array.from({ length: MAX_BATCH_FILES + 2 }, (_, index) => ({
      id: `upload:${index}`, type: "upload" as const, path: `${index}.txt`, size: 1,
      state: "pending" as const, queuedAt: index, attempts: 0
    }));
    const batches = buildOperationBatches(queue);
    expect(batches.map(batch => batch.length)).toEqual([MAX_BATCH_FILES, 2]);
    const large = Array.from({ length: 3 }, (_, index) => ({
      id: `upload-large:${index}`, type: "upload" as const, path: `${index}.bin`,
      size: Math.floor(MAX_BATCH_BYTES / 2), state: "pending" as const, queuedAt: index, attempts: 0
    }));
    expect(buildOperationBatches(large).map(batch => batch.length)).toEqual([2, 1]);
  });

  it("rejects a single operation larger than the batch content limit", () => {
    const item = { id: "upload:huge", type: "upload" as const, path: "huge.bin", size: MAX_BATCH_BYTES + 1, state: "pending" as const, queuedAt: 1, attempts: 0 };
    expect(() => buildOperationBatches([item])).toThrow("превышает допустимый объём пакета");
  });
});
