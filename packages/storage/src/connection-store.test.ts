import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectionRecord } from "@github-pk/shared";
import { ConnectionStore } from "./connection-store.js";
import { PortableJsonStore } from "./portable-store.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

describe("connection store", () => {
  it("loads an empty list on first run and persists connections", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-connections-"));
    const store = new ConnectionStore(new PortableJsonStore(root));
    await expect(store.load()).resolves.toEqual([]);
    const connection: ConnectionRecord = {
      id: "id-1", name: "Docs", description: "", owner: "owner", repository: "repo",
      branch: "main", localPath: "D:/Docs", tokenId: "token-1", enabled: false,
      hidden: false, notificationsEnabled: true, collapsed: true, order: 0,
      runtimeStatus: "disabled"
    };
    await store.save([connection]);
    await expect(store.load()).resolves.toEqual([connection]);
  });
});
