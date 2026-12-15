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
  entries: GitHubTreeEntry[];
}

interface CachedResponse {
  etag?: string;
  lastModified?: string;
  body: unknown;
}

function readRateLimit(headers: Headers): GitHubRateLimit {
  const number = (name: string): number | undefined => {
    const raw = headers.get(name);
    if (raw === null) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  return {
    limit: number("x-ratelimit-limit"),
    remaining: number("x-ratelimit-remaining"),
    used: number("x-ratelimit-used"),
    resetAt: number("x-ratelimit-reset"),
    resource: headers.get("x-ratelimit-resource") ?? undefined,
    retryAfterSeconds: number("retry-after")
  };
}

export class GitHubClient {
  private readonly cache = new Map<string, CachedResponse>();

  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    if (!token.trim()) throw new Error("GitHub token is required.");
  }

  private async request<T>(url: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/vnd.github+json");
    headers.set("Authorization", `Bearer ${this.token}`);
    headers.set("X-GitHub-Api-Version", "2022-11-28");

    const cached = this.cache.get(url);
    if ((init.method ?? "GET").toUpperCase() === "GET" && cached) {
      if (cached.etag) headers.set("If-None-Match", cached.etag);
      else if (cached.lastModified) headers.set("If-Modified-Since", cached.lastModified);
    }

    const response = await this.fetchImpl(url, { ...init, headers });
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
      throw new GitHubApiError(message, response.status, readRateLimit(response.headers), body);
    }

    if ((init.method ?? "GET").toUpperCase() === "GET") {
      this.cache.set(url, {
        etag: response.headers.get("etag") ?? undefined,
        lastModified: response.headers.get("last-modified") ?? undefined,
        body
      });
    }
    return body as T;
  }

  async validateToken(): Promise<{ login: string; id: number }> {
    return this.request("https://api.github.com/user");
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

    return { sha: tree.sha, entries };
  }
}
