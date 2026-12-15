import { appendFile, mkdir, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

const DEFAULT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const ACTIVE_LOG_FILE = "github-pk.log";
const LOG_FILE_PREFIX = "github-pk-";

export type LogLevel = "info" | "warn" | "error";

export interface PortableLogOptions {
  maxTotalBytes?: number;
  maxFileBytes?: number;
  maxAgeMs?: number;
}

/** Bounded JSON-lines logger inside the portable app directory. */
export class PortableLog {
  private readonly maxTotalBytes: number;
  private readonly maxFileBytes: number;
  private readonly maxAgeMs: number;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly directory: string, options: PortableLogOptions = {}) {
    this.maxTotalBytes = Math.max(1, Math.floor(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES));
    this.maxFileBytes = Math.max(
      1, Math.min(Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES), this.maxTotalBytes)
    );
    this.maxAgeMs = Math.max(0, Math.floor(options.maxAgeMs ?? DEFAULT_MAX_AGE_MS));
  }

  write(level: LogLevel, event: string, data?: Record<string, unknown>): Promise<void> {
    const line = formatLine(level, event, data);
    this.chain = this.chain.then(() => this.appendLine(line)).catch(() => undefined);
    return this.chain;
  }

  prune(): Promise<void> {
    this.chain = this.chain.then(() => this.pruneFiles()).catch(() => undefined);
    return this.chain;
  }

  private async appendLine(line: string): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const activePath = path.join(this.directory, ACTIVE_LOG_FILE);
    const lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
    let activeSize = 0;
    try {
      activeSize = (await stat(activePath)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (activeSize > 0 && activeSize + lineBytes > this.maxFileBytes) {
      await this.rotateActive(activePath);
    }
    await appendFile(activePath, `${line}\n`, { encoding: "utf8" });
    await this.pruneFiles();
  }

  private async rotateActive(activePath: string): Promise<void> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let target = path.join(this.directory, `${LOG_FILE_PREFIX}${stamp}.log`);
    let suffix = 1;
    while (await exists(target)) {
      target = path.join(this.directory, `${LOG_FILE_PREFIX}${stamp}-${suffix}.log`);
      suffix += 1;
    }
    try {
      await rename(activePath, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async pruneFiles(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const files: Array<{ path: string; modifiedAt: number; size: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name !== ACTIVE_LOG_FILE && !entry.name.startsWith(LOG_FILE_PREFIX)) continue;
      const filePath = path.join(this.directory, entry.name);
      try {
        const info = await stat(filePath);
        files.push({ path: filePath, modifiedAt: info.mtimeMs, size: info.size });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    const cutoff = Date.now() - this.maxAgeMs;
    const remaining: typeof files = [];
    for (const file of files) {
      if (file.modifiedAt < cutoff) {
        await unlink(file.path).catch(ignoreMissing);
      } else {
        remaining.push(file);
      }
    }

    remaining.sort((left, right) =>
      left.modifiedAt - right.modifiedAt || left.path.localeCompare(right.path));
    let totalBytes = remaining.reduce((sum, file) => sum + file.size, 0);
    while (totalBytes > this.maxTotalBytes && remaining.length > 0) {
      const oldest = remaining.shift()!;
      await unlink(oldest.path).catch(ignoreMissing);
      totalBytes -= oldest.size;
    }
  }
}

function formatLine(level: LogLevel, event: string, data?: Record<string, unknown>): string {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...(data === undefined ? {} : { data: sanitizeValue(data, 0, new Set()) })
  };
  return redactSecrets(JSON.stringify(entry));
}

function sanitizeValue(value: unknown, depth: number, seen: Set<object>): unknown {
  if (depth > 6) return "[TRUNCATED]";
  if (typeof value === "string") return redactSecrets(value);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) {
    return { name: value.name, message: redactSecrets(value.message) };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 200).map(item => sanitizeValue(item, depth + 1, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = /token|secret|password|authorization|credential/i.test(key)
        ? "[REDACTED]"
        : sanitizeValue(item, depth + 1, seen);
    }
    seen.delete(value);
    return output;
  }
  return String(value);
}

function redactSecrets(value: string): string {
  return value
    .replace(/github_pat_[A-Za-z0-9_]+/g, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function ignoreMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
}
