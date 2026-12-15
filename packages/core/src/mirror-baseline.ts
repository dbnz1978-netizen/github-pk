import type { MirrorBaseline, SideSnapshot, SnapshotFile } from "./snapshot.js";

/** Captures the last successfully mirrored per-side file states after all planned operations complete. */
export function buildMirrorBaseline(local: SideSnapshot, remote: SideSnapshot): MirrorBaseline {
  if (local.side !== "local" || remote.side !== "remote") {
    throw new Error("Baseline builder requires local and remote snapshots in that order.");
  }
  if (!local.complete || !remote.complete) {
    throw new Error("Incomplete snapshots cannot become a mirror baseline.");
  }
  const paths = new Set([...local.files.keys(), ...remote.files.keys()]);
  const baseline = new Map<string, { local?: SnapshotFile; remote?: SnapshotFile }>();
  for (const filePath of paths) {
    const localFile = local.files.get(filePath);
    const remoteFile = remote.files.get(filePath);
    baseline.set(filePath, {
      ...(localFile ? { local: localFile } : {}),
      ...(remoteFile ? { remote: remoteFile } : {})
    });
  }
  return baseline;
}
