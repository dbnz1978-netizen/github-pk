import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  GitHubApiBudgetBlockedError,
  GitHubApiDispatcher
} from "./github-api-dispatcher.js";

describe("GitHub API dispatcher", () => {
  it("serializes all requests from different PATs after they are associated with one account", async () => {
    const dispatcher = new GitHubApiDispatcher(0, async () => undefined);
    await dispatcher.associate("pat-a", 7001);
    await dispatcher.associate("pat-b", 7001);
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const firstStarted = new Promise<void>(resolve => { markStarted = resolve; });
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const events: string[] = [];

    const first = dispatcher.execute("pat-a", "GET", "https://api.github.com/user", async () => {
      events.push("first-start");
      markStarted();
      await gate;
      events.push("first-end");
      return new Response("{}");
    });
    await firstStarted;
    const second = dispatcher.execute("pat-b", "GET", "https://api.github.com/user", async () => {
      events.push("second-start");
      return new Response("{}");
    });
    await Promise.resolve();
    expect(events).toEqual(["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(["first-start", "first-end", "second-start"]);
  });

  it("serializes durable state writes across independent accounts", async () => {
    let activeWrites = 0;
    let maxActiveWrites = 0;
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const firstStarted = new Promise<void>(resolve => { markStarted = resolve; });
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const dispatcher = new GitHubApiDispatcher(0, async () => undefined);
    dispatcher.setPersistence(async () => ({}), async () => {
      activeWrites++;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      if (activeWrites === 1 && maxActiveWrites === 1) {
        markStarted();
        await gate;
      }
      activeWrites--;
    });
    const first = dispatcher.associate("pat-e", 7005);
    await firstStarted;
    const second = dispatcher.associate("pat-f", 7006);
    await Promise.resolve();
    expect(maxActiveWrites).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(maxActiveWrites).toBe(1);
  });

  it("restores exhausted primary quota and refuses to send another request until reset", async () => {
    const now = Math.floor(Date.now() / 1000);
    const load = vi.fn().mockResolvedValue({
      "7002": {
        accountId: 7002,
        resources: { core: { limit: 5000, remaining: 0, used: 5000, resetAt: now + 3600 } },
        lastWriteAt: 0,
        updatedAt: Date.now()
      }
    });
    const save = vi.fn().mockResolvedValue(undefined);
    const dispatcher = new GitHubApiDispatcher(0, async () => undefined);
    dispatcher.setPersistence(load, save);
    await dispatcher.associate("pat-c", 7002);
    const operation = vi.fn().mockResolvedValue(new Response("{}"));
    await expect(dispatcher.execute("pat-c", "GET", "https://api.github.com/repos/a/b", operation))
      .rejects.toBeInstanceOf(GitHubApiBudgetBlockedError);
    expect(operation).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledOnce();
  });

  it("restores the hashed PAT-to-account association after restart", async () => {
    let persisted: Record<string, {
      accountId: number;
      resources: Record<string, { remaining?: number; resetAt?: number }>;
      lastWriteAt: number;
      updatedAt: number;
    }> = {};
    const first = new GitHubApiDispatcher(0, async () => undefined);
    first.setPersistence(async () => ({}), async state => { persisted = state; });
    await first.associate("hashed-pat-fingerprint", 7004);
    expect(persisted["token:hashed-pat-fingerprint"]?.accountId).toBe(7004);

    persisted["7004"] = {
      accountId: 7004,
      resources: { core: { remaining: 0, resetAt: Math.floor(Date.now() / 1000) + 3600 } },
      lastWriteAt: 0,
      updatedAt: Date.now()
    };
    const restarted = new GitHubApiDispatcher(0, async () => undefined);
    restarted.setPersistence(async () => persisted, async state => { persisted = state; });
    const operation = vi.fn().mockResolvedValue(new Response("{}"));
    await expect(restarted.execute(
      "hashed-pat-fingerprint", "GET", "https://api.github.com/repos/a/b", operation
    )).rejects.toBeInstanceOf(GitHubApiBudgetBlockedError);
    expect(operation).not.toHaveBeenCalled();
  });

  it("blocks a secondary 403 response without Retry-After when primary quota remains", async () => {
    const dispatcher = new GitHubApiDispatcher(0, async () => undefined);
    const fingerprint = createHash("sha256").update("pat-secondary").digest("hex");
    await dispatcher.associate(fingerprint, 7010);
    const first = await dispatcher.execute(
      fingerprint,
      "GET",
      "https://api.github.com/repos/a/b",
      async () => new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "1200", "x-ratelimit-resource": "core" }
      })
    );
    expect(first.status).toBe(403);
    const retry = vi.fn().mockResolvedValue(new Response("{}"));
    await expect(dispatcher.execute(
      fingerprint, "GET", "https://api.github.com/repos/a/b", retry
    )).rejects.toMatchObject({ status: 429 });
    expect(retry).not.toHaveBeenCalled();
    await expect(dispatcher.getRateLimitBudgetForToken("pat-secondary"))
      .resolves.toMatchObject({ remaining: 1200, retryAfterSeconds: expect.any(Number) });
  });

  it("does not treat an ordinary permission-denied 403 as a secondary rate limit", async () => {
    const dispatcher = new GitHubApiDispatcher(0, async () => undefined);
    const fingerprint = createHash("sha256").update("pat-forbidden").digest("hex");
    await dispatcher.associate(fingerprint, 7011);
    const first = await dispatcher.execute(
      fingerprint,
      "GET",
      "https://api.github.com/repos/private/repository",
      async () => new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "1200", "x-ratelimit-resource": "core" }
      })
    );
    expect(first.status).toBe(403);
    const next = vi.fn().mockResolvedValue(new Response("{}"));
    await expect(dispatcher.execute(
      fingerprint, "GET", "https://api.github.com/repos/private/repository", next
    )).resolves.toMatchObject({ status: 200 });
    expect(next).toHaveBeenCalledOnce();
  });

  it("persists rate-limit response headers by authenticated account, not PAT", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const dispatcher = new GitHubApiDispatcher(0, async () => undefined);
    const fingerprint = createHash("sha256").update("pat-d").digest("hex");
    dispatcher.setPersistence(async () => ({}), save);
    await dispatcher.associate(fingerprint, 7003);
    await dispatcher.execute(fingerprint, "GET", "https://api.github.com/user", async () =>
      new Response("{}", { headers: {
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4999",
        "x-ratelimit-used": "1",
        "x-ratelimit-reset": "1900000000",
        "x-ratelimit-resource": "core"
      } })
    );
    expect(save).toHaveBeenCalled();
    expect(save.mock.calls.at(-1)?.[0]).toMatchObject({
      "7003": { accountId: 7003, resources: { core: { remaining: 4999, limit: 5000 } } }
    });
    await dispatcher.associate(fingerprint, 7003);
    await expect(dispatcher.getRateLimitBudgetForToken("pat-d")).resolves.toMatchObject({ remaining: 4999 });
  });
});
