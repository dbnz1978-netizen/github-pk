export type PollIntervalSeconds = 5 | 10 | 15 | 30;

export interface ScheduledConnection {
  id: string;
  enabled: boolean;
  paused: boolean;
  pendingOperations: number;
  lastCheckedAt?: number;
  rateLimit?: RateLimitBudget;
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

  const globalBudget = options.rateLimit;
  const globalResetAt = globalBudget?.resetAt ? globalBudget.resetAt * 1000 : undefined;
  const globalRetryAt = globalBudget?.retryAfterSeconds
    ? options.now + globalBudget.retryAfterSeconds * 1000 : undefined;
  const globalBlockedUntil = Math.max(globalBudget?.blockedUntil ?? 0, globalRetryAt ?? 0,
    globalBudget?.remaining === 0 ? globalResetAt ?? 0 : 0);
  if (globalBlockedUntil > options.now) {
    return { selectedConnectionIds: [], nextWakeAt: globalBlockedUntil, deferredReason: "rate-limit" };
  }

  const connectionBlockedUntil = (connection: ScheduledConnection): number => {
    const budget = connection.rateLimit;
    const resetAt = budget?.resetAt ? budget.resetAt * 1000 : undefined;
    const retryAt = budget?.retryAfterSeconds
      ? options.now + budget.retryAfterSeconds * 1000 : undefined;
    return Math.max(budget?.blockedUntil ?? 0, retryAt ?? 0,
      budget?.remaining === 0 ? resetAt ?? 0 : 0);
  };
  const blocked = active.map(connection => connectionBlockedUntil(connection))
    .filter(until => until > options.now);
  const nextBlockedWake = blocked.length ? Math.min(...blocked) : undefined;
  const eligible = active.filter(connection => connectionBlockedUntil(connection) <= options.now);
  if (eligible.length === 0) {
    return {
      selectedConnectionIds: [],
      ...(nextBlockedWake === undefined ? {} : { nextWakeAt: nextBlockedWake }),
      deferredReason: "rate-limit"
    };
  }

  const totalPending = eligible.reduce((sum, connection) => sum + connection.pendingOperations, 0);
  const remainingValues = eligible.map(connection => connection.rateLimit?.remaining)
    .filter((value): value is number => value !== undefined);
  const remaining = globalBudget?.remaining ?? (remainingValues.length ? Math.min(...remainingValues) : undefined);
  const intervalMs = adaptiveInterval(
    options.intervalSeconds, eligible.length, totalPending, remaining
  ) * 1000;

  const ordered = eligible
    .map((connection, index) => {
      const staggerMs = Math.floor((index / eligible.length) * intervalMs);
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
    const wakeCandidates = [
      ...nextUnselected.map(item => item.dueAt),
      ...(nextBlockedWake === undefined ? [] : [nextBlockedWake])
    ];
    const nextWakeAt = wakeCandidates.length ? Math.min(...wakeCandidates) : undefined;
    return {
      selectedConnectionIds: selected.map(item => item.connection.id),
      ...(nextWakeAt === undefined ? {} : { nextWakeAt }),
      ...(due.length > selected.length ? { deferredReason: "parallel-capacity" as const }
        : nextBlockedWake !== undefined ? { deferredReason: "rate-limit" as const } : {})
    };
  }

  return {
    selectedConnectionIds: [],
    nextWakeAt: Math.min(...ordered.map(item => item.dueAt), nextBlockedWake ?? Number.POSITIVE_INFINITY),
    ...(nextBlockedWake !== undefined ? { deferredReason: "rate-limit" as const } : {})
  };
}
