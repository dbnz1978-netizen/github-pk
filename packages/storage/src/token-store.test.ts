import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PortableTokenStore } from "./token-store.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

describe("portable token store", () => {
  it("stores and retrieves a token in the separate portable token directory", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-tokens-"));
    const store = new PortableTokenStore(root);
    const id = store.createId();
    await store.save(id, "  ghp-example-secret  ");
    await expect(store.read(id)).resolves.toBe("ghp-example-secret");
    await expect(readFile(path.join(root, `${id}.token`), "utf8")).resolves.toBe("ghp-example-secret");
  });

  it("rejects token identifiers that could escape the token directory", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-tokens-"));
    const store = new PortableTokenStore(root);
    await expect(store.read("../settings")).rejects.toThrow("Invalid token identifier");
  });
});
