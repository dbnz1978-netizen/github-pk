import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PortableLog } from "./portable-log.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

async function logFiles(directory: string): Promise<Array<{ path: string; size: number }>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name !== "github-pk.log" && !entry.name.startsWith("github-pk-")) continue;
    const filePath = path.join(directory, entry.name);
    files.push({ path: filePath, size: (await stat(filePath)).size });
  }
  return files;
}

describe("portable log", () => {
  it("writes bounded JSON lines into the portable log directory", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-log-"));
    const directory = path.join(root, "logs");
    const log = new PortableLog(directory, { maxFileBytes: 10_000, maxTotalBytes: 20_000 });
    await log.write("info", "app.started", { version: "0.1.0" });
    const files = await logFiles(directory);
    expect(files).toHaveLength(1);
    const line = JSON.parse((await readFile(files[0].path, "utf8")).trim());
    expect(line).toMatchObject({ level: "info", event: "app.started", data: { version: "0.1.0" } });
    expect(Date.parse(line.timestamp)).toBeGreaterThan(0);
  });

  it("redacts token-like values and sensitive keys", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-log-"));
    const directory = path.join(root, "logs");
    const log = new PortableLog(directory);
    await log.write("error", "sync.failed", {
      token: "github_pat_1234567890abcdef",
      message: "Authorization: Bearer abc.def.ghi",
      nested: { password: "secret-password", safe: "visible" },
      error: new Error("request failed with github_pat_9876543210")
    });
    const content = await readFile(path.join(directory, "github-pk.log"), "utf8");
    expect(content).not.toContain("github_pat_1234567890abcdef");
    expect(content).not.toContain("github_pat_9876543210");
    expect(content).not.toContain("abc.def.ghi");
    expect(content).not.toContain("secret-password");
    expect(content).toContain("[REDACTED]");
    expect(content).toContain("visible");
  });

  it("rotates the active file and keeps the total size under the configured limit", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-log-"));
    const directory = path.join(root, "logs");
    const log = new PortableLog(directory, {
      maxFileBytes: 350, maxTotalBytes: 900, maxAgeMs: 60 * 60 * 1000
    });
    for (let index = 0; index < 30; index += 1) {
      await log.write("info", "test.event", { index, message: "x".repeat(80) });
    }
    const files = await logFiles(directory);
    expect(files.length).toBeGreaterThan(1);
    expect(files.reduce((sum, file) => sum + file.size, 0)).toBeLessThanOrEqual(900);
    for (const file of files) {
      const lines = (await readFile(file.path, "utf8")).trim().split("\n");
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it("removes old log files and leaves unrelated files alone", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-log-"));
    const directory = path.join(root, "logs");
    await mkdir(directory, { recursive: true });
    const oldLog = path.join(directory, "github-pk-old.log");
    const unrelated = path.join(directory, "unrelated.txt");
    await writeFile(oldLog, "old\n");
    await writeFile(unrelated, "keep\n");
    const past = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await utimes(oldLog, past, past);
    const log = new PortableLog(directory, { maxAgeMs: 60 * 60 * 1000 });
    await log.prune();
    expect(await logFiles(directory)).toEqual([]);
    expect(await readFile(unrelated, "utf8")).toBe("keep\n");
  });

  it("serializes concurrent writes", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-log-"));
    const directory = path.join(root, "logs");
    const log = new PortableLog(directory, { maxFileBytes: 10_000, maxTotalBytes: 20_000 });
    await Promise.all(Array.from({ length: 25 }, (_, index) =>
      log.write("info", "concurrent.event", { index })
    ));
    const files = await logFiles(directory);
    const lines = (await Promise.all(files.map(file => readFile(file.path, "utf8"))))
      .join("").trim().split("\n");
    expect(lines).toHaveLength(25);
    expect(lines.every(line => JSON.parse(line).event === "concurrent.event")).toBe(true);
  });
});
