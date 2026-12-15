import {
  buildOperationBatches,
  buildMirrorBaseline,
  createRemoteSnapshot,
  evaluateFilePolicy,
  markOperationFailed,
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
  private readonly executions = new Map<string, Promise<SyncExecutionResult>>();
  private stopping = false;

  constructor(
    private readonly connections: ConnectionStore,
    private readonly tokens: PortableTokenStore,
    private readonly settings: SettingsStore,
    private readonly states: MirrorStateStore,
    private readonly queues: SyncQueueStore,
    private readonly clientFactory: (token: string) => GitHubClient = token => new GitHubClient(token)
  ) {}

  /** Prevents new batches from starting and stops the current atomic batch after its completion. */
  requestStop(): void {
    this.stopping = true;
  }

  async waitForIdle(): Promise<void> {
    while (this.executions.size > 0) {
      await Promise.allSettled([...this.executions.values()]);
    }
  }

  execute(connectionId: string): Promise<SyncExecutionResult> {
    const previous = this.executions.get(connectionId);
    const start = previous ? previous.catch(() => undefined) : Promise.resolve();
    const run = start.then(() => this.executeInternal(connectionId));
    let tracked: Promise<SyncExecutionResult>;
    tracked = run.finally(() => {
      if (this.executions.get(connectionId) === tracked) {
        this.executions.delete(connectionId);
      }
    });
    this.executions.set(connectionId, tracked);
    return tracked;
  }

  private async executeInternal(connectionId: string): Promise<SyncExecutionResult> {
    if (this.stopping) {
      const queue = await this.queues.load(connectionId);
      return {
        connectionId, completed: 0, remaining: queue.length, commitCount: 0,
        uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0
      };
    }
    const connection = (await this.connections.load()).find(item => item.id === connectionId);
    if (!connection) throw new Error("Подключение не найдено.");
    const token = await this.tokens.read(connection.tokenId);
    const settings = await this.settings.load();
    const client = this.clientFactory(token);

    let queue = await this.queues.load(connectionId);
    if (this.stopping) {
      return {
        connectionId, completed: 0, remaining: queue.length, commitCount: 0,
        uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0
      };
    }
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
    for (const item of queue) {
      const localFingerprintRequired = item.type === "upload" || item.type === "delete-local";
      const remoteFingerprintRequired = item.type === "download" || item.type === "delete-remote";
      if (localFingerprintRequired && !item.localFingerprint) {
        throw new Error(`Операция ${item.path} не содержит локальный отпечаток. Сформируйте план заново.`);
      }
      if (remoteFingerprintRequired && !item.remoteFingerprint) {
        throw new Error(`Операция ${item.path} не содержит удалённый отпечаток. Сформируйте план заново.`);
      }
      if (item.localFingerprint) {
        const current = local.snapshot.files.get(item.path);
        const expected = item.localFingerprint;
        if (!current || current.size !== expected.size
          || current.modifiedAt !== expected.modifiedAt
          || (expected.contentHash !== undefined && current.contentHash !== expected.contentHash)) {
          throw new Error(`Локальный файл изменился после подтверждения плана: ${item.path}`);
        }
      }
      if (item.remoteFingerprint) {
        const current = remote.entries.find(entry => entry.path === item.path);
        if (!current || current.sha !== item.remoteFingerprint.gitObjectSha
          || (current.size ?? 0) !== item.remoteFingerprint.size) {
          throw new Error(`Файл GitHub изменился после подтверждения плана: ${item.path}`);
        }
      }
    }

    let completed = 0;
    let commitCount = 0;
    let uploaded = 0;
    let downloaded = 0;
    let deletedLocal = 0;
    let deletedRemote = 0;
    const batches = buildOperationBatches(queue);
    if (this.stopping) {
      return {
        connectionId, completed: 0, remaining: queue.length, commitCount: 0,
        uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0
      };
    }

    for (const batch of batches) {
      if (this.stopping) break;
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
          uploaded += remoteItems.filter(item => item.type === "upload").length;
          deletedRemote += remoteItems.filter(item => item.type === "delete-remote").length;
          commitCount++;
        }

        const completedRemoteIds = new Set(remoteItems.map(item => item.id));
        if (completedRemoteIds.size > 0) {
          queue = queue.filter(item => !completedRemoteIds.has(item.id));
          await this.queues.save(connectionId, queue);
          completed += completedRemoteIds.size;
        }

        for (const item of localItems) {
          if (this.stopping) break;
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
          queue = queue.filter(queued => queued.id !== item.id);
          await this.queues.save(connectionId, queue);
          completed++;
        }
      } catch (error) {
        const message = safeError(error);
        for (const item of batch) {
          if (queue.some(queued => queued.id === item.id)) {
            queue = markOperationFailed(queue, item.id, message);
          }
        }
        await this.queues.save(connectionId, queue);
        throw error;
      }

      local = await scanLocalFolder(connection.localPath, settings.excludedExtensions);
      if (!local.snapshot.complete) {
        throw new Error("После пакета локальный снимок неполный. Оставшиеся операции сохранены в очереди.");
      }
    }

    if (this.stopping && queue.some(item => item.state === "in-progress")) {
      queue = queue.map(item => item.state === "in-progress"
        ? { ...item, state: "pending" as const }
        : item);
      await this.queues.save(connectionId, queue);
    }

    if (queue.length === 0) {
      const finalLocal = await scanLocalFolder(connection.localPath, settings.excludedExtensions);
      const finalRemote = await client.getDefaultBranchTree(
        connection.owner, connection.repository, connection.branch
      );
      const remoteEntries = finalRemote.entries.map(entry => {
        if (entry.type === "tree") {
          throw new Error("GitHub вернул каталог вместо записи файла при фиксации базового состояния.");
        }
        return {
          path: entry.path, sha: entry.sha, size: entry.size,
          mode: entry.mode, type: entry.type
        };
      });
      const remoteSnapshot = createRemoteSnapshot(remoteEntries).snapshot;
      if (finalLocal.snapshot.complete && remoteSnapshot.complete) {
        if (snapshotsAreAligned(
          finalLocal.snapshot, remoteSnapshot,
          new Set(settings.excludedExtensions.map(value => value.toLowerCase()))
        )) {
          await this.states.save(connectionId, {
            local: finalLocal.snapshot,
            remote: remoteSnapshot,
            baseline: buildMirrorBaseline(finalLocal.snapshot, remoteSnapshot)
          });
        }
      }
    }

    return {
      connectionId, completed, remaining: queue.length, commitCount,
      uploaded, downloaded, deletedLocal, deletedRemote
    };
  }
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

function snapshotsAreAligned(
  local: SideSnapshot,
  remote: SideSnapshot,
  excludedExtensions: ReadonlySet<string>
): boolean {
  const paths = new Set([...local.files.keys(), ...remote.files.keys()]);
  for (const filePath of paths) {
    const localFile = local.files.get(filePath);
    const remoteFile = remote.files.get(filePath);
    if (localFile?.unsupported || remoteFile?.unsupported) continue;
    if (!localFile || !remoteFile) {
      const present = localFile ?? remoteFile;
      if (present && !evaluateFilePolicy(present, excludedExtensions).transferContent) continue;
      return false;
    }
    if (evaluateFilePolicy(localFile, excludedExtensions).transferContent
      && localFile.gitObjectSha !== remoteFile.gitObjectSha) return false;
  }
  return true;
}
