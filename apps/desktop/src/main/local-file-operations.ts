import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { validateWindowsRelativePath } from "@github-pk/core";

export interface LocalFileGuard {
  size: number;
  sha256?: string;
  modifiedAt?: number;
}

export function resolveSafeLocalPath(rootPath: string, relativePath: string): string {
  const validation = validateWindowsRelativePath(relativePath);
  if (!validation.valid) throw new Error(validation.reason ?? "Путь файла не поддерживается Windows.");
  const root = path.resolve(rootPath);
  const target = path.resolve(root, ...relativePath.split("/"));
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Путь файла выходит за пределы локальной папки подключения.");
  }
  return path.toNamespacedPath(target);
}

/** Streams a stable local file. Any change during the read aborts the consumer before it can commit the upload. */
export async function* readStableLocalFile(
  rootPath: string,
  relativePath: string,
  expected: LocalFileGuard
): AsyncGenerator<Buffer> {
  const target = resolveSafeLocalPath(rootPath, relativePath);
  await assertSafeParents(rootPath, relativePath, false);
  const before = await lstat(target);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error("Передаваемый путь не является обычным файлом.");
  if (!expected.sha256) throw new Error("Для передачи файла требуется сохранённая SHA-256.");
  if (before.size !== expected.size || (expected.modifiedAt !== undefined && before.mtimeMs !== expected.modifiedAt)) {
    throw new Error("Локальный файл изменился после построения снимка.");
  }

  const handle = await open(target, "r");
  try {
    const opened = await handle.stat();
    const currentPath = await lstat(target);
    await assertSafeParents(rootPath, relativePath, false);
    if (currentPath.isSymbolicLink() || !opened.isFile() || identityChanged(before, opened)
      || identityChanged(opened, currentPath) || opened.size !== expected.size) {
      throw new Error("Файл или родительская папка изменились перед передачей.");
    }
    const hash = createHash("sha256");
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 });
    for await (const chunk of stream) {
      const buffer = Buffer.from(chunk);
      hash.update(buffer);
      yield buffer;
    }
    const after = await handle.stat();
    const pathAfter = await lstat(target);
    await assertSafeParents(rootPath, relativePath, false);
    const digest = hash.digest("hex");
    if (identityChanged(opened, after) || identityChanged(after, pathAfter)
      || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs
      || pathAfter.isSymbolicLink() || digest !== expected.sha256) {
      throw new Error("Локальный файл изменился во время передачи; публикация отменена.");
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Writes a remote stream to a same-directory temporary file and atomically renames it after size/SHA-1 verification. */
export async function writeLocalFileAtomically(
  rootPath: string,
  relativePath: string,
  source: AsyncIterable<Uint8Array>,
  expectedSize: number,
  expectedGitBlobSha: string,
  expectedExisting: LocalFileGuard | null
): Promise<void> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) throw new Error("Размер удалённого файла имеет неверный формат.");
  const target = resolveSafeLocalPath(rootPath, relativePath);
  await assertSafeParents(rootPath, relativePath, true);
  const existingBefore = await lstat(target).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (existingBefore?.isSymbolicLink() || (existingBefore && !existingBefore.isFile())) {
    throw new Error("Нельзя перезаписать ссылку или специальный объект локальной файловой системы.");
  }
  if (expectedExisting === null && existingBefore) {
    throw new Error("Файл появился локально после построения плана; перезапись отменена.");
  }
  if (expectedExisting && !existingBefore) {
    throw new Error("Локальный файл исчез после построения плана; перезапись отменена.");
  }
  if (expectedExisting?.sha256) {
    for await (const _chunk of readStableLocalFile(rootPath, relativePath, expectedExisting)) { /* verify unchanged */ }
  } else if (expectedExisting?.modifiedAt !== undefined && existingBefore?.mtimeMs !== expectedExisting.modifiedAt) {
    throw new Error("Локальный файл изменился после построения плана.");
  }

  const temporary = `${target}.tmp-${randomUUID()}`;
  const handle = await open(temporary, "wx");
  let written = 0;
  const gitHash = createHash("sha1");
  gitHash.update(Buffer.from(`blob ${expectedSize}\0`, "utf8"));
  try {
    for await (const value of source) {
      const chunk = Buffer.from(value);
      written += chunk.length;
      if (written > expectedSize) throw new Error("Полученный файл больше заявленного размера GitHub.");
      gitHash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const result = await handle.write(chunk, offset, chunk.length - offset, null);
        if (result.bytesWritten <= 0) throw new Error("Не удалось записать полученный файл на диск.");
        offset += result.bytesWritten;
      }
    }
    if (written !== expectedSize) throw new Error("Полученный файл имеет неполный размер.");
    if (gitHash.digest("hex") !== expectedGitBlobSha) throw new Error("Контрольная сумма GitHub Blob не совпадает.");
    await handle.sync();
    await handle.close();

    await assertSafeParents(rootPath, relativePath, false);
    const current = await lstat(target).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (expectedExisting === null && current) throw new Error("Локальный файл появился во время загрузки.");
    if (expectedExisting && (!current || current.isSymbolicLink() || !existingBefore
      || identityChanged(existingBefore, current) || current.size !== existingBefore.size
      || current.mtimeMs !== existingBefore.mtimeMs)) {
      throw new Error("Локальный файл изменился во время загрузки; перезапись отменена.");
    }
    if (current?.isSymbolicLink() || (current && !current.isFile())) {
      throw new Error("Целевой путь стал ссылкой или специальным объектом.");
    }
    if (expectedExisting?.sha256) {
      for await (const _chunk of readStableLocalFile(rootPath, relativePath, expectedExisting)) { /* verify immediately before replacement */ }
    }
    await rename(temporary, target);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function deleteLocalFileSafely(
  rootPath: string,
  relativePath: string,
  expected: LocalFileGuard
): Promise<void> {
  const target = resolveSafeLocalPath(rootPath, relativePath);
  await assertSafeParents(rootPath, relativePath, false);
  const before = await lstat(target);
  if (before.isSymbolicLink() || !before.isFile()) throw new Error("Удаление ссылок и специальных объектов запрещено.");
  if (expected.sha256) {
    for await (const _chunk of readStableLocalFile(rootPath, relativePath, expected)) { /* verify unchanged */ }
  } else if (before.size !== expected.size
    || (expected.modifiedAt !== undefined && before.mtimeMs !== expected.modifiedAt)) {
    throw new Error("Локальный файл изменился после построения плана.");
  }
  const current = await lstat(target);
  if (current.isSymbolicLink() || identityChanged(before, current)
    || before.size !== current.size || before.mtimeMs !== current.mtimeMs) {
    throw new Error("Локальный файл изменился перед удалением.");
  }
  await unlink(target);
}

async function assertSafeParents(rootPath: string, relativePath: string, create: boolean): Promise<void> {
  const root = path.toNamespacedPath(path.resolve(rootPath));
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error("Корневая папка подключения недоступна или является ссылкой.");
  const segments = relativePath.split("/");
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    let info = await lstat(current).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (!info && create) {
      await mkdir(current);
      info = await lstat(current);
    }
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("Родительская папка отсутствует, недоступна или является точкой перехода.");
    }
  }
}

function identityChanged(
  a: { ino: number; dev: number; size: number; mtimeMs: number },
  b: { ino: number; dev: number; size: number; mtimeMs: number }
): boolean {
  const inodeChanged = a.ino !== 0 && b.ino !== 0 && (a.ino !== b.ino || a.dev !== b.dev);
  return inodeChanged || a.size !== b.size || a.mtimeMs !== b.mtimeMs;
}
