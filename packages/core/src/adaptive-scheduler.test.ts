import { describe, expect, it } from "vitest";
import { planPolling } from "./adaptive-scheduler.js";

describe("adaptive scheduler", () => {
  it("does not schedule disabled or paused connections", () => {
    const result = planPolling([
      { id: "off", enabled: false, paused: false, pendingOperations: 0 },
      { id: "paused", enabled: true, paused: true, pendingOperations: 3 }
    ], { now: 1_000_000, intervalSeconds: 30, maxConcurrent: 5 });
    expect(result.selectedConnectionIds).toEqual([]);
    expect(result.deferredReason).toBe("no-enabled-connections");
  });

  it("waits for a primary rate limit reset", () => {
    const result = planPolling([
      { id: "one", enabled: true, paused: false, pendingOperations: 2 }
    ], {
      now: 1_000_000,
      intervalSeconds: 5,
      maxConcurrent: 5,
      rateLimit: { remaining: 0, resetAt: 1_000_100 }
    });
    expect(result.selectedConnectionIds).toEqual([]);
    expect(result.nextWakeAt).toBe(1_000_100_000);
    expect(result.deferredReason).toBe("rate-limit");
  });

  it("blocks only the connection using an exhausted account budget", () => {
    const result = planPolling([
      {
        id: "blocked-account", enabled: true, paused: false, pendingOperations: 4,
        rateLimit: { remaining: 0, resetAt: 1_000_100 }
      },
      { id: "other-account", enabled: true, paused: false, pendingOperations: 1 }
    ], { now: 1_000_000, intervalSeconds: 5, maxConcurrent: 5 });
    expect(result.selectedConnectionIds).toEqual(["other-account"]);
    expect(result.nextWakeAt).toBe(1_000_100_000);
  });

  it("waits for the earliest account reset when every account is blocked", () => {
    const result = planPolling([
      {
        id: "later", enabled: true, paused: false, pendingOperations: 1,
        rateLimit: { remaining: 0, resetAt: 1_000_200 }
      },
      {
        id: "earlier", enabled: true, paused: false, pendingOperations: 1,
        rateLimit: { blockedUntil: 1_000_050_000 }
      }
    ], { now: 1_000_000, intervalSeconds: 5, maxConcurrent: 5 });
    expect(result.selectedConnectionIds).toEqual([]);
    expect(result.nextWakeAt).toBe(1_000_050_000);
    expect(result.deferredReason).toBe("rate-limit");
  });

  it("reserves capacity and prioritizes connections with queued work", () => {
    const result = planPolling([
      { id: "idle-a", enabled: true, paused: false, pendingOperations: 0 },
      { id: "pending", enabled: true, paused: false, pendingOperations: 5 },
      { id: "idle-b", enabled: true, paused: false, pendingOperations: 0 }
    ], { now: 10_000, intervalSeconds: 30, maxConcurrent: 1 });
    expect(result.selectedConnectionIds).toEqual(["pending"]);
  });

  it("stagger schedules instead of polling every connection at once", () => {
    const result = planPolling(
      Array.from({ length: 8 }, (_, index) => ({
        id: String(index), enabled: true, paused: false, pendingOperations: 0
      })),
      { now: 50_000, intervalSeconds: 30, maxConcurrent: 5 }
    );
    expect(result.selectedConnectionIds.length).toBeLessThanOrEqual(5);
    expect(result.nextWakeAt).toBeDefined();
  });
});
