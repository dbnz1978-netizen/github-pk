import { describe, expect, it } from "vitest";
import { validateWindowsRelativePath } from "./windows-path-policy.js";

describe("Windows relative path policy", () => {
  it("accepts ordinary nested relative paths", () => {
    expect(validateWindowsRelativePath("folder/subfolder/file.txt").valid).toBe(true);
  });
  it.each(["../secret.txt", "/root/file.txt", "C:/Windows/file.txt", "folder\\file.txt"])(
    "rejects unsafe or absolute path %s", value => {
      expect(validateWindowsRelativePath(value).valid).toBe(false);
    }
  );
  it.each(["bad:name.txt", "trailing.", "trailing ", "CON", "aux.txt", "LPT1.log", "file?.txt"])(
    "rejects Windows-incompatible name %s", value => {
      expect(validateWindowsRelativePath(value).valid).toBe(false);
    }
  );
});
