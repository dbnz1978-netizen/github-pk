import { createHash } from "node:crypto";
import { open, lstat, opendir } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_EXCLUDED_EXTENSIONS,
  evaluateFilePolicy,
  getFileExtension
} from "@github-pk/core";
import type { SideSnapshot, SnapshotFile } from "@github-pk/core";

export interface LocalScanIssue {
  path: string;
  message: string;
}

export interface LocalScanResult {
  snapshot: SideSnapshot;
  issues: LocalScanIssue[];
}

export async function scanLocalFolder(
  rootPath: string,
  excludedExtensions: readonly string[] = [...DEFAULT_EXCLUDED_EXTENSIONS]
): Promise<LocalScanResult> {
  const root = path.resolve(rootPath);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error("Локальный путь должен указывать на обычную папку, а не на ссылку.");
  }

  const excluded = new Set(excludedExtensions.map(extension => extension.toLowerCase()));
  const files = new Map<string, SnapshotFile>();
  const issues: LocalScanIssue[] = [];
  const pendingDirectories = [root];
  const caseFoldedPaths = new Map<string, string>();
  let complete = true;

  while (pendingDirectories.length > 0) {
    const currentDirectory = pendingDirectories.pop()!;
    let directory;
    try {
      const beforeOpen = await lstat(currentDirectory);
      if (!beforeOpen.isDirectory() || beforeOpen.isSymbolicLink()) {
        throw new Error("Папка стала ссылкой или перестала быть доступной.");
      }
      directory = await opendir(currentDirectory);
      const afterOpen = await lstat(currentDirectory);
      if (
        !afterOpen.isDirectory() || afterOpen.isSymbolicLink()
        || identityChanged(beforeOpen, afterOpen)
      ) {
        await directory.close();
        throw new Error("Папка изменилась во время открытия; обход отменён.");
      }
    } catch (error) {
      complete = false;
      issues.push({ path: relativePath(root, currentDirectory), message: safeError(error) });
      continue;
    }

    try {
      for await (const entry of directory) {
        const absolutePath = path.join(currentDirectory, entry.name);
        const relative = relativePath(root, absolutePath);

        if (entry.isSymbolicLink()) {
          const linkInfo = await lstat(absolutePath).catch(error => {
            complete = false;
            issues.push({ path: relative, message: safeError(error) });
            return null;
          });
          if (linkInfo) {
            files.set(relative, {
              path: relative, size: linkInfo.size, extension: getFileExtension(relative),
              modifiedAt: linkInfo.mtimeMs, unsupported: true
            });
            issues.push({ path: relative, message: "Символические ссылки и точки повторной обработки не обходятся." });
          }
          continue;
        }
        if (entry.isDirectory()) {
          const childInfo = await lstat(absolutePath).catch(error => {
            complete = false;
            issues.push({ path: relative, message: safeError(error) });
            return null;
          });
          if (childInfo?.isSymbolicLink()) {
            files.set(relative, {
              path: relative, size: childInfo.size, extension: getFileExtension(relative),
              modifiedAt: childInfo.mtimeMs, unsupported: true
            });
            issues.push({ path: relative, message: "Junction point или символическая ссылка не обходится." });
            continue;
          }
          if (!childInfo || !childInfo.isDirectory()) {
            complete = false;
            issues.push({ path: relative, message: "Вложенная папка недоступна или изменила тип." });
            continue;
          }
          pendingDirectories.push(absolutePath);
          continue;
        }
        if (!entry.isFile()) {
          complete = false;
          issues.push({ path: relative, message: "Неподдерживаемый тип файловой системы." });
          continue;
        }

        const before = await lstat(absolutePath).catch(error => {
          complete = false;
          issues.push({ path: relative, message: safeError(error) });
          return null;
        });
        if (before?.isSymbolicLink()) {
          files.set(relative, {
            path: relative, size: before.size, extension: getFileExtension(relative),
            modifiedAt: before.mtimeMs, unsupported: true
          });
          issues.push({ path: relative, message: "Файл стал символической ссылкой во время сканирования; ссылка не обходится." });
          continue;
        }
        if (!before || !before.isFile()) {
          complete = false;
          issues.push({ path: relative, message: "Файл изменился во время сканирования; снимок неполный." });
          continue;
        }

        const folded = relative.toLocaleLowerCase("en-US");
        const collision = caseFoldedPaths.get(folded);
        if (collision && collision !== relative) {
          const previous = files.get(collision);
          if (previous) files.set(collision, { ...previous, unsupported: true });
          files.set(relative, {
            path: relative, size: before.size, extension: getFileExtension(relative),
            modifiedAt: before.mtimeMs, unsupported: true
          });
          issues.push({ path: relative, message: `Конфликт регистра имён с «${collision}». Оба файла пропущены.` });
          continue;
        }
        caseFoldedPaths.set(folded, relative);

        const record: SnapshotFile = {
          path: relative,
          size: before.size,
          extension: getFileExtension(relative),
          modifiedAt: before.mtimeMs
        };
        const policy = evaluateFilePolicy(record, excluded);
        if (policy.transferContent) {
          try {
            const hashes = await hashStableFile(absolutePath, before);
            record.contentHash = hashes.sha256;
            record.gitObjectSha = hashes.gitObjectSha;
          } catch (error) {
            complete = false;
            issues.push({ path: relative, message: safeError(error) });
          }
        }
        files.set(relative, record);
      }
    } catch (error) {
      complete = false;
      issues.push({ path: relativePath(root, currentDirectory), message: safeError(error) });
    }
  }

  return {
    snapshot: { side: "local", complete, capturedAt: Date.now(), files },
    issues
  };
}

async function hashStableFile(
  filePath: string,
  expected: Awaited<ReturnType<typeof lstat>>
): Promise<{ sha256: string; gitObjectSha: string }> {
  const handle = await open(filePath, "r");
  try {
    const opened = await handle.stat();
    const currentPath = await lstat(filePath);
    if (
      currentPath.isSymbolicLink() || !opened.isFile() || identityChanged(opened, currentPath)
      || opened.size !== expected.size || opened.mtimeMs !== expected.mtimeMs
    ) {
      throw new Error("Файл изменился или стал ссылкой во время открытия; хеширование отменено.");
    }

    const hash = createHash("sha256");
    const gitHash = createHash("sha1");
    gitHash.update(Buffer.from(`blob ${opened.size}\0`, "utf8"));
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 });
    for await (const chunk of stream) {
      hash.update(chunk);
      gitHash.update(chunk);
    }

    const after = await handle.stat();
    const pathAfter = await lstat(filePath);
    if (pathAfter.isSymbolicLink() || identityChanged(after, pathAfter)
      || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs
      || pathAfter.size !== opened.size || pathAfter.mtimeMs !== opened.mtimeMs) {
      throw new Error("Файл изменился во время вычисления контрольной суммы.");
    }
    return { sha256: hash.digest("hex"), gitObjectSha: gitHash.digest("hex") };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function identityChanged(a: { ino: number; dev: number }, b: { ino: number; dev: number }): boolean {
  return a.ino !== 0 && b.ino !== 0 && (a.ino !== b.ino || a.dev !== b.dev);
}

function relativePath(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  return relative ? relative.split(path.sep).join("/") : ".";
}

function safeError(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    return `Ошибка доступа к файлу (${String((error as { code: unknown }).code)}).`;
  }
  return "Не удалось безопасно прочитать файл или папку.";
}
