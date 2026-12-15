import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PortableJsonStore } from "./portable-store.js";
import { MirrorStateStore } from "./mirror-state-store.js";
import type { MirrorState, SideSnapshot, SnapshotFile } from "@github-pk/core";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

function makeState(): MirrorState {
  const localFile: SnapshotFile = { path: "docs/readme.md", size: 10, extension: ".md", contentHash: "local-hash" };
  const remoteFile: SnapshotFile = { path: "docs/readme.md", size: 10, extension: ".md", gitObjectSha: "git-blob-sha" };
  const local: SideSnapshot = { side: "local", complete: true, capturedAt: 100, files: new Map([[localFile.path, localFile]]) };
  const remote: SideSnapshot = { side: "remote", complete: true, capturedAt: 101, files: new Map([[remoteFile.path, remoteFile]]) };
  return { local, remote, baseline: new Map([["docs/readme.md", { local: localFile, remote: remoteFile }]]) };
}

describe("mirror state store", () => {
  it("round-trips local and remote snapshots plus the per-side baseline", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-mirror-state-"));
    const store = new MirrorStateStore(new PortableJsonStore(root));
    const state = makeState();
    await store.save("connection-1", state);
    const loaded = await store.load("connection-1");
    expect(loaded?.local.files.get("docs/readme.md")?.contentHash).toBe("local-hash");
    expect(loaded?.remote.files.get("docs/readme.md")?.gitObjectSha).toBe("git-blob-sha");
    expect(loaded?.baseline.get("docs/readme.md")?.remote?.gitObjectSha).toBe("git-blob-sha");
  });

  it("returns null for a connection without a saved snapshot", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-mirror-state-"));
    const store = new MirrorStateStore(new PortableJsonStore(root));
    await expect(store.load("connection-1")).resolves.toBeNull();
  });

  it("deletes only the selected connection snapshot", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-mirror-state-"));
    const store = new MirrorStateStore(new PortableJsonStore(root));
    await store.save("connection-1", makeState());
    await store.save("connection-2", makeState());
    await store.delete("connection-1");
    await expect(store.load("connection-1")).resolves.toBeNull();
    await expect(store.load("connection-2")).resolves.not.toBeNull();
  });

  it("rejects path traversal in connection IDs and file paths", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-mirror-state-"));
    const store = new MirrorStateStore(new PortableJsonStore(root));
    await expect(store.save("../escape", makeState())).rejects.toThrow("идентификатор");
    const state = makeState();
    const unsafe = { path: "../outside.txt", size: 1, extension: ".txt" };
    const invalid = { ...state, local: { ...state.local, files: new Map([["../outside.txt", unsafe]]) } };
    await expect(store.save("connection-1", invalid as MirrorState)).rejects.toThrow("небезопасный относительный путь");
  });
});
