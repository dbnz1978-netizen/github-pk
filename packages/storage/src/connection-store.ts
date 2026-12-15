import type { ConnectionRecord } from "@github-pk/shared";
import { PortableJsonStore } from "./portable-store.js";

const CONNECTIONS_SCHEMA_VERSION = 1;

export class ConnectionStore {
  constructor(private readonly store: PortableJsonStore) {}

  async load(): Promise<ConnectionRecord[]> {
    try {
      const document = await this.store.read<ConnectionRecord[]>(
        "settings/connections.json", CONNECTIONS_SCHEMA_VERSION
      );
      if (!Array.isArray(document.data)) throw new Error("Connections data is not an array.");
      return document.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async save(connections: readonly ConnectionRecord[]): Promise<void> {
    await this.store.write(
      "settings/connections.json", [...connections], CONNECTIONS_SCHEMA_VERSION
    );
  }
}
