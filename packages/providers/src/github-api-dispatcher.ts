import { createHash } from "node:crypto";
export interface AccountRateLimitState {
  accountId: number;
  resources: Record<string, { limit?: number; remaining?: number; used?: number; resetAt?: number }>;
  secondaryBlockedUntil?: number;
  lastWriteAt: number;
  updatedAt: number;
}
export type ApiRateLimitState = Record<string, AccountRateLimitState>;

export class GitHubApiBudgetBlockedError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly rateLimit: { remaining?: number; resetAt?: number; retryAfterSeconds?: number; resource?: string }
  ) { super(message); this.name = "GitHubApiBudgetBlockedError"; }
}

interface QueueState {
  tail: Promise<void>;
  lastWriteAt: number;
}

/** One request queue and one persisted quota budget per authenticated GitHub account. */
export class GitHubApiDispatcher {
  private readonly tokenAccounts = new Map<string, string>();
  private readonly queues = new Map<string, QueueState>();
  private state: ApiRateLimitState = {};
  private ready: Promise<void> = Promise.resolve();
  private save?: (state: ApiRateLimitState) => Promise<void>;
  private persistTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly writeIntervalMs = 1000,
    private readonly sleep: (milliseconds: number) => Promise<void> =
      milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
  ) {}

  setPersistence(
    load: () => Promise<ApiRateLimitState>,
    save: (state: ApiRateLimitState) => Promise<void>
  ): void {
    this.save = save;
    this.ready = load().then(state => {
      this.state = state ?? {};
      for (const [key, value] of Object.entries(this.state)) {
        if (key.startsWith("token:")) {
          this.tokenAccounts.set(key.slice("token:".length), String(value.accountId));
        } else {
          this.queues.set(key, { tail: Promise.resolve(), lastWriteAt: value.lastWriteAt ?? 0 });
        }
      }
    });
  }

  async associate(tokenFingerprint: string, accountId: number): Promise<void> {
    await this.ready;
    const accountKey = String(accountId);
    if (this.tokenAccounts.get(tokenFingerprint) === accountKey) return;
    const tokenKey = this.tokenAccounts.get(tokenFingerprint) ?? `token:${tokenFingerprint}`;
    const previousQueue = this.queues.get(tokenKey);
    let queue = this.queues.get(accountKey);
    if (!queue) {
      queue = { tail: Promise.resolve(), lastWriteAt: 0 };
      this.queues.set(accountKey, queue);
    }
    if (previousQueue && previousQueue !== queue) {
      queue.lastWriteAt = Math.max(queue.lastWriteAt, previousQueue.lastWriteAt);
      queue.tail = Promise.all([queue.tail, previousQueue.tail]).then(() => undefined);
      this.queues.delete(tokenKey);
    }
    const previous = this.state[tokenKey];
    const current = this.state[accountKey];
    this.state[accountKey] = {
      accountId,
      resources: { ...(previous?.resources ?? {}), ...(current?.resources ?? {}) },
      secondaryBlockedUntil: Math.max(previous?.secondaryBlockedUntil ?? 0, current?.secondaryBlockedUntil ?? 0) || undefined,
      lastWriteAt: Math.max(previous?.lastWriteAt ?? 0, current?.lastWriteAt ?? 0, queue.lastWriteAt),
      updatedAt: Date.now()
    };
    this.state[tokenKey] = {
      accountId,
      resources: {},
      lastWriteAt: 0,
      updatedAt: Date.now()
    };
    this.tokenAccounts.set(tokenFingerprint, accountKey);
    await this.persist();
  }

  async execute(
    tokenFingerprint: string,
    method: string,
    url: string,
    operation: () => Promise<Response>,
    writeIntervalMs = this.writeIntervalMs,
    sleep: (milliseconds: number) => Promise<void> = this.sleep,
    retryAttempt = 0
  ): Promise<Response> {
    await this.ready;
    const key = this.tokenAccounts.get(tokenFingerprint) ?? `token:${tokenFingerprint}`;
    let queue = this.queues.get(key);
    if (!queue) {
      queue = { tail: Promise.resolve(), lastWriteAt: this.state[key]?.lastWriteAt ?? 0 };
      this.queues.set(key, queue);
    }
    let release!: () => void;
    const previous = queue.tail;
    queue.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      const resource = /\/search\//i.test(url) ? "search" : "core";
      const account = this.state[key];
      const budget = account?.resources[resource];
      if (retryAttempt === 0 && account?.secondaryBlockedUntil && account.secondaryBlockedUntil > Date.now()) {
        throw new GitHubApiBudgetBlockedError("GitHub secondary rate limit is active.", 429, {
          retryAfterSeconds: Math.ceil((account.secondaryBlockedUntil - Date.now()) / 1000)
        });
      }
      if (budget?.remaining === 0 && budget.resetAt && budget.resetAt * 1000 > Date.now()) {
        throw new GitHubApiBudgetBlockedError(`GitHub ${resource} rate limit is exhausted.`, 403, {
          remaining: 0, resetAt: budget.resetAt, resource
        });
      }
      if (method !== "GET") {
        const wait = Math.max(0, writeIntervalMs - (Date.now() - queue.lastWriteAt));
        if (wait > 0) await sleep(wait);
      }
      const response = await operation();
      const number = (name: string): number | undefined => {
        const raw = response.headers.get(name);
        if (raw === null) return undefined;
        const value = Number(raw);
        return Number.isFinite(value) ? value : undefined;
      };
      const remaining = number("x-ratelimit-remaining");
      const responseResource = response.headers.get("x-ratelimit-resource") ?? resource;
      const retryRaw = response.headers.get("retry-after");
      const retryNumber = retryRaw === null ? undefined : Number(retryRaw);
      const retry = retryRaw === null ? undefined
        : Number.isFinite(retryNumber) ? retryNumber
          : Number.isFinite(Date.parse(retryRaw))
            ? Math.max(0, Math.ceil((Date.parse(retryRaw) - Date.now()) / 1000))
            : undefined;
      // Secondary limits may arrive as 403 without Retry-After. Inspect a clone
      // of the body so ordinary permission-denied 403 responses are not throttled.
      const errorBody = response.status === 403 ? await response.clone().text() : "";
      const isLimit = response.status === 429 || (
        response.status === 403 && (
          retryRaw !== null || /secondary rate limit|abuse detection|temporarily blocked/i.test(errorBody)
        )
      );
      const current = this.state[key] ?? {
        accountId: Number(key) || 0, resources: {}, lastWriteAt: 0, updatedAt: Date.now()
      };
      this.state[key] = {
        ...current,
        resources: remaining === undefined ? current.resources : {
          ...current.resources,
          [responseResource]: {
            limit: number("x-ratelimit-limit"), remaining,
            used: number("x-ratelimit-used"), resetAt: number("x-ratelimit-reset")
          }
        },
        ...(isLimit ? {
          secondaryBlockedUntil: Date.now() + (Number.isFinite(retry)
            ? Math.max(0, retry!) * 1000 : 60_000)
        } : {}),
        lastWriteAt: method === "GET" ? queue.lastWriteAt : (queue.lastWriteAt = Date.now()),
        updatedAt: Date.now()
      };
      if (remaining !== undefined || isLimit || method !== "GET") await this.persist();
      return response;
    } finally {
      release();
    }
  }

  async getRateLimitBudgetForToken(token: string): Promise<{
    remaining?: number; resetAt?: number; retryAfterSeconds?: number; blockedUntil?: number;
  } | undefined> {
    await this.ready;
    const fingerprint = createHash("sha256").update(token.trim()).digest("hex");
    const key = this.tokenAccounts.get(fingerprint) ?? `token:${fingerprint}`;
    const account = this.state[key];
    if (!account) return undefined;
    const core = account.resources.core;
    const secondaryRemaining = account.secondaryBlockedUntil
      ? Math.max(0, Math.ceil((account.secondaryBlockedUntil - Date.now()) / 1000))
      : undefined;
    const primaryBlockedUntil = core?.remaining === 0 && core.resetAt
      ? core.resetAt * 1000 : 0;
    return {
      ...(core?.remaining === undefined ? {} : { remaining: core.remaining }),
      ...(core?.resetAt === undefined ? {} : { resetAt: core.resetAt }),
      ...(secondaryRemaining === undefined ? {} : { retryAfterSeconds: secondaryRemaining }),
      blockedUntil: Math.max(primaryBlockedUntil, account.secondaryBlockedUntil ?? 0)
    };
  }

  async recordSecondaryLimit(tokenFingerprint: string, retryAfterSeconds?: number): Promise<void> {
    await this.ready;
    const key = this.tokenAccounts.get(tokenFingerprint) ?? `token:${tokenFingerprint}`;
    const current = this.state[key] ?? {
      accountId: Number(key) || 0, resources: {}, lastWriteAt: 0, updatedAt: Date.now()
    };
    this.state[key] = {
      ...current,
      secondaryBlockedUntil: Date.now() + Math.max(0, retryAfterSeconds ?? 60) * 1000,
      updatedAt: Date.now()
    };
    await this.persist();
  }

  private async persist(): Promise<void> {
    if (!this.save) return;
    const durable = Object.fromEntries(Object.entries(this.state).filter(([, value]) =>
      value.accountId > 0
    ));
    const snapshot = structuredClone(durable);
    const write = this.persistTail.catch(() => undefined).then(() => this.save!(snapshot));
    this.persistTail = write;
    await write;
  }
}

export const sharedGitHubApiDispatcher = new GitHubApiDispatcher();
