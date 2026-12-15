import { PortableJsonStore } from "./portable-store.js";

export interface StoredApiRateLimitState {
  accountId: number;
  resources: Record<string, { limit?: number; remaining?: number; used?: number; resetAt?: number }>;
  secondaryBlockedUntil?: number;
  lastWriteAt: number;
  updatedAt: number;
}

const SCHEMA_VERSION = 1;

export class GitHubApiStateStore {
  constructor(private readonly store: PortableJsonStore) {}

  async load(): Promise<Record<string, StoredApiRateLimitState>> {
    try {
      const document = await this.store.read<Record<string, StoredApiRateLimitState>>(
        "api/github-rate-limits.json", SCHEMA_VERSION
      );
      if (!document.data || typeof document.data !== "object" || Array.isArray(document.data)) {
        throw new Error("Stored GitHub API rate-limit state has an invalid format.");
      }
      return document.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async save(state: Record<string, StoredApiRateLimitState>): Promise<void> {
    await this.store.write("api/github-rate-limits.json", state, SCHEMA_VERSION);
  }
}
