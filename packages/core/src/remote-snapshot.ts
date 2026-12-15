import { getFileExtension } from "./file-policy.js";
import type { SideSnapshot, SnapshotFile } from "./snapshot.js";

export interface RemoteBlobMetadata {
  path: string;
  sha: string;
  size?: number;
}

export interface RemoteSnapshotResult {
  snapshot: SideSnapshot;
  issues: Array<{ path: string; message: string }>;
}

/** Converts Git tree metadata to a remote snapshot without downloading blob contents. */
export function createRemoteSnapshot(
  entries: readonly RemoteBlobMetadata[],
  capturedAt = Date.now()
): RemoteSnapshotResult {
  const files = new Map<string, SnapshotFile>();
  const issues: Array<{ path: string; message: string }> = [];
  let complete = true;

  for (const entry of entries) {
    if (!entry.path || !entry.sha || !Number.isSafeInteger(entry.size) || entry.size! < 0) {
      complete = false;
      issues.push({ path: entry.path || ".", message: "GitHub не вернул полный набор метаданных файла." });
      continue;
    }
    if (files.has(entry.path)) {
      complete = false;
      issues.push({ path: entry.path, message: "GitHub вернул повторяющийся путь файла." });
      continue;
    }
    files.set(entry.path, {
      path: entry.path,
      size: entry.size!,
      extension: getFileExtension(entry.path),
      gitObjectSha: entry.sha
    });
  }

  return {
    snapshot: { side: "remote", complete, capturedAt, files },
    issues
  };
}
