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
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    if (!token.trim()) throw new Error("GitHub token is required.");
  }

  private async request<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(url, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...init.headers
      }
    });

    if (response.status === 304) return undefined as T;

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
    if (tree.truncated) {
      throw new Error("GitHub returned a truncated tree; the snapshot is incomplete and must not be used for deletions.");
    }
    return { sha: tree.sha, entries: tree.tree.filter(entry => entry.type === "blob") };
  }
}
