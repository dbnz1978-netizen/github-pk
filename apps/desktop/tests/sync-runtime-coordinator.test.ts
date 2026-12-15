import { describe, expect, it } from "vitest";
import { isUnavailableFolderError } from "../src/main/sync-runtime-coordinator.js";

describe("removable folder recovery classification", () => {
  it.each(["ENOENT", "ENOTDIR", "ENODEV", "EIO", "EBUSY"])(
    "recognizes %s as an unavailable local folder or drive",
    code => {
      expect(isUnavailableFolderError(Object.assign(new Error("drive unavailable"), { code }))).toBe(true);
    }
  );

  it.each(["EACCES", "EPERM", "ECONNRESET", "ETIMEDOUT"])(
    "does not misclassify %s as a missing removable drive",
    code => {
      expect(isUnavailableFolderError(Object.assign(new Error("operation failed"), { code }))).toBe(false);
    }
  );

  it("rejects non-system errors", () => {
    expect(isUnavailableFolderError(new Error("unknown failure"))).toBe(false);
    expect(isUnavailableFolderError(null)).toBe(false);
  });
});
