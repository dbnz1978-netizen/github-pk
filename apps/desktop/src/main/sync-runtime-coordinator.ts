import { watch, type FSWatcher } from "node:fs";
import type { ConnectionRecord } from "@github-pk/shared";
import { GitHubApiError } from "@github-pk/providers";
import {
  ConnectionStore,
  MirrorStateStore,
  SettingsStore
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
  private pollTimer: NodeJS.Timeout | undefined;
  private started = false;

  constructor(
    private readonly connections: ConnectionStore,
    private readonly states: MirrorStateStore,
    private readonly settings: SettingsStore,
    private readonly planning: SyncPlanningService,
    private readonly execution: SyncExecutionService
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.refreshConnections();
    await this.restartPolling();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    for (const watcher of this.watchers.values()) watcher.watcher.close();
    this.watchers.clear();
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
  }

  async refreshConnections(): Promise<void> {
    const records = await this.connections.load();
    const enabled = new Map(records.filter(item => item.enabled).map(item => [item.id, item]));
    for (const [id, watched] of this.watchers) {
      const current = enabled.get(id);
      if (!current || current.localPath !== watched.path) {
        watched.watcher.close();
        this.watchers.delete(id);
      }
    }

    for (const connection of enabled.values()) {
      if (this.watchers.has(connection.id)) continue;
      try {
        const watcher = watch(connection.localPath, { recursive: true }, () => this.schedule(connection.id));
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
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    if (!this.started) return;
    const settings = await this.settings.load();
    this.pollTimer = setInterval(() => {
      void this.pollEnabledConnections();
    }, settings.githubPollIntervalSeconds * 1000);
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

  private async pollEnabledConnections(): Promise<void> {
    const records = await this.connections.load().catch(() => []);
    for (const connection of records) {
      if (connection.enabled) await this.runConnection(connection.id);
    }
  }

  private async runConnection(connectionId: string): Promise<void> {
    if (!this.started || this.running.has(connectionId)) return;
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
      if (preview.conflicts > 0) {
        throw new Error(`Обнаружены конфликты синхронизации: ${preview.conflicts}. Требуется проверка.`);
      }
      if (preview.queueCount > 0) await this.execution.execute(connectionId);
      await this.updateStatus(connectionId, "working");
    } catch (error) {
      const status = error instanceof GitHubApiError && error.status === 401 ? "paused" : "error";
      await this.updateStatus(connectionId, status);
    } finally {
      this.running.delete(connectionId);
    }
  }

  private async updateStatus(
    connectionId: string,
    status: ConnectionRecord["runtimeStatus"]
  ): Promise<void> {
    const records = await this.connections.load();
    if (!records.some(item => item.id === connectionId)) return;
    await this.connections.save(records.map(item => item.id === connectionId
      ? { ...item, runtimeStatus: status }
      : item));
  }
}
