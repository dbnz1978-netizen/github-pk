import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanLocalFolder } from "../src/main/local-scanner.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

describe("local folder scanner", () => {
  it("recursively hashes regular files using normalized relative paths", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-scan-"));
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested", "note.md"), "hello", "utf8");
    const result = await scanLocalFolder(root);
    const file = result.snapshot.files.get("nested/note.md");
    expect(result.snapshot.complete).toBe(true);
    expect(file?.contentHash).toBe(createHash("sha256").update("hello").digest("hex"));
    expect(file?.gitObjectSha).toBe(createHash("sha1").update(Buffer.from("blob 5\\0")).update("hello").digest("hex"));
    expect(result.snapshot.side).toBe("local");
  });

  it("tracks excluded file metadata without calculating its content hash", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-scan-"));
    await writeFile(path.join(root, "image.jpg"), "image bytes", "utf8");
    const result = await scanLocalFolder(root);
    const file = result.snapshot.files.get("image.jpg");
    expect(file?.size).toBe((await readFile(path.join(root, "image.jpg"))).byteLength);
    expect(file?.contentHash).toBeUndefined();
    expect(result.snapshot.complete).toBe(true);
  });

  it("honors a user-supplied extension exclusion list", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-scan-"));
    await writeFile(path.join(root, "private.data"), "data", "utf8");
    const result = await scanLocalFolder(root, [".data"]);
    expect(result.snapshot.files.get("private.data")?.contentHash).toBeUndefined();
  });

  it("rejects a file instead of accepting it as a folder root", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-scan-"));
    const file = path.join(root, "plain.txt");
    await writeFile(file, "text", "utf8");
    await expect(scanLocalFolder(file)).rejects.toThrow("обычную папку");
  });
});
