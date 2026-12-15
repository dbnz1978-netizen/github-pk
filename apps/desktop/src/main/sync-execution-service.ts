import {
  buildOperationBatches,
  buildMirrorBaseline,
  evaluateFilePolicy,
  markOperationCompleted,
  markOperationFailed,
  markOperationStarted,
  type SideSnapshot,
  type SyncQueueItem
} from "@github-pk/core";
import {
  ConnectionStore,
  MirrorStateStore,
  PortableTokenStore,
  SettingsStore,
  SyncQueueStore
} from "@github-pk/storage";
import { GitHubClient, type GitHubTreeChange, type GitHubTreeSnapshot } from "@github-pk/providers";
import { deleteLocalFileSafely, readStableLocalFile, writeLocalFileAtomically } from "./local-file-operations.js";
import { scanLocalFolder } from "./local-scanner.js";

export interface SyncExecutionResult {
  connectionId: string;
  completed: number;
  remaining: number;
  commitCount: number;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
}

export class SyncExecutionService {
  constructor(
    private readonly connections: ConnectionStore,
    private readonly tokens: PortableTokenStore,
    private readonly settings: SettingsStore,
    private readonly states: MirrorStateStore,
    private readonly queues: SyncQueueStore,
    private readonly clientFactory: (token: string) => GitHubClient = token => new GitHubClient(token)
  ) {}

