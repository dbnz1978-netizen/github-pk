import { createHash } from "node:crypto";
import { GitHubApiBudgetBlockedError, sharedGitHubApiDispatcher } from "./github-api-dispatcher.js";
export { sharedGitHubApiDispatcher } from "./github-api-dispatcher.js";

export interface GitHubRateLimit {
  limit?: number;
  remaining?: number;
  used?: number;
  resetAt?: number;
  resource?: string;
  retryAfterSeconds?: number;
}

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly rateLimit: GitHubRateLimit,
    readonly responseBody?: unknown
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

export interface GitHubRepository {
  full_name: string;
  default_branch: string;
  private: boolean;
  archived: boolean;
  permissions?: { pull?: boolean; push?: boolean; admin?: boolean };
}

export interface GitHubTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
}

export interface GitHubTreeSnapshot {
  sha: string;
  commitSha: string;
  entries: GitHubTreeEntry[];
}

export interface GitHubTreeChange {
  path: string;
  mode?: "100644" | "100755";
  type?: "blob";
  sha: string | null;
}

export interface GitHubBlob {
  sha: string;
  size: number;
  encoding: string;
  content: string;
}

interface CachedResponse {
  etag?: string;
  lastModified?: string;
  body: unknown;
}

interface SharedWriteQueue {
  lastWriteAt: number;
  tail: Promise<void>;
}

