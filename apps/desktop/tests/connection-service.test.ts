import { describe, expect, it } from "vitest";
import type { ConnectionRecord } from "@github-pk/shared";
import { ConnectionService } from "../src/main/connection-service.js";
import type { ConnectionStore, PortableTokenStore } from "@github-pk/storage";

function makeRecord(id: string, order: number): ConnectionRecord {
  return {
    id, name: `Connection ${id}`, description: "", owner: "owner", repository: `repo-${id}`,
    branch: "main", localPath: `C:/data/${id}`, tokenId: `token-${id}`,
    enabled: false, hidden: false, notificationsEnabled: true, collapsed: true,
    order, runtimeStatus: "disabled"
  };
}

function createService(initial: ConnectionRecord[]) {
  let records = [...initial];
  const store = {
    load: async () => records.map(record => ({ ...record })),
    save: async (next: readonly ConnectionRecord[]) => { records = next.map(record => ({ ...record })); }
  } as unknown as ConnectionStore;
  const service = new ConnectionService(store, {} as PortableTokenStore);
  return { service, getRecords: () => records };
}

describe("connection presentation preferences", () => {
  it("changes card visibility and notification preferences without altering connection settings", async () => {
    const { service, getRecords } = createService([makeRecord("a", 0)]);
    await service.updatePresentation("a", { hidden: true, notificationsEnabled: false });
    const [record] = getRecords();
    expect(record.hidden).toBe(true);
    expect(record.notificationsEnabled).toBe(false);
    expect(record.enabled).toBe(false);
    expect(record.localPath).toBe("C:/data/a");
  });

  it("rejects empty names and keeps existing data", async () => {
    const { service, getRecords } = createService([makeRecord("a", 0)]);
    await expect(service.updatePresentation("a", { name: "   " })).rejects.toThrow("не может быть пустым");
    expect(getRecords()[0].name).toBe("Connection a");
  });

  it("applies bulk collapse state to every card", async () => {
    const { service, getRecords } = createService([makeRecord("a", 0), makeRecord("b", 1)]);
    await service.setAllCollapsed(false);
    expect(getRecords().every(record => record.collapsed === false)).toBe(true);
  });

  it("reorders selected visible cards while preserving unselected card slots", async () => {
    const { service, getRecords } = createService([makeRecord("a", 0), makeRecord("b", 1), makeRecord("c", 2)]);
    await service.reorder(["c", "a"]);
    expect(getRecords().map(record => record.id)).toEqual(["c", "b", "a"]);
    expect(getRecords().map(record => record.order)).toEqual([0, 1, 2]);
  });

  it("rejects duplicate and unknown ids in a reorder request", async () => {
    const { service } = createService([makeRecord("a", 0), makeRecord("b", 1)]);
    await expect(service.reorder(["a", "a"])).rejects.toThrow("повторяющиеся");
    await expect(service.reorder(["missing"])).rejects.toThrow("неизвестное");
  });
});
