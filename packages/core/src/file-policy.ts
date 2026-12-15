export const MAX_TRANSFER_BYTES = 50 * 1024 * 1024;

export const DEFAULT_EXCLUDED_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".svg",
  ".mp4", ".avi", ".mkv", ".mov", ".wmv", ".webm",
  ".mp3", ".wav", ".flac", ".aac", ".ogg",
  ".zip", ".rar", ".7z", ".iso"
]);

export interface FileMetadata {
  path: string;
  size: number;
  extension: string;
  modifiedAt?: number;
  exists: true;
}

export interface FilePolicyResult {
  transferContent: boolean;
  reason: "allowed" | "too-large" | "excluded-extension";
}

export function getFileExtension(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

export function evaluateFilePolicy(
  file: Pick<FileMetadata, "path" | "size">,
  excludedExtensions: ReadonlySet<string> = DEFAULT_EXCLUDED_EXTENSIONS
): FilePolicyResult {
  if (file.size > MAX_TRANSFER_BYTES) {
    return { transferContent: false, reason: "too-large" };
  }
  if (excludedExtensions.has(getFileExtension(file.path))) {
    return { transferContent: false, reason: "excluded-extension" };
  }
  return { transferContent: true, reason: "allowed" };
}

/** Excluded/large files remain represented in snapshots; only content transfer is denied. */
export function toMetadataOnlyRecord(file: FileMetadata): FileMetadata {
  return {
    path: file.path,
    size: file.size,
    extension: getFileExtension(file.path),
    ...(file.modifiedAt === undefined ? {} : { modifiedAt: file.modifiedAt }),
    exists: true
  };
}
