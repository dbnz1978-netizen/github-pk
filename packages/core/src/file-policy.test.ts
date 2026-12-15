import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXCLUDED_EXTENSIONS,
  evaluateFilePolicy,
  getFileExtension,
  MAX_TRANSFER_BYTES,
  toMetadataOnlyRecord
} from "./file-policy.js";

describe("file policy", () => {
  it("allows files up to and including 50 MiB", () => {
    expect(evaluateFilePolicy({ path: "docs/readme.md", size: MAX_TRANSFER_BYTES }).transferContent).toBe(true);
    expect(evaluateFilePolicy({ path: "docs/readme.md", size: MAX_TRANSFER_BYTES + 1 })).toEqual({
      transferContent: false, reason: "too-large"
    });
  });

  it("excludes extensions case-insensitively", () => {
    expect(getFileExtension("folder/PHOTO.JpG")).toBe(".jpg");
    expect(evaluateFilePolicy({ path: "PHOTO.JpG", size: 10 }).reason).toBe("excluded-extension");
    expect(DEFAULT_EXCLUDED_EXTENSIONS.has(".svg")).toBe(true);
  });

  it("retains metadata for files whose contents cannot be transferred", () => {
    expect(toMetadataOnlyRecord({
      path: "archive/data.zip", size: 500, extension: ".ZIP", modifiedAt: 123, exists: true
    })).toEqual({
      path: "archive/data.zip", size: 500, extension: ".zip", modifiedAt: 123, exists: true
    });
  });
});
