import { describe, expect, it, vi } from "vitest";
import { GitHubApiError, GitHubClient } from "./github-client.js";

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

describe("GitHub client", () => {
  it("sends a token and returns the authenticated account", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response({ login: "tester", id: 7 }));
    const client = new GitHubClient("ghp-test-token", fetchMock);
    await expect(client.validateToken()).resolves.toEqual({ login: "tester", id: 7 });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer ghp-test-token",
      Accept: "application/vnd.github+json"
    });
  });

  it("exposes rate limit headers without exposing the token in errors", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(
      { message: "API rate limit exceeded" }, 403,
      { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000", "retry-after": "60" }
    ));
    const client = new GitHubClient("secret-token", fetchMock);
    try {
      await client.validateToken();
      throw new Error("Expected request to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubApiError);
      const apiError = error as GitHubApiError;
      expect(apiError.rateLimit).toMatchObject({ limit: 5000, remaining: 0, resetAt: 1900000000, retryAfterSeconds: 60 });
      expect(apiError.message).not.toContain("secret-token");
    }
  });

  it("rejects truncated Git trees instead of returning incomplete snapshots", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ object: { sha: "ref-sha" } }))
      .mockResolvedValueOnce(response({ tree: { sha: "commit-tree-sha" } }))
      .mockResolvedValueOnce(response({ sha: "tree-sha", truncated: true, tree: [] }));
    const client = new GitHubClient("test-token", fetchMock);
    await expect(client.getDefaultBranchTree("owner", "repo", "main"))
      .rejects.toThrow("truncated tree");
  });
});
