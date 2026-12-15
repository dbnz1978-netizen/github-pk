export type SnapshotSide = "local" | "remote";

export interface SnapshotFile {
  path: string;
  size: number;
  extension: string;
  modifiedAt?: number;
  contentHash?: string;
  gitObjectSha?: string;
  unsupported?: boolean;
}

export interface SideSnapshot {
  side: SnapshotSide;
  complete: boolean;
  capturedAt: number;
  files: ReadonlyMap<string, SnapshotFile>;
}

export interface FileBaseline {
  local?: SnapshotFile;
  remote?: SnapshotFile;
}

export type MirrorBaseline = ReadonlyMap<string, FileBaseline>;

export function sameFileState(a: SnapshotFile | undefined, b: SnapshotFile | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.path === b.path
    && a.size === b.size
    && a.extension.toLowerCase() === b.extension.toLowerCase()
    && a.modifiedAt === b.modifiedAt
    && a.contentHash === b.contentHash
    && a.gitObjectSha === b.gitObjectSha
    && a.unsupported === b.unsupported;
}
