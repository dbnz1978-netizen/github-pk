import type { SyncOperationType, SyncQueueItem } from "@github-pk/core";
import { unlink } from "node:fs/promises";
import { PortableJsonStore } from "./portable-store.js";

const QUEUE_SCHEMA_VERSION = 1;
const OPERATION_TYPES = new Set<SyncOperationType>(["upload", "download", "delete-local", "delete-remote"]);
const OPERATION_STATES = new Set(["pending", "in-progress"]);

export class SyncQueueStore {
  constructor(private readonly store: PortableJsonStore) {}
  async load(connectionId: string): Promise<SyncQueueItem[]> {
    const key = validateConnectionId(connectionId);
    try {
      const document = await this.store.read<unknown>(`queue/${key}.json`, QUEUE_SCHEMA_VERSION);
      return validateQueue(document.data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  async save(connectionId: string, queue: readonly SyncQueueItem[]): Promise<void> {
    const key = validateConnectionId(connectionId);
    await this.store.write(`queue/${key}.json`, validateQueue(queue), QUEUE_SCHEMA_VERSION);
  }
  async delete(connectionId: string): Promise<void> {
    const key = validateConnectionId(connectionId);
    await unlink(this.store.resolve(`queue/${key}.json`)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}
function validateConnectionId(value: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(value)) {
    throw new Error("Некорректный идентификатор подключения для очереди.");
  }
  return value;
}
function validateQueue(value: unknown): SyncQueueItem[] {
  if (!Array.isArray(value)) throw new Error("Сохранённая очередь имеет неверный формат.");
  const ids = new Set<string>(); const paths = new Set<string>();
  return value.map(raw => {
    if (!raw || typeof raw !== "object") throw new Error("Запись очереди имеет неверный формат.");
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id || item.id.length > 8192 || ids.has(item.id)) {
      throw new Error("Идентификатор операции очереди имеет неверный формат или повторяется.");
    }
    if (typeof item.path !== "string" || !item.path || item.path.startsWith("/")
      || item.path.includes("\\") || /^[a-z]:/i.test(item.path)
      || item.path.split("/").some(part => !part || part === "." || part === "..") || paths.has(item.path)) {
      throw new Error("Путь операции очереди небезопасен или повторяется.");
    }
    if (typeof item.type !== "string" || !OPERATION_TYPES.has(item.type as SyncOperationType)) {
      throw new Error("Тип операции очереди не поддерживается.");
    }
    if (typeof item.state !== "string" || !OPERATION_STATES.has(item.state)) {
      throw new Error("Состояние операции очереди не поддерживается.");
    }
    if (typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 0
      || typeof item.queuedAt !== "number" || !Number.isFinite(item.queuedAt)
      || typeof item.attempts !== "number" || !Number.isSafeInteger(item.attempts) || item.attempts < 0
      || (item.lastError !== undefined && typeof item.lastError !== "string")) {
      throw new Error("Метаданные операции очереди имеют неверный формат.");
    }
    const localFingerprint = validateLocalFingerprint(item.localFingerprint);
    const remoteFingerprint = validateRemoteFingerprint(item.remoteFingerprint);
    ids.add(item.id); paths.add(item.path);
    return {
      id: item.id, type: item.type as SyncOperationType, path: item.path, size: item.size,
      state: item.state as "pending" | "in-progress", queuedAt: item.queuedAt, attempts: item.attempts,
      ...(localFingerprint ? { localFingerprint } : {}),
      ...(remoteFingerprint ? { remoteFingerprint } : {}),
      ...(item.lastError === undefined ? {} : { lastError: (item.lastError as string).slice(0, 500) })
    };
  });
}

function validateLocalFingerprint(value: unknown): SyncQueueItem["localFingerprint"] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("Локальный отпечаток операции имеет неверный формат.");
  const item = value as Record<string, unknown>;
  if (typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 0
    || (item.modifiedAt !== undefined && (typeof item.modifiedAt !== "number" || !Number.isFinite(item.modifiedAt)))
    || (item.contentHash !== undefined && (typeof item.contentHash !== "string" || !/^[a-f0-9]{64}$/i.test(item.contentHash)))) {
    throw new Error("Локальный отпечаток операции содержит некорректные данные.");
  }
  return {
    size: item.size,
    ...(item.modifiedAt === undefined ? {} : { modifiedAt: item.modifiedAt as number }),
    ...(item.contentHash === undefined ? {} : { contentHash: item.contentHash as string })
  };
}

function validateRemoteFingerprint(value: unknown): SyncQueueItem["remoteFingerprint"] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("Удалённый отпечаток операции имеет неверный формат.");
  const item = value as Record<string, unknown>;
  if (typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 0
    || typeof item.gitObjectSha !== "string" || !/^[a-f0-9]{40}$/i.test(item.gitObjectSha)) {
    throw new Error("Удалённый отпечаток операции содержит некорректные данные.");
  }
  return { size: item.size, gitObjectSha: item.gitObjectSha };
}
