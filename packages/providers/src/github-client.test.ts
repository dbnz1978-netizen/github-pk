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
    const client = new GitHubClient("isolated-test-token-1", fetchMock);
    await client.validateToken();
    await expect(client.validateToken()).resolves.toEqual({ login: "tester", id: 7 });
    const headers = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(headers.get("If-None-Match")).toBe('"user-v1"');
  });

  it("shares the write queue across different PATs validated for the same account", async () => {
    const fetchOne = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ login: "shared-user", id: 987654 }))
      .mockResolvedValueOnce(response({ sha: "blob-one" }));
    const fetchTwo = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ login: "shared-user", id: 987654 }))
      .mockResolvedValueOnce(response({ sha: "blob-two" }));
    const sleepOne = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);
    const sleepTwo = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);
    const first = new GitHubClient("pat-account-one", fetchOne, 1000, sleepOne);
    const second = new GitHubClient("pat-account-two", fetchTwo, 1000, sleepTwo);

    await Promise.all([first.validateToken(), second.validateToken()]);
    await Promise.all([
      first.createBlob("owner", "repo", "YQ=="),
      second.createBlob("owner", "repo", "Yg==")
    ]);

    expect(fetchOne).toHaveBeenCalledTimes(2);
    expect(fetchTwo).toHaveBeenCalledTimes(2);
    expect(sleepOne.mock.calls.length + sleepTwo.mock.calls.length).toBe(1);
    expect([...sleepOne.mock.calls, ...sleepTwo.mock.calls][0]?.[0]).toBe(1000);
  });

  it("creates a private user repository with an initialized default branch", async () => {
    const created = { full_name: "tester/new-repo", default_branch: "main", private: true, archived: false };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ login: "tester", id: 7 }))
      .mockResolvedValueOnce(response(created));
    const client = new GitHubClient("isolated-test-token-2", fetchMock);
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
    const client = new GitHubClient("isolated-test-token-3", fetchMock);
    await expect(client.createRepository("acme", "shared", "", false)).resolves.toEqual(created);
    expect(fetchMock.mock.calls[2]?.[0]).toBe("https://api.github.com/orgs/acme/repos");
  });

  it("streams base64 JSON to GitHub without buffering the complete file", async () => {
    let requestBody = "";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = init?.body as ReadableStream<Uint8Array>;
      const reader = body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        requestBody += decoder.decode(next.value, { stream: true });
      }
      requestBody += decoder.decode();
      return response({ sha: "streamed-blob-sha" });
    });
    async function* source() {
      yield new Uint8Array([97]);
      yield new Uint8Array([98, 99]);
      yield new Uint8Array([100, 101, 102, 103]);
    }
    const client = new GitHubClient("isolated-test-token-4", fetchMock, 0);
    await expect(client.createBlobFromStream("owner", "repo", source())).resolves.toEqual({ sha: "streamed-blob-sha" });
    expect(JSON.parse(requestBody)).toEqual({ content: Buffer.from("abcdefg").toString("base64"), encoding: "base64" });
  });

  it("spaces GitHub write requests by the configured minimum interval", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => response({ sha: "blob-sha" }));
    const sleepMock = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);
    const client = new GitHubClient("spacing-test-token", fetchMock, 1000, sleepMock);
    await client.createBlob("owner", "repo", "YQ==");
    await client.createBlob("owner", "repo", "Yg==");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledTimes(1);
    expect(sleepMock.mock.calls[0]?.[0]).toBeGreaterThan(0);
  });

  it("publishes one batch as a non-forced Git commit and checks branch head twice", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ object: { sha: "head-sha" } }))
      .mockResolvedValueOnce(response({ sha: "tree-new" }))
      .mockResolvedValueOnce(response({ sha: "commit-new" }))
      .mockResolvedValueOnce(response({ ref: "refs/heads/main" }));
    const client = new GitHubClient("isolated-test-token-5", fetchMock, 0);
    await expect(client.publishBatch("owner", "repo", "main", "head-sha", "tree-old", [
      { path: "docs/readme.md", sha: "blob-new" },
      { path: "obsolete.txt", sha: null }
    ], "GitHub PK: synchronize files")).resolves.toEqual({ commitSha: "commit-new", treeSha: "tree-new" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).tree).toEqual([
      { path: "docs/readme.md", mode: "100644", type: "blob", sha: "blob-new" },
      { path: "obsolete.txt", mode: "100644", type: "blob", sha: null }
    ]);
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe("PATCH");
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({ sha: "commit-new", force: false });
  });

  it("refuses to publish if the branch changed since the snapshot", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ object: { sha: "new-head" } }));
    const client = new GitHubClient("isolated-test-token-6", fetchMock, 0);
    await expect(client.publishBatch("owner", "repo", "main", "old-head", "tree-old", [
      { path: "file.txt", sha: "blob" }
    ], "sync")).rejects.toThrow("изменилась");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("honors Retry-After and retries a rate-limited request a bounded number of times", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ message: "secondary rate limit" }, 429, { "retry-after": "2" }))
      .mockResolvedValueOnce(response({ sha: "created-blob" }));
    const sleepMock = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);
    const client = new GitHubClient("isolated-test-token-7", fetchMock, 0, sleepMock);
    await expect(client.createBlob("owner", "repo", "YQ==")).resolves.toEqual({ sha: "created-blob" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledWith(2000);
  });

  it("waits at least one minute for a secondary limit without retry guidance", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ message: "You have exceeded a secondary rate limit." }, 403))
      .mockResolvedValueOnce(response({ login: "tester", id: 7 }));
    const sleepMock = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);
    const client = new GitHubClient("isolated-test-token-8", fetchMock, 0, sleepMock);
    await expect(client.validateToken()).resolves.toEqual({ login: "tester", id: 7 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledWith(60_000);
  });

  it("does not block through a long primary quota reset and exposes reset metadata", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(
      { message: "API rate limit exceeded" }, 403,
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" }
    ));
    const sleepMock = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);
    const client = new GitHubClient("isolated-test-token-9", fetchMock, 0, sleepMock);
    await expect(client.validateToken()).rejects.toMatchObject({
      status: 403,
      rateLimit: { remaining: 0, resetAt: 1900000000 }
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it("rejects unsafe Git tree paths before making a network request", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new GitHubClient("isolated-test-token-10", fetchMock, 0);
    await expect(client.createTree("owner", "repo", "base", [{ path: "../escape", sha: null }]))
      .rejects.toThrow("небезопасный");
    expect(fetchMock).not.toHaveBeenCalled();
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
    const client = new GitHubClient("isolated-test-token-11", fetchMock);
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
    const client = new GitHubClient("isolated-test-token-12", fetchMock);
    await expect(client.getDefaultBranchTree("owner", "repo", "main"))
      .resolves.toMatchObject({ entries: [{ path: "src/index.ts" }] });
  });
});
