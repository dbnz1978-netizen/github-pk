import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_APP_SETTINGS } from "@github-pk/shared";
import { PortableJsonStore } from "./portable-store.js";
import { SettingsStore, validateSettings } from "./settings-store.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

describe("settings store", () => {
  it("returns agreed defaults when no settings file exists", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-settings-"));
    const store = new SettingsStore(new PortableJsonStore(root));
    await expect(store.load()).resolves.toEqual(DEFAULT_APP_SETTINGS);
    expect(DEFAULT_APP_SETTINGS.speechNotificationsEnabled).toBe(false);
    expect(DEFAULT_APP_SETTINGS.windowsNotificationsEnabled).toBe(true);
  });

  it("persists validated settings", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-settings-"));
    const store = new SettingsStore(new PortableJsonStore(root));
    const settings = { ...DEFAULT_APP_SETTINGS, githubPollIntervalSeconds: 15 as const, doNotDisturb: true };
    await store.save(settings);
    await expect(store.load()).resolves.toEqual(settings);
  });

  it("rejects unsupported intervals and malformed extension names", () => {
    expect(() => validateSettings({
      ...DEFAULT_APP_SETTINGS, githubPollIntervalSeconds: 7 as never
    })).toThrow("5, 10, 15 или 30");
    expect(() => validateSettings({
      ...DEFAULT_APP_SETTINGS, excludedExtensions: ["../secret"]
    })).toThrow("Список исключений");
  });

  it("normalizes and deduplicates excluded extensions", () => {
    const result = validateSettings({
      ...DEFAULT_APP_SETTINGS, excludedExtensions: [".JPG", ".jpg", ".PNG"]
    });
    expect(result.excludedExtensions).toEqual([".jpg", ".png"]);
  });
});
