import { watch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import type { ConnectionRecord } from "@github-pk/shared";
import { GitHubApiError, sharedGitHubApiDispatcher } from "@github-pk/providers";
import { planPolling, recoverInterruptedQueue } from "@github-pk/core";
import {
  ConnectionStore,
  MirrorStateStore,
  SettingsStore,
  SyncQueueStore,
  PortableTokenStore
} from "@github-pk/storage";
import { SyncPlanningService } from "./sync-planning-service.js";
import { SyncExecutionService } from "./sync-execution-service.js";

interface WatchedConnection {
  path: string;
  watcher: FSWatcher;
}

export class SyncRuntimeCoordinator {
  private readonly watchers = new Map<string, WatchedConnection>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly running = new Set<string>();
  private readonly pendingRunIds = new Set<string>();
  private readonly lastCheckedAt = new Map<string, number>();
  private pollTimer: NodeJS.Timeout | undefined;
  private pollBusy = false;
  private started = false;
  private statusListener: ((connectionId: string, status: ConnectionRecord["runtimeStatus"]) => void) | undefined;
  private errorListener: ((connectionId: string, error: unknown) => void) | undefined;

  constructor(
    private readonly connections: ConnectionStore,
    private readonly states: MirrorStateStore,
    private readonly settings: SettingsStore,
    private readonly planning: SyncPlanningService,
    private readonly execution: SyncExecutionService,
    private readonly queues: SyncQueueStore,
    private readonly tokens: PortableTokenStore,
    private readonly watchImpl: typeof watch = watch
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.recoverInterruptedQueues();
    await this.refreshConnections();
    await this.restartPolling();
  }

  setStatusListener(
    listener: ((connectionId: string, status: ConnectionRecord["runtimeStatus"]) => void) | undefined
  ): void {
    this.statusListener = listener;
  }

  setErrorListener(listener: ((connectionId: string, error: unknown) => void) | undefined): void {
    this.errorListener = listener;
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    for (const watcher of this.watchers.values()) watcher.watcher.close();
    this.watchers.clear();
    this.pendingRunIds.clear();
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
  }

  /** Stops accepting new runs, then waits for the in-flight run to finish its current batch. */
  async stopAndWait(): Promise<void> {
    await this.stop();
    while (this.running.size > 0) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  /** Reconcile durable in-progress markers left by a previous process before any new planning run. */
  private async recoverInterruptedQueues(): Promise<void> {
    const records = await this.connections.load();
    for (const connection of records) {
      const queue = await this.queues.load(connection.id);
      if (!queue.some(item => item.state === "in-progress")) continue;
      await this.queues.save(connection.id, recoverInterruptedQueue(queue));
    }
  }

  async refreshConnections(): Promise<void> {
    const records = await this.connections.load();
    const enabled = new Map(records.filter(item => item.enabled).map(item => [item.id, item]));
    for (const [id, watched] of this.watchers) {
      const current = enabled.get(id);
      let rootAvailable = false;
      if (current && current.localPath === watched.path) {
        try {
          const root = await lstat(current.localPath);
          rootAvailable = root.isDirectory() && !root.isSymbolicLink();
        } catch {
          rootAvailable = false;
        }
      }
      if (!current || current.localPath !== watched.path || !rootAvailable) {
        watched.watcher.close();
        this.watchers.delete(id);
        if (current && !rootAvailable) await this.updateStatus(id, "folder-unavailable");
      }
    }

    for (const connection of enabled.values()) {
      if (this.watchers.has(connection.id)) continue;
      try {
        const watcher = this.watchImpl(connection.localPath, { recursive: true }, () => {
          this.planning.invalidateLocalSnapshot(connection.id);
          this.schedule(connection.id);
        });
        watcher.on("error", () => {
          void this.updateStatus(connection.id, "folder-unavailable");
          watcher.close();
          this.watchers.delete(connection.id);
        });
        this.watchers.set(connection.id, { path: connection.localPath, watcher });
      } catch {
        await this.updateStatus(connection.id, "folder-unavailable");
      }
    }
  }

  async restartPolling(): Promise<void> {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    if (!this.started) return;
    this.pollTimer = setTimeout(() => { void this.pollTick(); }, 0);
  }

  private schedule(connectionId: string): void {
    const existing = this.debounceTimers.get(connectionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(connectionId);
      void this.runConnection(connectionId);
    }, 650);
    this.debounceTimers.set(connectionId, timer);
  }

  private async pollTick(): Promise<void> {
    if (!this.started || this.pollBusy) return;
    this.pollBusy = true;
    let nextDelay = 30_000;
    try {
      // Reconcile watchers on every polling cycle so removable drives and
      // temporarily unavailable folders are observed again after reconnect.
      await this.refreshConnections();
      const [settings, records] = await Promise.all([
        this.settings.load(),
        this.connections.load()
      ]);
      const scheduled = await Promise.all(records.filter(item => item.enabled).map(async connection => {
        const [queue, token] = await Promise.all([
          this.queues.load(connection.id),
          this.tokens.read(connection.tokenId).catch(() => null)
        ]);
        const rateLimit = token
          ? await sharedGitHubApiDispatcher.getRateLimitBudgetForToken(token)
          : undefined;
        return {
          id: connection.id,
          enabled: true,
          paused: connection.runtimeStatus === "paused",
          pendingOperations: queue.length,
          ...(rateLimit ? { rateLimit } : {}),
          ...(this.lastCheckedAt.has(connection.id)
            ? { lastCheckedAt: this.lastCheckedAt.get(connection.id) }
            : {})
        };
      }));
      const now = Date.now();
      const schedule = planPolling(scheduled, {
        now,
        intervalSeconds: settings.githubPollIntervalSeconds,
        maxConcurrent: 5
      });
      await Promise.all(schedule.selectedConnectionIds.map(connectionId => this.runConnection(connectionId)));
      const fallbackWake = Date.now() + settings.githubPollIntervalSeconds * 1000;
      nextDelay = Math.max(250, (schedule.nextWakeAt ?? fallbackWake) - Date.now());
    } catch {
      nextDelay = 30_000;
    } finally {
      this.pollBusy = false;
      if (this.started) {
        this.pollTimer = setTimeout(() => { void this.pollTick(); }, nextDelay);
      }
    }
  }

  private async runConnection(connectionId: string): Promise<void> {
    if (!this.started) return;
    if (this.running.has(connectionId) || this.running.size >= 5) {
      this.pendingRunIds.add(connectionId);
      return;
    }
    this.running.add(connectionId);
    try {
      const connection = (await this.connections.load()).find(item => item.id === connectionId);
      if (!connection?.enabled) return;
      const previous = await this.states.load(connectionId);
      if (!previous) {
        await this.updateStatus(connectionId, "paused");
        return;
      }

      await this.updateStatus(connectionId, "working");
      const preview = await this.planning.prepare(connectionId);
      if (!this.started) return;
      if (preview.conflicts > 0) {
        throw new Error(`Обнаружены конфликты синхронизации: ${preview.conflicts}. Требуется проверка.`);
      }
      if (preview.queueCount > 0) {
        await this.execution.execute(connectionId);
        this.planning.invalidateLocalSnapshot(connectionId);
      }
      if (!this.started) return;
      await this.updateStatus(connectionId, "working");
    } catch (error) {
      if (!this.started) return;
      this.errorListener?.(connectionId, error);
      const status = error instanceof GitHubApiError && error.status === 401
        ? "paused"
        : isUnavailableFolderError(error) ? "folder-unavailable" : "error";
      await this.updateStatus(connectionId, status);
    } finally {
      this.lastCheckedAt.set(connectionId, Date.now());
      this.running.delete(connectionId);
      const next = this.pendingRunIds.values().next().value as string | undefined;
      if (next) {
        this.pendingRunIds.delete(next);
        void this.runConnection(next);
      }
    }
  }

  private async updateStatus(
    connectionId: string,
    status: ConnectionRecord["runtimeStatus"]
  ): Promise<void> {
    const records = await this.connections.load();
    const current = records.find(item => item.id === connectionId);
    if (!current || current.runtimeStatus === status) return;
    await this.connections.save(records.map(item => item.id === connectionId
      ? { ...item, runtimeStatus: status }
      : item));
    this.statusListener?.(connectionId, status);
  }
}

/** File-system errors indicating that the selected root/drive is no longer mounted. */
export function isUnavailableFolderError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = String((error as { code: unknown }).code);
  return ["ENOENT", "ENOTDIR", "ENODEV", "EIO", "EBUSY"].includes(code);
}
