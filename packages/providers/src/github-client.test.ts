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
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("Authorization")).toBe("Bearer ghp-test-token");
    expect(headers.get("Accept")).toBe("application/vnd.github+json");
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

  it("uses ETag conditional requests and reuses a cached 304 response", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ login: "tester", id: 7 }, 200, { etag: '"user-v1"' }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const client = new GitHubClient("test-token", fetchMock);
    await client.validateToken();
    await expect(client.validateToken()).resolves.toEqual({ login: "tester", id: 7 });
    const headers = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(headers.get("If-None-Match")).toBe('"user-v1"');
  });

  it("creates a private user repository with an initialized default branch", async () => {
    const created = { full_name: "tester/new-repo", default_branch: "main", private: true, archived: false };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ login: "tester", id: 7 }))
      .mockResolvedValueOnce(response(created));
    const client = new GitHubClient("test-token", fetchMock);
    await expect(client.createRepository("tester", "new-repo", "my description", true)).resolves.toEqual(created);
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://api.github.com/user/repos");
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      name: "new-repo", description: "my description", private: true, auto_init: true
    });
  });

  it("creates an organization repository only when the target is an organization", async () => {
    const created = { full_name: "acme/shared", default_branch: "main", private: false, archived: false };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ login: "tester", id: 7 }))
      .mockResolvedValueOnce(response({ login: "acme", type: "Organization" }))
      .mockResolvedValueOnce(response(created));
    const client = new GitHubClient("test-token", fetchMock);
    await expect(client.createRepository("acme", "shared", "", false)).resolves.toEqual(created);
    expect(fetchMock.mock.calls[2]?.[0]).toBe("https://api.github.com/orgs/acme/repos");
  });

  it("falls back to a complete non-recursive tree walk when the recursive tree is truncated", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ object: { sha: "ref-sha" } }))
      .mockResolvedValueOnce(response({ tree: { sha: "commit-tree-sha" } }))
      .mockResolvedValueOnce(response({ sha: "tree-sha", truncated: true, tree: [] }))
      .mockResolvedValueOnce(response({
        sha: "tree-sha", truncated: false,
        tree: [{ path: "readme.md", mode: "100644", type: "blob", sha: "blob-sha", size: 12 }]
      }));
    const client = new GitHubClient("test-token", fetchMock);
    await expect(client.getDefaultBranchTree("owner", "repo", "main"))
      .resolves.toMatchObject({ sha: "tree-sha", entries: [{ path: "readme.md" }] });
  });

  it("preserves nested paths when walking a truncated tree", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ object: { sha: "ref-sha" } }))
      .mockResolvedValueOnce(response({ tree: { sha: "commit-tree-sha" } }))
      .mockResolvedValueOnce(response({ sha: "tree-sha", truncated: true, tree: [] }))
      .mockResolvedValueOnce(response({
        sha: "tree-sha", truncated: false,
        tree: [{ path: "src", mode: "040000", type: "tree", sha: "src-tree" }]
      }))
      .mockResolvedValueOnce(response({
        sha: "src-tree", truncated: false,
        tree: [{ path: "index.ts", mode: "100644", type: "blob", sha: "blob-sha", size: 12 }]
      }));
    const client = new GitHubClient("test-token", fetchMock);
    await expect(client.getDefaultBranchTree("owner", "repo", "main"))
      .resolves.toMatchObject({ entries: [{ path: "src/index.ts" }] });
  });
});
