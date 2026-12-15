import { describe, expect, it } from "vitest";
import { buildIncrementalMirrorPlan, buildInitialLocalPriorityPlan } from "./mirror-planner.js";
import type { SideSnapshot, SnapshotFile } from "./snapshot.js";

const file = (path: string, size = 20, contentHash = "hash"): SnapshotFile => ({
  path, size, extension: path.includes(".") ? path.slice(path.lastIndexOf(".")).toLowerCase() : "",
  modifiedAt: 100, contentHash
});
const snapshot = (side: "local" | "remote", files: SnapshotFile[], complete = true): SideSnapshot => ({
  side, complete, capturedAt: 1000, files: new Map(files.map(item => [item.path, item]))
});

describe("mirror planner", () => {
  it("builds a baseline with independent local and remote fingerprints", async () => {
    const { buildMirrorBaseline } = await import("./mirror-baseline.js");
    const localFile = file("local.txt", 10, "local-hash");
    const remoteFile = { ...file("remote.txt", 11, "remote-hash"), gitObjectSha: "git-sha" };
    const baseline = buildMirrorBaseline(snapshot("local", [localFile]), snapshot("remote", [remoteFile]));
    expect(baseline.get("local.txt")?.local?.contentHash).toBe("local-hash");
    expect(baseline.get("remote.txt")?.remote?.gitObjectSha).toBe("git-sha");
  });

  it("refuses incomplete snapshots before any deletion can be planned", () => {
    expect(() => buildIncrementalMirrorPlan(
      snapshot("local", [], false), snapshot("remote", [file("gone.txt")]),
      new Map([["gone.txt", { local: file("gone.txt"), remote: file("gone.txt") }]])
    )).toThrow("Incomplete snapshots");
  });

  it("uses local folder as the unconditional source on first connection", () => {
    const plan = buildInitialLocalPriorityPlan(
      snapshot("local", [file("keep.txt"), file("new.txt")]),
      snapshot("remote", [file("keep.txt"), file("remove.txt")])
    );
    expect(plan.counts).toMatchObject({ upload: 2, deleteRemote: 1 });
    expect(plan.actions).toContainEqual({ type: "delete-remote", path: "remove.txt" });
  });

  it("propagates a confirmed local deletion to GitHub", () => {
    const baseline = new Map([["gone.txt", { local: file("gone.txt"), remote: file("gone.txt") }]]);
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", []), snapshot("remote", [file("gone.txt")]), baseline
    );
    expect(plan.actions).toContainEqual({ type: "delete-remote", path: "gone.txt" });
  });

  it("restores a remote-deleted file when the local copy changed", () => {
    const old = file("document.txt", 20, "old");
    const changed = file("document.txt", 21, "new");
    const baseline = new Map([["document.txt", { local: old, remote: old }]]);
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", [changed]), snapshot("remote", []), baseline
    );
    expect(plan.actions).toContainEqual({ type: "upload", path: "document.txt", replacesRemote: false });
  });

  it("does not create copies of excluded files on the other side", () => {
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", [file("photo.jpg")]), snapshot("remote", []), new Map()
    );
    expect(plan.counts.upload).toBe(0);
    expect(plan.counts.metadataOnly).toBe(1);
  });

  it("does not transfer or delete unsupported symbolic-link paths", () => {
    const localLink = { ...file("shortcut"), unsupported: true };
    const remoteLink = { ...file("shortcut"), unsupported: true, gitObjectSha: "link-sha" };
    const initial = buildInitialLocalPriorityPlan(
      snapshot("local", [file("shortcut")]), snapshot("remote", [remoteLink])
    );
    expect(initial.actions).toEqual([]);
    const baseline = new Map([["shortcut", { local: localLink, remote: remoteLink }]]);
    const incremental = buildIncrementalMirrorPlan(
      snapshot("local", []), snapshot("remote", [remoteLink]), baseline
    );
    expect(incremental.actions).toEqual([]);
  });

  it("detects concurrent edits rather than silently overwriting either side", () => {
    const old = file("same.txt", 10, "old");
    const baseline = new Map([["same.txt", { local: old, remote: old }]]);
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", [file("same.txt", 11, "local")]),
      snapshot("remote", [file("same.txt", 12, "remote")]), baseline
    );
    expect(plan.counts.conflicts).toBe(1);
  });
});
