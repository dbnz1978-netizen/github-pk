import { watch, type FSWatcher } from "node:fs";
import type { ConnectionRecord } from "@github-pk/shared";
import { GitHubApiError } from "@github-pk/providers";
import { planPolling, type RateLimitBudget } from "@github-pk/core";
import {
  ConnectionStore,
  MirrorStateStore,
  SettingsStore,
  SyncQueueStore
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
  private rateLimitBudget: RateLimitBudget | undefined;
  private rateLimitFailures = 0;
  private started = false;

  constructor(
    private readonly connections: ConnectionStore,
    private readonly states: MirrorStateStore,
    private readonly settings: SettingsStore,
    private readonly planning: SyncPlanningService,
    private readonly execution: SyncExecutionService,
    private readonly queues: SyncQueueStore
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.refreshConnections();
    await this.restartPolling();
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
        const watcher = watch(connection.localPath, { recursive: true }, () => {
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
      const [settings, records] = await Promise.all([
        this.settings.load(),
        this.connections.load()
      ]);
      const scheduled = await Promise.all(records.filter(item => item.enabled).map(async connection => ({
        id: connection.id,
        enabled: true,
        paused: connection.runtimeStatus === "paused",
        pendingOperations: (await this.queues.load(connection.id)).length,
        ...(this.lastCheckedAt.has(connection.id)
          ? { lastCheckedAt: this.lastCheckedAt.get(connection.id) }
          : {})
      })));
      const now = Date.now();
      const schedule = planPolling(scheduled, {
        now,
        intervalSeconds: settings.githubPollIntervalSeconds,
        maxConcurrent: 5,
        ...(this.rateLimitBudget ? { rateLimit: this.rateLimitBudget } : {})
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

  private recordRateLimit(error: GitHubApiError): void {
    const body = error.responseBody;
    const message = typeof body === "object" && body !== null && "message" in body
      ? String((body as { message: unknown }).message).toLowerCase()
      : "";
    const limited = error.status === 429
      || error.rateLimit.remaining === 0
      || error.rateLimit.retryAfterSeconds !== undefined
      || message.includes("secondary rate limit")
      || message.includes("abuse detection");
    if (!limited) return;
    this.rateLimitFailures++;
    const now = Date.now();
    const blockedUntil = error.rateLimit.remaining === 0 && error.rateLimit.resetAt !== undefined
      ? error.rateLimit.resetAt * 1000
      : now + (error.rateLimit.retryAfterSeconds ?? 60 * (2 ** Math.min(this.rateLimitFailures - 1, 4))) * 1000;
    this.rateLimitBudget = {
      remaining: error.rateLimit.remaining,
      resetAt: error.rateLimit.resetAt,
      retryAfterSeconds: error.rateLimit.retryAfterSeconds,
      blockedUntil
    };
  }

  private async runConnection(connectionId: string): Promise<void> {
    if (!this.started) return;
    if (this.running.has(connectionId) || this.running.size >= 5) {
      this.pendingRunIds.add(connectionId);
      return;
    }
    if (this.rateLimitBudget?.blockedUntil && this.rateLimitBudget.blockedUntil > Date.now()) return;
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
      if (preview.queueCount > 0) {
        await this.execution.execute(connectionId);
        this.planning.invalidateLocalSnapshot(connectionId);
      }
      await this.updateStatus(connectionId, "working");
      if (this.rateLimitBudget?.blockedUntil && this.rateLimitBudget.blockedUntil <= Date.now()) {
        this.rateLimitBudget = undefined;
        this.rateLimitFailures = 0;
      }
    } catch (error) {
      if (error instanceof GitHubApiError) this.recordRateLimit(error);
      const status = error instanceof GitHubApiError && error.status === 401 ? "paused" : "error";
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
    if (!records.some(item => item.id === connectionId)) return;
    await this.connections.save(records.map(item => item.id === connectionId
      ? { ...item, runtimeStatus: status }
      : item));
  }
}