  async execute(connectionId: string): Promise<SyncExecutionResult> {
    const connection = (await this.connections.load()).find(item => item.id === connectionId);
    if (!connection) throw new Error("Подключение не найдено.");
    const token = await this.tokens.read(connection.tokenId);
    const settings = await this.settings.load();
    const client = this.clientFactory(token);

    let queue = await this.queues.load(connectionId);
    if (queue.some(item => item.state === "in-progress")) {
      queue = queue.map(item => item.state === "in-progress"
        ? { ...item, state: "pending" as const, attempts: item.attempts + 1,
            lastError: "Операция была прервана предыдущим запуском." }
        : item);
      await this.queues.save(connectionId, queue);
    }
    if (queue.length === 0) {
      throw new Error("Очередь синхронизации пуста. Сначала сформируйте и подтвердите план синхронизации.");
    }

    let local = await scanLocalFolder(connection.localPath, settings.excludedExtensions);
    let remote: GitHubTreeSnapshot = await client.getDefaultBranchTree(
      connection.owner, connection.repository, connection.branch
    );
    if (!local.snapshot.complete) {
      throw new Error("Локальный снимок неполный. Выполнение остановлено без удаления файлов.");
    }

    let completed = 0;
    let commitCount = 0;
    let uploaded = 0;
    let downloaded = 0;
    let deletedLocal = 0;
    let deletedRemote = 0;
    const batches = buildOperationBatches(queue);

    for (const batch of batches) {
      const remoteItems = batch.filter(item => item.type === "upload" || item.type === "delete-remote");
      const localItems = batch.filter(item => item.type === "download" || item.type === "delete-local");
      const started = new Set(batch.map(item => item.id));
      queue = queue.map(item => started.has(item.id) ? { ...item, state: "in-progress" } : item);
      await this.queues.save(connectionId, queue);

      try {
        if (remoteItems.length > 0) {
          const currentHead = await client.getBranchRef(connection.owner, connection.repository, connection.branch);
          if (currentHead.sha !== remote.commitSha) {
            throw new Error("Ветка GitHub изменилась перед пакетом. Требуется повторное построение плана.");
          }
          const changes: GitHubTreeChange[] = [];
          for (const item of remoteItems) {
            if (item.type === "delete-remote") {
              if (!remote.entries.some(entry => entry.path === item.path)) {
                throw new Error(`Удалённый файл уже отсутствует: ${item.path}`);
              }
              changes.push({ path: item.path, sha: null });
              continue;
            }
            const file = local.snapshot.files.get(item.path);
            if (!file || file.size !== item.size || !file.contentHash) {
              throw new Error(`Локальный файл изменился после построения плана: ${item.path}`);
            }
            if (!evaluateFilePolicy(file, new Set(settings.excludedExtensions.map(value => value.toLowerCase()))).transferContent) {
              throw new Error(`Передача файла запрещена политикой размера или расширения: ${item.path}`);
            }
            const blob = await client.createBlobFromStream(
              connection.owner, connection.repository,
              readStableLocalFile(connection.localPath, item.path, {
                size: file.size, sha256: file.contentHash, modifiedAt: file.modifiedAt
              })
            );
            changes.push({ path: item.path, sha: blob.sha });
          }
          const published = await client.publishBatch(
            connection.owner, connection.repository, connection.branch,
            remote.commitSha, remote.sha, changes,
            `GitHub PK: synchronize ${remoteItems.length} file operation(s)`
          );
          remote = { ...remote, sha: published.treeSha, commitSha: published.commitSha };
          commitCount++;
        }

        for (const item of localItems) {
          const remoteEntry = remote.entries.find(entry => entry.path === item.path);
          const currentLocal = local.snapshot.files.get(item.path);
          if (item.type === "delete-local") {
            if (!currentLocal) throw new Error(`Локальный файл уже отсутствует: ${item.path}`);
            await deleteLocalFileSafely(connection.localPath, item.path, {
              size: currentLocal.size, sha256: currentLocal.contentHash, modifiedAt: currentLocal.modifiedAt
            });
            deletedLocal++;
          } else {
            if (!remoteEntry || remoteEntry.type !== "blob" || remoteEntry.size === undefined) {
              throw new Error(`Удалённый файл отсутствует или не имеет полных метаданных: ${item.path}`);
            }
            if (!evaluateFilePolicy({ path: item.path, size: remoteEntry.size },
              new Set(settings.excludedExtensions.map(value => value.toLowerCase()))).transferContent) {
              throw new Error(`Загрузка файла запрещена политикой размера или расширения: ${item.path}`);
            }
            const stream = await client.getRawBlobStream(connection.owner, connection.repository, remoteEntry.sha);
            await writeLocalFileAtomically(
              connection.localPath, item.path, readableStreamToAsyncIterable(stream),
              remoteEntry.size, remoteEntry.sha,
              currentLocal ? {
                size: currentLocal.size, sha256: currentLocal.contentHash, modifiedAt: currentLocal.modifiedAt
              } : null
            );
            downloaded++;
          }
        }

        const completedIds = new Set(batch.map(item => item.id));
        queue = queue.filter(item => !completedIds.has(item.id));
        await this.queues.save(connectionId, queue);
        completed += batch.length;
      } catch (error) {
        const message = safeError(error);
        for (const item of batch) {
          queue = markOperationFailed(queue, item.id, message);
        }
        await this.queues.save(connectionId, queue);
        throw error;
      }

      local = await scanLocalFolder(connection.localPath, settings.excludedExtensions);
      if (!local.snapshot.complete) {
        throw new Error("После пакета локальный снимок неполный. Оставшиеся операции сохранены в очереди.");
      }
    }

    if (queue.length === 0) {
      const finalLocal = await scanLocalFolder(connection.localPath, settings.excludedExtensions);
      const finalRemote = await client.getDefaultBranchTree(
        connection.owner, connection.repository, connection.branch
      );
      const remoteSnapshot = createRemoteSnapshotFromTree(finalRemote);
      if (finalLocal.snapshot.complete && remoteSnapshot.complete) {
        await this.states.save(connectionId, {
          local: finalLocal.snapshot,
          remote: remoteSnapshot,
          baseline: buildMirrorBaseline(finalLocal.snapshot, remoteSnapshot)
        });
      }
    }

    return {
      connectionId, completed, remaining: queue.length, commitCount,
      uploaded, downloaded, deletedLocal, deletedRemote
    };
  }
}

function createRemoteSnapshotFromTree(tree: GitHubTreeSnapshot): SideSnapshot {
  const files = new Map<string, SideSnapshot["files"] extends ReadonlyMap<string, infer T> ? T : never>();
  for (const entry of tree.entries) {
    if (entry.type === "tree") continue;
    if (entry.type === "blob" && !Number.isSafeInteger(entry.size)) {
      return { side: "remote", complete: false, capturedAt: Date.now(), files };
    }
    files.set(entry.path, {
      path: entry.path, size: entry.size ?? 0,
      extension: entry.path.includes(".") ? entry.path.slice(entry.path.lastIndexOf(".")).toLowerCase() : "",
      gitObjectSha: entry.sha,
      ...(entry.type === "commit" || entry.mode === "120000" ? { unsupported: true } : {})
    });
  }
  return { side: "remote", complete: true, capturedAt: Date.now(), files };
}

async function* readableStreamToAsyncIterable(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) return;
      yield result.value;
    }
  } finally {
    reader.releaseLock();
  }
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : "Неизвестная ошибка операции.";
}
