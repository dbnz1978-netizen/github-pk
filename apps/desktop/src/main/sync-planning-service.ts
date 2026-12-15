import type { ConnectionRecord } from "@github-pk/shared";
import {
  buildIncrementalMirrorPlan,
  buildInitialLocalPriorityPlan,
  buildMirrorBaseline,
  createRemoteSnapshot,
  reconcileSyncQueue
} from "@github-pk/core";
import { GitHubClient } from "@github-pk/providers";
import type { GitHubTreeSnapshot } from "@github-pk/providers";
import {
  ConnectionStore,
  MirrorStateStore,
  SettingsStore,
  SyncQueueStore,
  PortableTokenStore
} from "@github-pk/storage";
import { scanLocalFolder } from "./local-scanner.js";

export interface SyncPlanPreview {
  connectionId: string;
  connectionName: string;
  firstSync: boolean;
  localFileCount: number;
  remoteFileCount: number;
  upload: number;
  replaceRemote: number;
  download: number;
  deleteLocal: number;
  deleteRemote: number;
  metadataOnly: number;
  conflicts: number;
  queueCount: number;
  issues: Array<{ side: "local" | "remote"; path: string; message: string }>;
  remoteHeadSha: string;
  remoteTreeSha: string;
}

const FULL_LOCAL_SCAN_INTERVAL_MS = 5 * 60 * 1000;

export class SyncPlanningService {
  private readonly localScanCache = new Map<string, {
    path: string;
    excludedKey: string;
    result: Awaited<ReturnType<typeof scanLocalFolder>>;
  }>();

  constructor(
    private readonly connections: ConnectionStore,
    private readonly tokens: PortableTokenStore,
    private readonly settings: SettingsStore,
    private readonly mirrorStates: MirrorStateStore,
    private readonly queues: SyncQueueStore,
    private readonly clientFactory: (token: string) => Pick<GitHubClient, "getDefaultBranchTree"> =
      token => new GitHubClient(token)
  ) {}

  invalidateLocalSnapshot(connectionId: string): void {
    this.localScanCache.delete(connectionId);
  }

  private async getLocalSnapshot(
    connectionId: string,
    localPath: string,
    excludedExtensions: readonly string[]
  ): Promise<Awaited<ReturnType<typeof scanLocalFolder>>> {
    const excludedKey = [...excludedExtensions].map(value => value.toLowerCase()).sort().join("|");
    const cached = this.localScanCache.get(connectionId);
    if (cached && cached.path === localPath && cached.excludedKey === excludedKey
      && Date.now() - cached.result.snapshot.capturedAt < FULL_LOCAL_SCAN_INTERVAL_MS
      && cached.result.snapshot.complete) {
      return cached.result;
    }
    const result = await scanLocalFolder(localPath, excludedExtensions);
    if (result.snapshot.complete) {
      this.localScanCache.set(connectionId, { path: localPath, excludedKey, result });
    } else {
      this.localScanCache.delete(connectionId);
    }
    return result;
  }

  async prepare(connectionId: string): Promise<SyncPlanPreview> {
    const connection = (await this.connections.load()).find(item => item.id === connectionId);
    if (!connection) throw new Error("Подключение не найдено.");
    const token = await this.tokens.read(connection.tokenId);
    const settings = await this.settings.load();
    const localResult = await this.getLocalSnapshot(
      connectionId, connection.localPath, settings.excludedExtensions
    );
    const client = this.clientFactory(token);
    const tree: GitHubTreeSnapshot = await client.getDefaultBranchTree(
      connection.owner, connection.repository, connection.branch
    );
    const remoteEntries = tree.entries.map(entry => {
      if (entry.type === "tree") {
        throw new Error("GitHub вернул запись каталога в списке файлов; удалённый снимок недостоверен.");
      }
      return {
        path: entry.path,
        sha: entry.sha,
        size: entry.size,
        mode: entry.mode,
        type: entry.type
      };
    });
    const remoteResult = createRemoteSnapshot(remoteEntries);
    if (!localResult.snapshot.complete || !remoteResult.snapshot.complete) {
      const issueCount = localResult.issues.length + remoteResult.issues.length;
      throw new Error(`Полный снимок получить не удалось. Планирование остановлено; проблемных объектов: ${issueCount}. Удаления не планируются.`);
    }

    const previous = await this.mirrorStates.load(connectionId);
    const excludedExtensions = new Set(settings.excludedExtensions.map(value => value.toLowerCase()));
    const plan = previous
      ? buildIncrementalMirrorPlan(
        localResult.snapshot, remoteResult.snapshot, previous.baseline, excludedExtensions
      )
      : buildInitialLocalPriorityPlan(localResult.snapshot, remoteResult.snapshot, excludedExtensions);
    const currentQueue = await this.queues.load(connectionId);
    const nextQueue = reconcileSyncQueue(currentQueue, plan, localResult.snapshot, remoteResult.snapshot);
    await this.queues.save(connectionId, nextQueue);

    const noFileOperationsRequired = plan.actions.every(action => action.type === "metadata-only");
    if (noFileOperationsRequired && plan.counts.conflicts === 0 && nextQueue.length === 0) {
      await this.mirrorStates.save(connectionId, {
        local: localResult.snapshot,
        remote: remoteResult.snapshot,
        baseline: buildMirrorBaseline(localResult.snapshot, remoteResult.snapshot)
      });
    }

    return {
      connectionId,
      connectionName: connection.name,
      firstSync: previous === null,
      localFileCount: localResult.snapshot.files.size,
      remoteFileCount: remoteResult.snapshot.files.size,
      upload: plan.counts.upload,
      replaceRemote: plan.actions.filter(action => action.type === "upload" && action.replacesRemote).length,
      download: plan.counts.download,
      deleteLocal: plan.counts.deleteLocal,
      deleteRemote: plan.counts.deleteRemote,
      metadataOnly: plan.counts.metadataOnly,
      conflicts: plan.counts.conflicts,
      queueCount: nextQueue.length,
      issues: [
        ...localResult.issues.map(issue => ({ side: "local" as const, ...issue })),
        ...remoteResult.issues.map(issue => ({ side: "remote" as const, ...issue }))
      ],
      remoteHeadSha: tree.commitSha,
      remoteTreeSha: tree.sha
    };
  }
}
