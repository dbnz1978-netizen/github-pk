import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface VersionedDocument<T> {
  schemaVersion: number;
  updatedAt: string;
  data: T;
}

export class UnsupportedSchemaVersionError extends Error {
  constructor(readonly found: number, readonly supported: number) {
    super(`Data schema ${found} is newer than supported schema ${supported}.`);
    this.name = "UnsupportedSchemaVersionError";
  }
}

export class PortableJsonStore {
  constructor(private readonly rootDirectory: string) {}

  resolve(relativePath: string): string {
    const target = path.resolve(this.rootDirectory, relativePath);
    const root = path.resolve(this.rootDirectory) + path.sep;
    if (!target.startsWith(root)) throw new Error("Storage path escapes the portable data directory.");
    return target;
  }

  async ensureDirectories(): Promise<void> {
    for (const name of ["tokens", "connections", "settings", "logs", "updates", "snapshots", "queue", "api"]) {
      await mkdir(this.resolve(name), { recursive: true });
    }
  }

  async read<T>(relativePath: string, supportedSchema: number): Promise<VersionedDocument<T>> {
    const raw = await readFile(this.resolve(relativePath), "utf8");
    const parsed = JSON.parse(raw) as VersionedDocument<T>;
    if (!Number.isInteger(parsed.schemaVersion) || parsed.schemaVersion < 1) {
      throw new Error("Stored document has an invalid schema version.");
    }
    if (parsed.schemaVersion > supportedSchema) {
      throw new UnsupportedSchemaVersionError(parsed.schemaVersion, supportedSchema);
    }
    return parsed;
  }

  async write<T>(relativePath: string, data: T, schemaVersion: number): Promise<void> {
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
      throw new Error("Schema version must be a positive integer.");
    }
    const target = this.resolve(relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
    const document: VersionedDocument<T> = {
      schemaVersion,
      updatedAt: new Date().toISOString(),
      data
    };
    try {
      await writeFile(temporary, JSON.stringify(document, null, 2), { encoding: "utf8", flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      const { unlink } = await import("node:fs/promises");
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
