import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PortableJsonStore, UnsupportedSchemaVersionError } from "./portable-store.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

describe("portable JSON store", () => {
  it("writes and reads versioned data", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-store-"));
    const store = new PortableJsonStore(root);
    await store.write("settings/app.json", { intervalSeconds: 30 }, 1);
    await expect(store.read("settings/app.json", 1)).resolves.toMatchObject({
      schemaVersion: 1, data: { intervalSeconds: 30 }
    });
  });

  it("refuses newer schemas instead of overwriting them", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-store-"));
    const store = new PortableJsonStore(root);
    await store.write("settings/app.json", { future: true }, 3);
    await expect(store.read("settings/app.json", 2)).rejects.toBeInstanceOf(UnsupportedSchemaVersionError);
  });

  it("rejects paths escaping the portable data directory", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-store-"));
    const store = new PortableJsonStore(root);
    expect(() => store.resolve("../outside.json")).toThrow("escapes");
  });
});