function readRateLimit(headers: Headers): GitHubRateLimit {
  const number = (name: string): number | undefined => {
    const raw = headers.get(name);
    if (raw === null) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const retryAfterRaw = headers.get("retry-after");
  const retryAfterNumber = retryAfterRaw === null ? undefined : Number(retryAfterRaw);
  const retryAfterSeconds = retryAfterRaw === null ? undefined
    : Number.isFinite(retryAfterNumber)
      ? Math.max(0, retryAfterNumber!)
      : Number.isFinite(Date.parse(retryAfterRaw))
        ? Math.max(0, Math.ceil((Date.parse(retryAfterRaw) - Date.now()) / 1000))
        : undefined;
  return {
    limit: number("x-ratelimit-limit"),
    remaining: number("x-ratelimit-remaining"),
    used: number("x-ratelimit-used"),
    resetAt: number("x-ratelimit-reset"),
    resource: headers.get("x-ratelimit-resource") ?? undefined,
    retryAfterSeconds
  };
}

function isRateLimitResponse(error: GitHubApiError): boolean {
  if (error.status === 429) return true;
  if (error.status !== 403) return false;
  const body = error.responseBody;
  const message = typeof body === "object" && body !== null && "message" in body
    ? String((body as { message: unknown }).message).toLowerCase()
    : "";
  return error.rateLimit.remaining === 0
    || error.rateLimit.retryAfterSeconds !== undefined
    || message.includes("secondary rate limit")
    || message.includes("abuse detection");
}

export class GitHubClient {
  private static readonly tokenAccounts = new Map<string, string>();
  private static readonly sharedWriteQueues = new Map<string, SharedWriteQueue>();
  private readonly cache = new Map<string, CachedResponse>();
  private readonly tokenFingerprint: string;

  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly writeIntervalMs = 1000,
    private readonly sleepImpl: (milliseconds: number) => Promise<void> = milliseconds =>
      new Promise(resolve => setTimeout(resolve, milliseconds))
  ) {
    if (!token.trim()) throw new Error("GitHub token is required.");
    this.tokenFingerprint = createHash("sha256").update(token.trim()).digest("hex");
  }

  private async request<T>(url: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase();
    let retryAttempt = 0;
    while (true) {
      const headers = new Headers(init.headers);
      headers.set("Accept", "application/vnd.github+json");
      headers.set("Authorization", `Bearer ${this.token}`);
      headers.set("X-GitHub-Api-Version", "2022-11-28");

      const cached = this.cache.get(url);
      if (method === "GET" && cached) {
        if (cached.etag) headers.set("If-None-Match", cached.etag);
        else if (cached.lastModified) headers.set("If-Modified-Since", cached.lastModified);
      }

      if (method !== "GET") await this.waitForWriteSlot();
      let response: Response;
      try {
        response = await sharedGitHubApiDispatcher.execute(
          this.tokenFingerprint, method, url,
          () => this.fetchImpl(url, { ...init, headers }),
          this.writeIntervalMs, this.sleepImpl
        );
      } catch (error) {
        if (error instanceof GitHubApiBudgetBlockedError) {
          throw new GitHubApiError(error.message, error.status, error.rateLimit);
        }
        throw error;
      }
      if (response.status === 304) {
        if (!cached) throw new Error("GitHub returned 304 without a cached response.");
        return cached.body as T;
      }

      const text = await response.text();
      let body: unknown;
      try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }

      if (!response.ok) {
        const message =
          typeof body === "object" && body !== null && "message" in body
            ? String((body as { message: unknown }).message)
            : `GitHub API request failed with HTTP ${response.status}`;
        const error = new GitHubApiError(message, response.status, readRateLimit(response.headers), body);
        if (isRateLimitResponse(error)) {
          await sharedGitHubApiDispatcher.recordSecondaryLimit(this.tokenFingerprint, error.rateLimit.retryAfterSeconds);
        }
        const delay = this.getRateLimitRetryDelay(error, retryAttempt);
        if (isRateLimitResponse(error) && delay !== undefined && delay <= 60_000 && retryAttempt < 2) {
          retryAttempt++;
          await this.sleepImpl(delay);
          continue;
        }
        throw error;
      }

      if (method === "GET") {
        this.cache.set(url, {
          etag: response.headers.get("etag") ?? undefined,
          lastModified: response.headers.get("last-modified") ?? undefined,
          body
        });
      }
      return body as T;
    }
  }

  private async waitForWriteSlot(): Promise<void> {
    const queue = this.getSharedWriteQueue();
    let release!: () => void;
    const previous = queue.tail;
    queue.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      const wait = Math.max(0, this.writeIntervalMs - (Date.now() - queue.lastWriteAt));
      if (wait > 0) await this.sleepImpl(wait);
      queue.lastWriteAt = Date.now();
    } finally {
      release();
    }
  }

  private getRateLimitRetryDelay(error: GitHubApiError, retryAttempt: number): number | undefined {
    if (!isRateLimitResponse(error)) return undefined;
    const retryAfterDelay = error.rateLimit.retryAfterSeconds === undefined
      ? undefined : error.rateLimit.retryAfterSeconds * 1000;
    const primaryResetDelay = error.rateLimit.remaining === 0 && error.rateLimit.resetAt !== undefined
      ? Math.max(0, error.rateLimit.resetAt * 1000 - Date.now())
      : undefined;
    if (primaryResetDelay !== undefined) {
      return Math.max(primaryResetDelay, retryAfterDelay ?? 0);
    }
    if (retryAfterDelay !== undefined) return retryAfterDelay;
    const body = error.responseBody;
    const message = typeof body === "object" && body !== null && "message" in body
      ? String((body as { message: unknown }).message).toLowerCase()
      : "";
    if (message.includes("secondary rate limit") || message.includes("abuse detection") || error.status === 429) {
      return 60_000 * (2 ** retryAttempt);
    }
    return undefined;
  }

  async validateToken(): Promise<{ login: string; id: number }> {
    const user = await this.request<{ login: string; id: number }>("https://api.github.com/user");
    await sharedGitHubApiDispatcher.associate(this.tokenFingerprint, user.id);
    return user;
  }

  private associateTokenWithAccount(accountId: number): void {
    const tokenKey = `token:${this.tokenFingerprint}`;
    const accountKey = `account:${accountId}`;
    const previous = GitHubClient.sharedWriteQueues.get(tokenKey);
    let shared = GitHubClient.sharedWriteQueues.get(accountKey);
    if (!shared) {
      shared = { lastWriteAt: 0, tail: Promise.resolve() };
      GitHubClient.sharedWriteQueues.set(accountKey, shared);
    }
    if (previous && previous !== shared) {
      shared.lastWriteAt = Math.max(shared.lastWriteAt, previous.lastWriteAt);
      shared.tail = Promise.all([shared.tail, previous.tail]).then(() => undefined);
    }
    GitHubClient.tokenAccounts.set(this.tokenFingerprint, accountKey);
  }

  private getSharedWriteQueue(): SharedWriteQueue {
    const key = GitHubClient.tokenAccounts.get(this.tokenFingerprint) ?? `token:${this.tokenFingerprint}`;
    let queue = GitHubClient.sharedWriteQueues.get(key);
    if (!queue) {
      queue = { lastWriteAt: 0, tail: Promise.resolve() };
      GitHubClient.sharedWriteQueues.set(key, queue);
    }
    return queue;
  }

  async getRepository(owner: string, repo: string): Promise<GitHubRepository> {
    return this.request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    );
  }

  async createRepository(owner: string, name: string, description: string, isPrivate: boolean): Promise<GitHubRepository> {
    const account = await this.validateToken();
    let endpoint = "https://api.github.com/user/repos";
    if (owner.toLocaleLowerCase("en-US") !== account.login.toLocaleLowerCase("en-US")) {
      const target = await this.request<{ type?: string }>(`https://api.github.com/users/${encodeURIComponent(owner)}`);
      if (target.type !== "Organization") {
        throw new Error("Новый репозиторий можно создать только в своём аккаунте GitHub или в организации.");
      }
      endpoint = `https://api.github.com/orgs/${encodeURIComponent(owner)}/repos`;
    }
    return this.request<GitHubRepository>(endpoint, {
      method: "POST",
      body: JSON.stringify({ name, description: description.trim(), private: isPrivate, auto_init: true })
    });
  }

  async getRawBlobStream(owner: string, repo: string, sha: string): Promise<ReadableStream<Uint8Array>> {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`;
    const headers = new Headers({
      Accept: "application/vnd.github.raw",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": "2022-11-28"
    });
    let retryAttempt = 0;
    while (true) {
      let response: Response;
      try {
        response = await sharedGitHubApiDispatcher.execute(
          this.tokenFingerprint, "GET", url, () => this.fetchImpl(url, { headers }),
          this.writeIntervalMs, this.sleepImpl
        );
      } catch (error) {
        if (error instanceof GitHubApiBudgetBlockedError) {
          throw new GitHubApiError(error.message, error.status, error.rateLimit);
        }
        throw error;
      }
      if (response.ok) {
        if (!response.body) throw new Error("GitHub вернул пустой поток содержимого файла.");
        return response.body;
      }
      const text = await response.text();
      let body: unknown;
      try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
      const message = typeof body === "object" && body !== null && "message" in body
        ? String((body as { message: unknown }).message)
        : `GitHub API request failed with HTTP ${response.status}`;
      const error = new GitHubApiError(message, response.status, readRateLimit(response.headers), body);
      const delay = this.getRateLimitRetryDelay(error, retryAttempt);
      if (isRateLimitResponse(error) && delay !== undefined && delay <= 60_000 && retryAttempt < 2) {
        retryAttempt++;
        await this.sleepImpl(delay);
        continue;
      }
      throw error;
    }
  }

  async createBlobFromStream(
    owner: string,
    repo: string,
    source: AsyncIterable<Uint8Array>
  ): Promise<{ sha: string }> {
    const encoder = new TextEncoder();
    const chunks = base64Chunks(source);
    const iterator = (async function* () {
      yield '{"content":"';
      for await (const chunk of chunks) yield chunk;
      yield '","encoding":"base64"}';
    })();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(next.value));
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel() { await iterator.return(undefined); }
    });
    return this.request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`,
      { method: "POST", body, duplex: "half" } as RequestInit
    );
  }

  async getBlob(owner: string, repo: string, sha: string): Promise<GitHubBlob> {
    return this.request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`
    );
  }

  async createBlob(owner: string, repo: string, base64Content: string): Promise<{ sha: string }> {
    return this.request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`,
      { method: "POST", body: JSON.stringify({ content: base64Content, encoding: "base64" }) }
    );
  }

  async createTree(
    owner: string,
    repo: string,
    baseTreeSha: string,
    changes: readonly GitHubTreeChange[]
  ): Promise<{ sha: string }> {
    if (changes.length === 0) throw new Error("Нельзя публиковать пустое дерево Git.");
    for (const change of changes) validateGitPath(change.path);
    return this.request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`,
      {
        method: "POST",
        body: JSON.stringify({
          base_tree: baseTreeSha,
          tree: changes.map(change => ({
            path: change.path,
            mode: change.mode ?? "100644",
            type: change.type ?? "blob",
            sha: change.sha
          }))
        })
      }
    );
  }

  async createCommit(
    owner: string,
    repo: string,
    message: string,
    treeSha: string,
    parentCommitSha: string
  ): Promise<{ sha: string }> {
    return this.request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`,
      {
        method: "POST",
        body: JSON.stringify({ message, tree: treeSha, parents: [parentCommitSha] })
      }
    );
  }

  async updateBranchRef(owner: string, repo: string, branch: string, commitSha: string): Promise<void> {
    await this.request(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodeURIComponent(branch)}`,
      { method: "PATCH", body: JSON.stringify({ sha: commitSha, force: false }) }
    );
  }

  async publishBatch(
    owner: string,
    repo: string,
    branch: string,
    expectedHeadSha: string,
    baseTreeSha: string,
    changes: readonly GitHubTreeChange[],
    message: string,
    verifyHead = true
  ): Promise<{ commitSha: string; treeSha: string }> {
    if (changes.length === 0) throw new Error("Пакет не содержит изменений.");
    if (verifyHead) {
      const before = await this.getBranchRef(owner, repo, branch);
      if (before.sha !== expectedHeadSha) {
        throw new Error("Ветка GitHub изменилась после построения снимка. Требуется повторная сверка.");
      }
    }
    const tree = await this.createTree(owner, repo, baseTreeSha, changes);
    const commit = await this.createCommit(owner, repo, message, tree.sha, expectedHeadSha);
    // force=false rejects a non-fast-forward update if another client moved the branch.
    await this.updateBranchRef(owner, repo, branch, commit.sha);
    return { commitSha: commit.sha, treeSha: tree.sha };
  }

  async getBranchRef(owner: string, repo: string, branch: string): Promise<{ sha: string }> {
    const result = await this.request<{ object: { sha: string } }>(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`
    );
    return { sha: result.object.sha };
  }

  private async collectTreeRecursively(owner: string, repo: string, rootSha: string): Promise<GitHubTreeEntry[]> {
    const pending: Array<{ sha: string; prefix: string }> = [{ sha: rootSha, prefix: "" }];
    const visited = new Set<string>();
    const files: GitHubTreeEntry[] = [];

    while (pending.length > 0) {
      const current = pending.shift()!;
      const visitKey = `${current.sha}:${current.prefix}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);

      const tree = await this.request<{
        sha: string;
        tree: GitHubTreeEntry[];
        truncated: boolean;
      }>(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${current.sha}`
      );

      if (tree.truncated) {
        throw new Error("GitHub returned a truncated non-recursive tree; a complete snapshot cannot be established.");
      }

      for (const entry of tree.tree) {
        const entryPath = current.prefix ? `${current.prefix}/${entry.path}` : entry.path;
        if (entry.type === "tree") pending.push({ sha: entry.sha, prefix: entryPath });
        else if (entry.type === "blob" || entry.type === "commit") files.push({ ...entry, path: entryPath });
      }
    }
    return files;
  }

  async getDefaultBranchTree(owner: string, repo: string, branch: string): Promise<GitHubTreeSnapshot> {
    const ref = await this.request<{ object: { sha: string } }>(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodeURIComponent(branch)}`
    );
    const commit = await this.request<{ tree: { sha: string } }>(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${ref.object.sha}`
    );
    const tree = await this.request<{ sha: string; tree: GitHubTreeEntry[]; truncated: boolean }>(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${commit.tree.sha}?recursive=1`
    );

    const entries = tree.truncated
      ? await this.collectTreeRecursively(owner, repo, tree.sha)
      : tree.tree.filter(entry => entry.type !== "tree");

    return { sha: tree.sha, commitSha: ref.object.sha, entries };
  }
}

function validateGitPath(value: string): void {
  if (!value || value.startsWith("/") || value.includes("\\")
    || /^[a-z]:/i.test(value) || value.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Git tree содержит небезопасный относительный путь.");
  }
}

async function* base64Chunks(source: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  let carry = Buffer.alloc(0);
  for await (const value of source) {
    const chunk = Buffer.from(value);
    const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const alignedLength = combined.length - (combined.length % 3);
    if (alignedLength > 0) yield combined.subarray(0, alignedLength).toString("base64");
    carry = Buffer.from(combined.subarray(alignedLength));
  }
  if (carry.length > 0) yield carry.toString("base64");
}
