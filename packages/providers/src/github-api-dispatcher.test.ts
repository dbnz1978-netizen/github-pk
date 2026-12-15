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

  it("persists rate-limit response headers by authenticated account, not PAT", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const dispatcher = new GitHubApiDispatcher(0, async () => undefined);
    dispatcher.setPersistence(async () => ({}), save);
    await dispatcher.associate("pat-d", 7003);
    await dispatcher.execute("pat-d", "GET", "https://api.github.com/user", async () =>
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
  });
});
