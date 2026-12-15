import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deleteLocalFileSafely, readStableLocalFile, writeLocalFileAtomically } from "../src/main/local-file-operations.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });
async function createRoot(): Promise<string> {
  root = await mkdtemp(path.join(os.tmpdir(), "github-pk-file-ops-"));
  return root;
}
function sha256(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function gitBlobSha(value: Buffer): string {
  return createHash("sha1").update(Buffer.from(`blob ${value.length}\0`)).update(value).digest("hex");
}
async function* chunks(value: Buffer): AsyncGenerator<Buffer> {
  for (let offset = 0; offset < value.length; offset += 2) yield value.subarray(offset, offset + 2);
}

describe("safe local file operations", () => {
  it("streams a stable local file and verifies its SHA-256 before upload", async () => {
    const folder = await createRoot();
    const value = Buffer.from("stable file content");
    await writeFile(path.join(folder, "file.txt"), value);
    const result: Buffer[] = [];
    for await (const chunk of readStableLocalFile(folder, "file.txt", { size: value.length, sha256: sha256(value) })) {
      result.push(chunk);
    }
    expect(Buffer.concat(result).equals(value)).toBe(true);
  });

  it("creates parent folders and atomically writes a verified GitHub blob", async () => {
    const folder = await createRoot();
    const value = Buffer.from("downloaded result");
    await writeLocalFileAtomically(folder, "nested/deep/result.txt", chunks(value), value.length, gitBlobSha(value), null);
    await expect(readFile(path.join(folder, "nested", "deep", "result.txt"))).resolves.toEqual(value);
  });

  it("refuses to overwrite a local file that appeared after planning", async () => {
    const folder = await createRoot();
    const value = Buffer.from("unexpected");
    await writeFile(path.join(folder, "file.txt"), value);
    await expect(writeLocalFileAtomically(folder, "file.txt", chunks(Buffer.from("new")), 3, gitBlobSha(Buffer.from("new")), null))
      .rejects.toThrow("появился локально");
    await expect(readFile(path.join(folder, "file.txt"))).resolves.toEqual(value);
  });

  it("replaces an unchanged file only when its snapshot guard still matches", async () => {
    const folder = await createRoot();
    const oldValue = Buffer.from("old");
    const newValue = Buffer.from("new value");
    await writeFile(path.join(folder, "file.txt"), oldValue);
    await writeLocalFileAtomically(folder, "file.txt", chunks(newValue), newValue.length, gitBlobSha(newValue), {
      size: oldValue.length, sha256: sha256(oldValue)
    });
    await expect(readFile(path.join(folder, "file.txt"))).resolves.toEqual(newValue);
  });

  it("refuses to delete a file whose content changed after planning", async () => {
    const folder = await createRoot();
    const original = Buffer.from("original");
    const changed = Buffer.from("changed");
    await writeFile(path.join(folder, "file.txt"), changed);
    await expect(deleteLocalFileSafely(folder, "file.txt", {
      size: original.length, sha256: sha256(original)
    })).rejects.toThrow("изменился");
    await expect(readFile(path.join(folder, "file.txt"))).resolves.toEqual(changed);
  });

  it("deletes metadata-only files without reading or hashing their contents", async () => {
    const folder = await createRoot();
    const value = Buffer.from("large or excluded file metadata");
    const filePath = path.join(folder, "archive.bin");
    await writeFile(filePath, value);
    const { stat } = await import("node:fs/promises");
    const info = await stat(filePath);
    await deleteLocalFileSafely(folder, "archive.bin", { size: info.size, modifiedAt: info.mtimeMs });
    await expect(readFile(filePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects traversal paths before accessing the filesystem", async () => {
    const folder = await createRoot();
    await expect(writeLocalFileAtomically(folder, "../escape.txt", chunks(Buffer.from("x")), 1, gitBlobSha(Buffer.from("x")), null))
      .rejects.toThrow("переходный сегмент");
  });
});
