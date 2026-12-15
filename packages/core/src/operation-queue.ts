import type { MirrorPlan } from "./mirror-planner.js";
import type { SideSnapshot } from "./snapshot.js";

export const MAX_BATCH_FILES = 25;
export const MAX_BATCH_BYTES = 100 * 1024 * 1024;

export type SyncOperationType = "upload" | "download" | "delete-local" | "delete-remote";
export type SyncOperationState = "pending" | "in-progress";

export interface SyncQueueItem {
  id: string;
  localFingerprint?: { size: number; modifiedAt?: number; contentHash?: string };
  remoteFingerprint?: { size: number; gitObjectSha: string };
  type: SyncOperationType;
  path: string;
  size: number;
  state: SyncOperationState;
  queuedAt: number;
  attempts: number;
  lastError?: string;
}

export function reconcileSyncQueue(
  current: readonly SyncQueueItem[],
  plan: MirrorPlan,
  local: SideSnapshot,
  remote: SideSnapshot,
  now = Date.now()
): SyncQueueItem[] {
  const desired = new Map<string, Omit<SyncQueueItem, "state" | "queuedAt" | "attempts" | "lastError">>();
  for (const action of plan.actions) {
    if (action.type === "conflict" || action.type === "metadata-only") continue;
    const source = action.type === "upload" || action.type === "delete-remote"
      ? local.files.get(action.path)
      : remote.files.get(action.path) ?? local.files.get(action.path);
    const size = action.type === "delete-local" || action.type === "delete-remote" ? 0 : source?.size;
    if (size === undefined) throw new Error(`Не удалось определить размер файла для операции: ${action.path}`);
    const localFile = local.files.get(action.path);
    const remoteFile = remote.files.get(action.path);
    desired.set(action.path, {
      id: `${action.type}:${action.path}`,
      type: action.type,
      path: action.path,
      size,
      ...(localFile ? { localFingerprint: {
        size: localFile.size,
        ...(localFile.modifiedAt === undefined ? {} : { modifiedAt: localFile.modifiedAt }),
        ...(localFile.contentHash === undefined ? {} : { contentHash: localFile.contentHash })
      } } : {}),
      ...(remoteFile ? { remoteFingerprint: {
        size: remoteFile.size,
        gitObjectSha: remoteFile.gitObjectSha ?? ""
      } } : {})
    });
  }

  const result: SyncQueueItem[] = [];
  for (const item of current) {
    if (item.state === "in-progress") {
      result.push(item);
      desired.delete(item.path);
      continue;
    }
    const next = desired.get(item.path);
    if (!next) continue;
    result.push({
      ...next,
      state: "pending",
      queuedAt: item.type === next.type ? item.queuedAt : now,
      attempts: item.type === next.type ? item.attempts : 0,
      ...(item.type === next.type && item.lastError ? { lastError: item.lastError } : {})
    });
    desired.delete(item.path);
  }

  for (const item of desired.values()) {
    result.push({ ...item, state: "pending", queuedAt: now, attempts: 0 });
  }
  return result.sort((a, b) => a.queuedAt - b.queuedAt || a.path.localeCompare(b.path));
}

export function recoverInterruptedQueue(queue: readonly SyncQueueItem[]): SyncQueueItem[] {
  return queue.map(item => item.state === "in-progress"
    ? { ...item, state: "pending", attempts: item.attempts + 1, lastError: "Операция была прервана завершением приложения." }
    : item);
}

export function markOperationStarted(queue: readonly SyncQueueItem[], id: string): SyncQueueItem[] {
  return queue.map(item => item.id === id ? { ...item, state: "in-progress" } : item);
}

export function markOperationCompleted(queue: readonly SyncQueueItem[], id: string): SyncQueueItem[] {
  return queue.filter(item => item.id !== id);
}

export function markOperationFailed(
  queue: readonly SyncQueueItem[],
  id: string,
  message: string
): SyncQueueItem[] {
  return queue.map(item => item.id === id
    ? { ...item, state: "pending", attempts: item.attempts + 1, lastError: message.slice(0, 500) }
    : item);
}

/** Returns bounded batches; callers must execute batches and operations sequentially. */
export function buildOperationBatches(queue: readonly SyncQueueItem[]): SyncQueueItem[][] {
  const pending = queue.filter(item => item.state === "pending");
  const batches: SyncQueueItem[][] = [];
  let batch: SyncQueueItem[] = [];
  let bytes = 0;

  for (const item of pending) {
    const nextBytes = item.type === "upload" || item.type === "download" ? item.size : 0;
    if (batch.length > 0 && (batch.length >= MAX_BATCH_FILES || bytes + nextBytes > MAX_BATCH_BYTES)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    if (nextBytes > MAX_BATCH_BYTES) {
      throw new Error(`Файл превышает допустимый объём пакета: ${item.path}`);
    }
    batch.push(item);
    bytes += nextBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}
