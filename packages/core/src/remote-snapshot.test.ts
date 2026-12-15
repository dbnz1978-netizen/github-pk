import { describe, expect, it } from "vitest";
import { createRemoteSnapshot } from "./remote-snapshot.js";

describe("remote snapshot metadata", () => {
  it("keeps path, size, extension and Git object SHA without blob content", () => {
    const result = createRemoteSnapshot([
      { path: "docs/readme.md", size: 120, sha: "blob-sha" },
      { path: "images/photo.jpg", size: 5000, sha: "image-sha" }
    ], 1234);
    expect(result.snapshot.side).toBe("remote");
    expect(result.snapshot.complete).toBe(true);
    expect(result.snapshot.capturedAt).toBe(1234);
    expect(result.snapshot.files.get("docs/readme.md")).toEqual({
      path: "docs/readme.md", size: 120, extension: ".md", gitObjectSha: "blob-sha"
    });
    expect(result.snapshot.files.get("images/photo.jpg")?.contentHash).toBeUndefined();
  });

  it("marks missing size or SHA as incomplete rather than treating it as an absent file", () => {
    const result = createRemoteSnapshot([
      { path: "unknown.bin", sha: "sha" },
      { path: "missing-sha.txt", size: 10, sha: "" }
    ]);
    expect(result.snapshot.complete).toBe(false);
    expect(result.snapshot.files.size).toBe(0);
    expect(result.issues).toHaveLength(2);
  });

  it("tracks symbolic links as unsupported metadata without making the whole snapshot incomplete", () => {
    const result = createRemoteSnapshot([
      { path: "shortcut", sha: "link-sha", mode: "120000" },
      { path: "submodule", sha: "commit-sha", type: "commit" }
    ]);
    expect(result.snapshot.complete).toBe(true);
    expect(result.snapshot.files.get("shortcut")?.unsupported).toBe(true);
    expect(result.snapshot.files.get("submodule")?.unsupported).toBe(true);
    expect(result.issues).toHaveLength(2);
  });

  it("rejects duplicate paths as an incomplete snapshot", () => {
    const result = createRemoteSnapshot([
      { path: "same.txt", size: 1, sha: "a" },
      { path: "same.txt", size: 1, sha: "b" }
    ]);
    expect(result.snapshot.complete).toBe(false);
    expect(result.snapshot.files.get("same.txt")?.gitObjectSha).toBe("a");
  });
});
