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

  it("honors configured excluded extensions on both initial and incremental plans", () => {
    const excluded = new Set([".log"]);
    const initial = buildInitialLocalPriorityPlan(
      snapshot("local", [file("notes.log")]), snapshot("remote", []), excluded
    );
    expect(initial.counts.upload).toBe(0);
    expect(initial.counts.metadataOnly).toBe(1);
    const incremental = buildIncrementalMirrorPlan(
      snapshot("local", [file("notes.log")]), snapshot("remote", []), new Map(), excluded
    );
    expect(incremental.counts.upload).toBe(0);
    expect(incremental.counts.metadataOnly).toBe(1);
  });

  it("starts transferring metadata-only files after their extension is removed from exclusions", () => {
    const allowed = new Set([".log"]);
    const localOnly = file("photo.jpg");
    const remoteOnly = file("remote.jpg");
    const baseline = new Map([
      ["photo.jpg", { local: localOnly }],
      ["remote.jpg", { remote: remoteOnly }]
    ]);
    const incremental = buildIncrementalMirrorPlan(
      snapshot("local", [localOnly]), snapshot("remote", [remoteOnly]), baseline, allowed
    );
    expect(incremental.actions).toContainEqual({ type: "upload", path: "photo.jpg", replacesRemote: false });
    expect(incremental.actions).toContainEqual({ type: "download", path: "remote.jpg", replacesLocal: false });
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

  it("does not conflict when both sides have converged to identical Git blob content", () => {
    const old = file("same.txt", 10, "old");
    const baseline = new Map([["same.txt", { local: old, remote: { ...old, gitObjectSha: "old-git" } }]]);
    const localNow = { ...file("same.txt", 11, "new"), gitObjectSha: "same-new-git" };
    const remoteNow = { ...file("same.txt", 11, "remote-sha256"), gitObjectSha: "same-new-git" };
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", [localNow]), snapshot("remote", [remoteNow]), baseline
    );
    expect(plan.actions).toEqual([]);
  });

  it("tracks excluded and oversized files as metadata instead of creating content conflicts", () => {
    const old = { ...file("photo.jpg", 10, "old"), gitObjectSha: "old-git" };
    const localNow = { ...file("photo.jpg", 11, "local"), gitObjectSha: "local-git" };
    const remoteNow = { ...file("photo.jpg", 12, "remote"), gitObjectSha: "remote-git" };
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", [localNow]), snapshot("remote", [remoteNow]),
      new Map([["photo.jpg", { local: old, remote: old }]])
    );
    expect(plan.counts.conflicts).toBe(0);
    expect(plan.counts.metadataOnly).toBe(1);
  });

  it("reports the oversized side as the reason for metadata-only tracking", () => {
    const localNow = file("data.bin", 10, "local");
    const remoteBefore = file("data.bin", 10, "before");
    const remoteNow = file("data.bin", 50 * 1024 * 1024 + 1, "remote");
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", [localNow]), snapshot("remote", [remoteNow]),
      new Map([["data.bin", { local: localNow, remote: remoteBefore }]])
    );
    expect(plan.actions).toContainEqual({
      type: "metadata-only", path: "data.bin", reason: "too-large"
    });
  });

  it("gives the local file priority when both sides changed since the baseline", () => {
    const old = file("same.txt", 10, "old");
    const baseline = new Map([["same.txt", { local: old, remote: old }]]);
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", [file("same.txt", 11, "local")]),
      snapshot("remote", [file("same.txt", 12, "remote")]), baseline
    );
    expect(plan.counts.conflicts).toBe(0);
    expect(plan.actions).toContainEqual({ type: "upload", path: "same.txt", replacesRemote: true });
  });

  it("keeps local deletion authoritative when the remote copy changed concurrently", () => {
    const old = file("deleted.txt", 10, "old");
    const remoteChanged = file("deleted.txt", 11, "remote-new");
    const baseline = new Map([["deleted.txt", { local: old, remote: old }]]);
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", []), snapshot("remote", [remoteChanged]), baseline
    );
    expect(plan.actions).toContainEqual({ type: "delete-remote", path: "deleted.txt" });
  });

  it("downloads a changed remote-only file that has never had a local counterpart", () => {
    const oldRemote = file("remote-only.txt", 10, "old");
    const changedRemote = file("remote-only.txt", 12, "new");
    const baseline = new Map([["remote-only.txt", { remote: oldRemote }]]);
    const plan = buildIncrementalMirrorPlan(
      snapshot("local", []), snapshot("remote", [changedRemote]), baseline
    );
    expect(plan.actions).toContainEqual({ type: "download", path: "remote-only.txt", replacesLocal: false });
  });
});
