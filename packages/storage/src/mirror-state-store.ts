import { unlink } from "node:fs/promises";
import type { FileBaseline, MirrorBaseline, SideSnapshot, SnapshotFile } from "@github-pk/core";
import { PortableJsonStore } from "./portable-store.js";

const MIRROR_STATE_SCHEMA = 1;

interface SerializedSnapshot {
  side: "local" | "remote";
  complete: boolean;
  capturedAt: number;
  files: SnapshotFile[];
}

interface SerializedMirrorState {
  local: SerializedSnapshot;
  remote: SerializedSnapshot;
  baseline: Array<{ path: string; local?: SnapshotFile; remote?: SnapshotFile }>;
}

export interface MirrorState {
  local: SideSnapshot;
  remote: SideSnapshot;
  baseline: MirrorBaseline;
}

export class MirrorStateStore {
  constructor(private readonly store: PortableJsonStore) {}

  async load(connectionId: string): Promise<MirrorState | null> {
    const key = validateConnectionId(connectionId);
    try {
      const document = await this.store.read<unknown>(`snapshots/${key}.json`, MIRROR_STATE_SCHEMA);
      return deserializeState(document.data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async save(connectionId: string, state: MirrorState): Promise<void> {
    const key = validateConnectionId(connectionId);
    const serialized = serializeState(state);
    await this.store.write(`snapshots/${key}.json`, serialized, MIRROR_STATE_SCHEMA);
  }

  async delete(connectionId: string): Promise<void> {
    const key = validateConnectionId(connectionId);
    await unlink(this.store.resolve(`snapshots/${key}.json`)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

function validateConnectionId(value: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(value)) {
    throw new Error("Некорректный идентификатор подключения для снимка.");
  }
  return value;
}

function validatePath(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.startsWith("/") || value.includes("\\")
    || /^[a-z]:/i.test(value) || value.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Снимок содержит небезопасный относительный путь.");
  }
}

function validateFile(value: unknown): SnapshotFile {
  if (!value || typeof value !== "object") throw new Error("Запись файла в снимке имеет неверный формат.");
  const file = value as Record<string, unknown>;
  validatePath(file.path);
  if (typeof file.size !== "number" || !Number.isFinite(file.size) || file.size < 0) {
    throw new Error("Размер файла в снимке имеет неверный формат.");
  }
  if (typeof file.extension !== "string") throw new Error("Расширение файла в снимке имеет неверный формат.");
  for (const field of ["modifiedAt"] as const) {
    if (file[field] !== undefined && (typeof file[field] !== "number" || !Number.isFinite(file[field]))) {
      throw new Error(`Поле ${field} в снимке имеет неверный формат.`);
    }
  }
  for (const field of ["contentHash", "gitObjectSha"] as const) {
    if (file[field] !== undefined && typeof file[field] !== "string") {
      throw new Error(`Поле ${field} в снимке имеет неверный формат.`);
    }
  }
  if (file.unsupported !== undefined && typeof file.unsupported !== "boolean") {
    throw new Error("Признак неподдерживаемого файла имеет неверный формат.");
  }
  return {
    path: file.path,
    size: file.size,
    extension: file.extension,
    ...(file.modifiedAt === undefined ? {} : { modifiedAt: file.modifiedAt as number }),
    ...(file.contentHash === undefined ? {} : { contentHash: file.contentHash as string }),
    ...(file.gitObjectSha === undefined ? {} : { gitObjectSha: file.gitObjectSha as string }),
    ...(file.unsupported === undefined ? {} : { unsupported: file.unsupported as boolean })
  };
}

function serializeSnapshot(snapshot: SideSnapshot, expectedSide: "local" | "remote"): SerializedSnapshot {
  if (snapshot.side !== expectedSide || typeof snapshot.complete !== "boolean"
    || !Number.isFinite(snapshot.capturedAt) || !(snapshot.files instanceof Map)) {
    throw new Error("Снимок имеет неверную структуру.");
  }
  const files = [...snapshot.files.values()].map(validateFile);
  if (files.length !== snapshot.files.size) throw new Error("Снимок содержит повторяющиеся пути.");
  return { side: expectedSide, complete: snapshot.complete, capturedAt: snapshot.capturedAt, files };
}

function deserializeSnapshot(value: unknown, expectedSide: "local" | "remote"): SideSnapshot {
  if (!value || typeof value !== "object") throw new Error("Сохранённый снимок имеет неверный формат.");
  const data = value as Record<string, unknown>;
  if (data.side !== expectedSide || typeof data.complete !== "boolean"
    || typeof data.capturedAt !== "number" || !Number.isFinite(data.capturedAt)
    || !Array.isArray(data.files)) {
    throw new Error("Сохранённый снимок имеет неверную структуру.");
  }
  const files = new Map<string, SnapshotFile>();
  for (const rawFile of data.files) {
    const file = validateFile(rawFile);
    if (files.has(file.path)) throw new Error("Сохранённый снимок содержит повторяющиеся пути.");
    files.set(file.path, file);
  }
  return { side: expectedSide, complete: data.complete, capturedAt: data.capturedAt, files };
}

function serializeState(state: MirrorState): SerializedMirrorState {
  const local = serializeSnapshot(state.local, "local");
  const remote = serializeSnapshot(state.remote, "remote");
  const baseline: SerializedMirrorState["baseline"] = [];
  for (const [filePath, record] of state.baseline) {
    validatePath(filePath);
    baseline.push({
      path: filePath,
      ...(record.local ? { local: validateFile(record.local) } : {}),
      ...(record.remote ? { remote: validateFile(record.remote) } : {})
    });
  }
  return { local, remote, baseline };
}

function deserializeState(value: unknown): MirrorState {
  if (!value || typeof value !== "object") throw new Error("Состояние зеркала имеет неверный формат.");
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.baseline)) throw new Error("Базовое состояние зеркала имеет неверный формат.");
  const baseline = new Map<string, FileBaseline>();
  for (const entry of data.baseline) {
    if (!entry || typeof entry !== "object") throw new Error("Запись базового состояния имеет неверный формат.");
    const item = entry as Record<string, unknown>;
    validatePath(item.path);
    if (baseline.has(item.path)) throw new Error("Базовое состояние содержит повторяющиеся пути.");
    baseline.set(item.path, {
      ...(item.local === undefined ? {} : { local: validateFile(item.local) }),
      ...(item.remote === undefined ? {} : { remote: validateFile(item.remote) })
    });
  }
  return {
    local: deserializeSnapshot(data.local, "local"),
    remote: deserializeSnapshot(data.remote, "remote"),
    baseline
  };
}
