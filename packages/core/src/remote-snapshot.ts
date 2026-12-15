import { getFileExtension } from "./file-policy.js";
import { validateWindowsRelativePath } from "./windows-path-policy.js";
import type { SideSnapshot, SnapshotFile } from "./snapshot.js";

export interface RemoteBlobMetadata {
  path: string;
  sha: string;
  size?: number;
  mode?: string;
  type?: "blob" | "commit";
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
  const caseFoldedPaths = new Map<string, string>();
  let complete = true;

  for (const entry of entries) {
    if (!entry.path || !entry.sha) {
      complete = false;
      issues.push({ path: entry.path || ".", message: "GitHub не вернул полный набор метаданных файла." });
      continue;
    }
    if (files.has(entry.path)) {
      complete = false;
      issues.push({ path: entry.path, message: "GitHub вернул повторяющийся путь файла." });
      continue;
    }
    const pathValidation = validateWindowsRelativePath(entry.path);
    if (!pathValidation.valid) {
      issues.push({ path: entry.path, message: pathValidation.reason ?? "Путь не поддерживается Windows." });
      continue;
    }
    const folded = entry.path.toLocaleLowerCase("en-US");
    const collision = caseFoldedPaths.get(folded);
    const unsupported = entry.mode === "120000" || entry.type === "commit" || Boolean(collision);
    if (!unsupported && (!Number.isSafeInteger(entry.size) || entry.size! < 0)) {
      complete = false;
      issues.push({ path: entry.path, message: "GitHub не вернул размер файла в метаданных." });
      continue;
    }
    files.set(entry.path, {
      path: entry.path,
      size: entry.size ?? 0,
      extension: getFileExtension(entry.path),
      gitObjectSha: entry.sha,
      ...(unsupported ? { unsupported: true } : {})
    });
    if (collision) {
      const previous = files.get(collision);
      if (previous) files.set(collision, { ...previous, unsupported: true });
      issues.push({ path: entry.path, message: `Конфликт регистра имён с «${collision}». Оба файла пропущены.` });
    } else {
      caseFoldedPaths.set(folded, entry.path);
    }
    if (entry.mode === "120000" || entry.type === "commit") {
      issues.push({ path: entry.path, message: "Символические ссылки и Git submodule не скачиваются и не обходятся." });
    }
  }

  return {
    snapshot: { side: "remote", complete, capturedAt, files },
    issues
  };
}
