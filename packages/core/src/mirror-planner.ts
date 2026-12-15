import { evaluateFilePolicy } from "./file-policy.js";
import type { FileBaseline, MirrorBaseline, SideSnapshot, SnapshotFile } from "./snapshot.js";
import { sameFileState } from "./snapshot.js";

export type MirrorAction =
  | { type: "upload"; path: string; replacesRemote: boolean }
  | { type: "download"; path: string; replacesLocal: boolean }
  | { type: "delete-local" | "delete-remote"; path: string }
  | { type: "metadata-only"; path: string; reason: "too-large" | "excluded-extension" }
  | { type: "conflict"; path: string; reason: "both-sides-changed" | "remote-changed-after-local-delete" };

export interface MirrorPlan {
  actions: MirrorAction[];
  counts: { upload: number; download: number; deleteLocal: number; deleteRemote: number; metadataOnly: number; conflicts: number };
}

function fingerprintChanged(now: SnapshotFile | undefined, baseline: SnapshotFile | undefined): boolean {
  return !sameFileState(now, baseline);
}

function transferAllowed(file: SnapshotFile): boolean {
  return evaluateFilePolicy(file).transferContent;
}

function metadataAction(file: SnapshotFile): MirrorAction {
  const policy = evaluateFilePolicy(file);
  return {
    type: "metadata-only",
    path: file.path,
    reason: policy.reason === "allowed" ? "excluded-extension" : policy.reason
  };
}

function finalize(actions: MirrorAction[]): MirrorPlan {
  const counts = { upload: 0, download: 0, deleteLocal: 0, deleteRemote: 0, metadataOnly: 0, conflicts: 0 };
  for (const action of actions) {
    switch (action.type) {
      case "upload": counts.upload++; break;
      case "download": counts.download++; break;
      case "delete-local": counts.deleteLocal++; break;
      case "delete-remote": counts.deleteRemote++; break;
      case "metadata-only": counts.metadataOnly++; break;
      case "conflict": counts.conflicts++; break;
    }
  }
  return { actions, counts };
}

/** Builds a local-authoritative plan for first connection or a user-selected replacement folder. */
export function buildInitialLocalPriorityPlan(
  local: SideSnapshot,
  remote: SideSnapshot
): MirrorPlan {
  assertComplete(local, remote);
  const actions: MirrorAction[] = [];

  for (const [filePath, remoteFile] of remote.files) {
    const localFile = local.files.get(filePath);
    if (remoteFile.unsupported || localFile?.unsupported) continue;
    if (!localFile) actions.push({ type: "delete-remote", path: filePath });
    else if (!transferAllowed(remoteFile)) actions.push(metadataAction(localFile));
  }

  for (const [filePath, localFile] of local.files) {
    if (localFile.unsupported || remote.files.get(filePath)?.unsupported) continue;
    if (!transferAllowed(localFile)) {
      if (!remote.files.has(filePath)) actions.push(metadataAction(localFile));
      continue;
    }
    actions.push({ type: "upload", path: filePath, replacesRemote: remote.files.has(filePath) });
  }
  return finalize(deduplicate(actions));
}

/** Incomplete snapshots are never allowed to generate a destructive mirror plan. */
export function buildIncrementalMirrorPlan(
  local: SideSnapshot,
  remote: SideSnapshot,
  baseline: MirrorBaseline
): MirrorPlan {
  assertComplete(local, remote);
  const actions: MirrorAction[] = [];
  const paths = new Set([...local.files.keys(), ...remote.files.keys(), ...baseline.keys()]);

  for (const filePath of paths) {
    const localNow = local.files.get(filePath);
    const remoteNow = remote.files.get(filePath);
    const base: FileBaseline = baseline.get(filePath) ?? {};
    if (localNow?.unsupported || remoteNow?.unsupported || base.local?.unsupported || base.remote?.unsupported) continue;
    const localChanged = fingerprintChanged(localNow, base.local);
    const remoteChanged = fingerprintChanged(remoteNow, base.remote);

    if (localNow && remoteNow) {
      if (!localChanged && !remoteChanged) continue;
      if (localNow.gitObjectSha && remoteNow.gitObjectSha
        && localNow.gitObjectSha === remoteNow.gitObjectSha) continue;
      if (!transferAllowed(localNow) || !transferAllowed(remoteNow)) {
        actions.push(metadataAction(localNow));
        continue;
      }
      if (localChanged && remoteChanged) {
        actions.push({ type: "conflict", path: filePath, reason: "both-sides-changed" });
      } else if (localChanged) {
        actions.push(transferAllowed(localNow)
          ? { type: "upload", path: filePath, replacesRemote: true }
          : metadataAction(localNow));
      } else {
        actions.push(transferAllowed(remoteNow)
          ? { type: "download", path: filePath, replacesLocal: true }
          : metadataAction(remoteNow));
      }
      continue;
    }

    if (localNow && !remoteNow) {
      if (!base.remote) {
        if (!base.local && transferAllowed(localNow)) {
          actions.push({ type: "upload", path: filePath, replacesRemote: false });
        } else if (!base.local) {
          actions.push(metadataAction(localNow));
        }
      } else if (localChanged) {
        actions.push(transferAllowed(localNow)
          ? { type: "upload", path: filePath, replacesRemote: false }
          : metadataAction(localNow));
      } else {
        actions.push({ type: "delete-local", path: filePath });
      }
      continue;
    }

    if (!localNow && remoteNow) {
      if (!base.local) {
        if (!base.remote && transferAllowed(remoteNow)) {
          actions.push({ type: "download", path: filePath, replacesLocal: false });
        } else if (!base.remote) {
          actions.push(metadataAction(remoteNow));
        }
      } else if (remoteChanged) {
        actions.push({ type: "conflict", path: filePath, reason: "remote-changed-after-local-delete" });
      } else {
        actions.push({ type: "delete-remote", path: filePath });
      }
    }
  }

  return finalize(deduplicate(actions));
}

function assertComplete(local: SideSnapshot, remote: SideSnapshot): void {
  if (local.side !== "local" || remote.side !== "remote") {
    throw new Error("Mirror planner requires a local snapshot and a remote snapshot in that order.");
  }
  if (!local.complete || !remote.complete) {
    throw new Error("Incomplete snapshots cannot be used to plan mirror changes or deletions.");
  }
}

function deduplicate(actions: MirrorAction[]): MirrorAction[] {
  const seen = new Set<string>();
  return actions.filter(action => {
    const key = `${action.type}:${action.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
