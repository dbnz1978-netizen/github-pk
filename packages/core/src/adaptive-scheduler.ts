export type PollIntervalSeconds = 5 | 10 | 15 | 30;

export interface ScheduledConnection {
  id: string;
  enabled: boolean;
  paused: boolean;
  pendingOperations: number;
  lastCheckedAt?: number;
}

export interface RateLimitBudget {
  remaining?: number;
  resetAt?: number;
  retryAfterSeconds?: number;
  blockedUntil?: number;
}

export interface SchedulerOptions {
  now: number;
  intervalSeconds: PollIntervalSeconds;
  maxConcurrent: number;
  rateLimit?: RateLimitBudget;
}

export interface PollSchedule {
  selectedConnectionIds: string[];
  nextWakeAt?: number;
  deferredReason?: "rate-limit" | "no-enabled-connections" | "parallel-capacity";
}

function adaptiveInterval(
  baseSeconds: number,
  activeCount: number,
  pendingOperations: number,
  remaining?: number
): number {
  let multiplier = 1;
  if (activeCount > 4) multiplier *= Math.ceil(activeCount / 4);
  if (pendingOperations > 100) multiplier *= 2;
  else if (pendingOperations > 25) multiplier *= 1.5;
  if (remaining !== undefined) {
    if (remaining <= 10) multiplier *= 4;
    else if (remaining <= 50) multiplier *= 2.5;
    else if (remaining <= 200) multiplier *= 1.5;
  }
  return Math.ceil(baseSeconds * multiplier);
}

/** Deterministically staggers polling and reserves request capacity for pending sync work. */
export function planPolling(
  connections: readonly ScheduledConnection[],
  options: SchedulerOptions
): PollSchedule {
  const active = connections.filter(connection => connection.enabled && !connection.paused);
  if (active.length === 0) return { selectedConnectionIds: [], deferredReason: "no-enabled-connections" };

  const budget = options.rateLimit;
  const resetAt = budget?.resetAt ? budget.resetAt * 1000 : undefined;
  const retryAt = budget?.retryAfterSeconds ? options.now + budget.retryAfterSeconds * 1000 : undefined;
  const blockedUntil = Math.max(budget?.blockedUntil ?? 0, retryAt ?? 0,
    budget?.remaining === 0 ? resetAt ?? 0 : 0);
  if (blockedUntil > options.now) {
    return { selectedConnectionIds: [], nextWakeAt: blockedUntil, deferredReason: "rate-limit" };
  }

  const totalPending = active.reduce((sum, connection) => sum + connection.pendingOperations, 0);
  const intervalMs = adaptiveInterval(
    options.intervalSeconds, active.length, totalPending, budget?.remaining
  ) * 1000;

  const ordered = active
    .map((connection, index) => {
      const staggerMs = Math.floor((index / active.length) * intervalMs);
      const firstCheckAt = options.now + staggerMs;
      const dueAt = connection.pendingOperations > 0
        ? options.now
        : connection.lastCheckedAt === undefined
          ? firstCheckAt
          : Math.max(connection.lastCheckedAt + intervalMs, firstCheckAt);
      return { connection, dueAt, priority: connection.pendingOperations > 0 ? 0 : 1 };
    })
    .sort((a, b) => a.priority - b.priority || a.dueAt - b.dueAt || a.connection.id.localeCompare(b.connection.id));

  const due = ordered.filter(item => item.dueAt <= options.now);
  const selected = due.slice(0, Math.max(1, Math.min(5, options.maxConcurrent)));
  if (selected.length > 0) {
    const selectedIds = new Set(selected.map(item => item.connection.id));
    const nextUnselected = ordered.filter(item => !selectedIds.has(item.connection.id));
    const nextWakeAt = nextUnselected.length
      ? Math.min(...nextUnselected.map(item => item.dueAt))
      : undefined;
    return {
      selectedConnectionIds: selected.map(item => item.connection.id),
      ...(nextWakeAt === undefined ? {} : { nextWakeAt }),
      ...(due.length > selected.length ? { deferredReason: "parallel-capacity" as const } : {})
    };
  }

  return {
    selectedConnectionIds: [],
    nextWakeAt: Math.min(...ordered.map(item => item.dueAt))
  };
}
