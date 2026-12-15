import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import { PortableJsonStore, PortableTokenStore, ConnectionStore, SettingsStore, MirrorStateStore, SyncQueueStore } from "@github-pk/storage";
import type { AppSettings, ConnectionDraft, ConnectionPresentationChanges } from "@github-pk/shared";
import { ConnectionService } from "./connection-service";
import { SyncPlanningService } from "./sync-planning-service";
import { SyncExecutionService } from "./sync-execution-service";
import { SyncRuntimeCoordinator } from "./sync-runtime-coordinator";
import { GitHubApiStateStore } from "@github-pk/storage";
import { sharedGitHubApiDispatcher } from "@github-pk/providers";

const isDev = !app.isPackaged;
const portableRoot = isDev
  ? path.resolve(__dirname, "../../../../")
  : path.dirname(process.execPath);
const dataRoot = path.join(portableRoot, "data");
const portableStore = new PortableJsonStore(dataRoot);
const tokenStore = new PortableTokenStore(path.join(dataRoot, "tokens"));
const connectionStore = new ConnectionStore(portableStore);
const settingsStore = new SettingsStore(portableStore);
const mirrorStateStore = new MirrorStateStore(portableStore);
const syncQueueStore = new SyncQueueStore(portableStore);
const githubApiStateStore = new GitHubApiStateStore(portableStore);
sharedGitHubApiDispatcher.setPersistence(
  () => githubApiStateStore.load(),
  state => githubApiStateStore.save(state)
);
const connectionService = new ConnectionService(connectionStore, tokenStore);
const syncPlanningService = new SyncPlanningService(
  connectionStore, tokenStore, settingsStore, mirrorStateStore, syncQueueStore
);
const syncExecutionService = new SyncExecutionService(
  connectionStore, tokenStore, settingsStore, mirrorStateStore, syncQueueStore
);
const syncRuntimeCoordinator = new SyncRuntimeCoordinator(
  connectionStore, mirrorStateStore, settingsStore, syncPlanningService, syncExecutionService, syncQueueStore, tokenStore
);

if (!isDev) {
  app.setPath("userData", path.join(dataRoot, "electron"));
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) app.quit();

let mainWindow: BrowserWindow | null = null;
let connectionFormWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let helpWindow: BrowserWindow | null = null;

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 4096) {
    throw new Error(`Некорректное значение поля: ${field}.`);
  }
  return value;
}

function parseDraft(value: unknown): ConnectionDraft {
  if (!value || typeof value !== "object") throw new Error("Некорректные данные подключения.");
  const draft = value as Record<string, unknown>;
  return {
    name: requireString(draft.name, "name"),
    description: typeof draft.description === "string" ? draft.description : "",
    owner: requireString(draft.owner, "owner"),
    repository: requireString(draft.repository, "repository"),
    localPath: requireString(draft.localPath, "localPath"),
    token: requireString(draft.token, "token"),
    createRepository: draft.createRepository === true,
    repositoryDescription: typeof draft.repositoryDescription === "string" ? draft.repositoryDescription : "",
    repositoryPrivate: draft.repositoryPrivate !== false
  };
}

function parsePresentationChanges(value: unknown): ConnectionPresentationChanges {
  if (!value || typeof value !== "object") throw new Error("Некорректные параметры карточки.");
  const input = value as Record<string, unknown>;
  const changes: ConnectionPresentationChanges = {};
  if (input.name !== undefined) {
    if (typeof input.name !== "string" || input.name.length > 120) throw new Error("Некорректное название подключения.");
    changes.name = input.name;
  }
  for (const field of ["hidden", "notificationsEnabled", "collapsed"] as const) {
    if (input[field] !== undefined) {
      if (typeof input[field] !== "boolean") throw new Error(`Некорректное значение поля: ${field}.`);
      changes[field] = input[field] as boolean;
    }
  }
  if (Object.keys(changes).length === 0) throw new Error("Не указаны изменения карточки.");
  return changes;
}

function parsePartialDraft(value: unknown): Partial<ConnectionDraft> {
  if (!value || typeof value !== "object") throw new Error("Некорректные изменения подключения.");
  const input = value as Record<string, unknown>;
  const result: Partial<ConnectionDraft> = {};
  for (const field of ["name", "description", "owner", "repository", "localPath", "token"] as const) {
    if (input[field] !== undefined) {
      if (typeof input[field] !== "string" || input[field].length > 4096) {
        throw new Error(`Некорректное значение поля: ${field}.`);
      }
      result[field] = input[field] as string;
    }
  }
  return result;
}

async function preparePortableFolders(): Promise<void> {
  await portableStore.ensureDirectories();
  await fs.mkdir(path.join(dataRoot, "electron"), { recursive: true });
}

function registerIpc(): void {
  ipcMain.handle("app:get-info", () => ({
    name: "GitHub PK",
    version: app.getVersion(),
    platform: process.platform,
    portableRoot,
    health: "ready" as const
  }));

  ipcMain.handle("app:open-project-repository", async () => {
    await shell.openExternal("https://github.com/dbnz1978-netizen/github-pk");
  });

  ipcMain.handle("connections:list", () => connectionService.list());
  ipcMain.handle("connections:sync-preview", async (_event, id: unknown) => {
    const connectionId = requireString(id, "id");
    if (!(await mirrorStateStore.load(connectionId))) {
      syncPlanningService.invalidateLocalSnapshot(connectionId);
    }
    return syncPlanningService.prepare(connectionId);
  });
  ipcMain.handle("connections:sync-execute", async (_event, id: unknown) => {
    const connectionId = requireString(id, "id");
    try {
      const result = await syncExecutionService.execute(connectionId);
      syncPlanningService.invalidateLocalSnapshot(connectionId);
      mainWindow?.webContents.send("connections:changed");
      return result;
    } catch (error) {
      syncPlanningService.invalidateLocalSnapshot(connectionId);
      throw error;
    }
  });
  ipcMain.handle("connections:set-enabled", async (_event, id: unknown, enabled: unknown) => {
    const connectionId = requireString(id, "id");
    if (typeof enabled !== "boolean") throw new Error("Некорректное состояние переключателя синхронизации.");
    if (enabled && !(await mirrorStateStore.load(connectionId))) {
      throw new Error("Сначала выполните начальную синхронизацию и подтвердите её план. После этого можно включить автоматическую синхронизацию.");
    }
    const result = await connectionService.setEnabled(connectionId, enabled);
    if (enabled) syncPlanningService.invalidateLocalSnapshot(connectionId);
    await syncRuntimeCoordinator.refreshConnections();
    await syncRuntimeCoordinator.restartPolling();
    mainWindow?.webContents.send("connections:changed");
    return result;
  });
  ipcMain.handle("connections:validate-token", (_event, token: unknown) =>
    connectionService.validateToken(requireString(token, "token"))
  );
  ipcMain.handle("connections:add", async (_event, draft: unknown) => {
    const result = await connectionService.add(parseDraft(draft));
    mainWindow?.webContents.send("connections:changed");
    return result;
  });
  ipcMain.handle("connections:update", async (_event, id: unknown, changes: unknown) => {
    const connectionId = requireString(id, "id");
    const before = (await connectionService.list()).find(item => item.id === connectionId);
    let result = await connectionService.update(connectionId, parsePartialDraft(changes));
    if (before && (
      before.localPath !== result.localPath
      || before.owner.toLowerCase() !== result.owner.toLowerCase()
      || before.repository.toLowerCase() !== result.repository.toLowerCase()
      || before.branch.toLowerCase() !== result.branch.toLowerCase()
    )) {
      await mirrorStateStore.delete(connectionId);
      await syncQueueStore.delete(connectionId);
      result = await connectionService.setEnabled(connectionId, false);
    }
    await syncRuntimeCoordinator.refreshConnections();
    mainWindow?.webContents.send("connections:changed");
    return result;
  });
  ipcMain.handle("connections:update-presentation", async (_event, id: unknown, changes: unknown) => {
    const result = await connectionService.updatePresentation(requireString(id, "id"), parsePresentationChanges(changes));
    mainWindow?.webContents.send("connections:changed");
    return result;
  });
  ipcMain.handle("connections:set-all-collapsed", async (_event, collapsed: unknown) => {
    if (typeof collapsed !== "boolean") throw new Error("Некорректное состояние карточек.");
    await connectionService.setAllCollapsed(collapsed);
    mainWindow?.webContents.send("connections:changed");
  });
  ipcMain.handle("connections:reorder", async (_event, ids: unknown) => {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || id.length > 128)) {
      throw new Error("Некорректный порядок карточек.");
    }
    await connectionService.reorder(ids as string[]);
    mainWindow?.webContents.send("connections:changed");
  });
  ipcMain.handle("connections:remove", async (_event, id: unknown) => {
    const connectionId = requireString(id, "id");
    await connectionService.remove(connectionId);
    syncPlanningService.invalidateLocalSnapshot(connectionId);
    await mirrorStateStore.delete(connectionId);
    await syncQueueStore.delete(connectionId);
    await syncRuntimeCoordinator.refreshConnections();
    mainWindow?.webContents.send("connections:changed");
  });
  ipcMain.handle("connections:open-form", (_event, id: unknown) => {
    openConnectionForm(id === undefined ? undefined : requireString(id, "id"));
  });
  ipcMain.handle("connections:choose-folder", async () => {
    const options = {
      title: "Выберите существующую локальную папку",
      properties: ["openDirectory"] as Array<"openDirectory">
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  ipcMain.handle("connections:count-folder-files", (_event, folderPath: unknown) =>
    countFolderFiles(requireString(folderPath, "folderPath"))
  );
  ipcMain.handle("settings:get", () => settingsStore.load());
  ipcMain.handle("settings:save", async (_event, settings: unknown) => {
    if (!settings || typeof settings !== "object") throw new Error("Некорректные настройки.");
    await settingsStore.save(settings as AppSettings);
    await syncRuntimeCoordinator.restartPolling();
    return settingsStore.load();
  });
  ipcMain.handle("settings:open-window", () => openSettingsWindow());
  ipcMain.handle("help:open-window", () => openHelpWindow());
  ipcMain.handle("connections:open-folder", async (_event, id: unknown) => {
    const record = (await connectionService.list()).find(item => item.id === requireString(id, "id"));
    if (!record) throw new Error("Подключение не найдено.");
    const result = await shell.openPath(record.localPath);
    if (result) throw new Error(`Не удалось открыть локальную папку: ${result}`);
  });
  ipcMain.handle("connections:open-github", async (_event, id: unknown) => {
    const record = (await connectionService.list()).find(item => item.id === requireString(id, "id"));
    if (!record) throw new Error("Подключение не найдено.");
    await shell.openExternal(`https://github.com/${encodeURIComponent(record.owner)}/${encodeURIComponent(record.repository)}`);
  });
}



async function countFolderFiles(folderPath: string): Promise<number | null> {
  const rootInfo = await fs.lstat(folderPath).catch(() => null);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) return null;
  const pending = [folderPath];
  let count = 0;
  try {
    while (pending.length > 0) {
      const current = pending.pop()!;
      const directory = await fs.opendir(current);
      for await (const entry of directory) {
        if (entry.isSymbolicLink()) continue;
        const child = path.join(current, entry.name);
        if (entry.isDirectory()) pending.push(child);
        else if (entry.isFile()) count++;
      }
    }
    return count;
  } catch {
    return null;
  }
}



function openHelpWindow(): void {
  if (helpWindow && !helpWindow.isDestroyed()) { helpWindow.focus(); return; }
  helpWindow = new BrowserWindow({
    width: 680, height: 720, minWidth: 520, minHeight: 500,
    show: false, title: "Справка — GitHub PK", parent: mainWindow ?? undefined,
    backgroundColor: "#111318",
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  });
  helpWindow.once("ready-to-show", () => helpWindow?.show());
  helpWindow.on("closed", () => { helpWindow = null; });
  if (isDev) void helpWindow.loadURL("http://127.0.0.1:5173/help.html");
  else void helpWindow.loadFile(path.join(__dirname, "../renderer/help.html"));
}

function openSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 700,
    height: 720,
    minWidth: 560,
    minHeight: 600,
    show: false,
    title: "Настройки — GitHub PK",
    parent: mainWindow ?? undefined,
    backgroundColor: "#111318",
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  settingsWindow.once("ready-to-show", () => settingsWindow?.show());
  settingsWindow.on("closed", () => { settingsWindow = null; });
  if (isDev) void settingsWindow.loadURL("http://127.0.0.1:5173/settings.html");
  else void settingsWindow.loadFile(path.join(__dirname, "../renderer/settings.html"));
}

function openConnectionForm(connectionId?: string): void {
  if (connectionFormWindow && !connectionFormWindow.isDestroyed()) {
    connectionFormWindow.focus();
    return;
  }
  connectionFormWindow = new BrowserWindow({
    width: 650,
    height: 760,
    minWidth: 560,
    minHeight: 620,
    show: false,
    title: connectionId ? "Редактирование подключения — GitHub PK" : "Новое подключение — GitHub PK",
    parent: mainWindow ?? undefined,
    modal: false,
    backgroundColor: "#111318",
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  connectionFormWindow.once("ready-to-show", () => connectionFormWindow?.show());
  connectionFormWindow.on("closed", () => { connectionFormWindow = null; });
  if (isDev) {
    const query = connectionId ? `?edit=${encodeURIComponent(connectionId)}` : "";
    void connectionFormWindow.loadURL(`http://127.0.0.1:5173/connection-form.html${query}`);
  } else {
    void connectionFormWindow.loadFile(path.join(__dirname, "../renderer/connection-form.html"), {
      query: connectionId ? { edit: connectionId } : {}
    });
  }
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 700,
    height: 800,
    minWidth: 500,
    minHeight: 600,
    show: false,
    backgroundColor: "#111318",
    title: "GitHub PK",
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("closed", () => { mainWindow = null; });

  if (isDev) {
    await mainWindow.loadURL("http://127.0.0.1:5173");
    mainWindow.webContents.openDevTools({ mode: "detach" });
  } else {
    await mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  if (!hasLock) return;
  try {
    await preparePortableFolders();
    registerIpc();
    await createWindow();
    syncRuntimeCoordinator.setStatusListener(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("connections:changed");
      }
    });
    await syncRuntimeCoordinator.start();
  } catch (error) {
    console.error("GitHub PK startup failed:", error);
    app.quit();
  }
});

app.on("before-quit", () => { void syncRuntimeCoordinator.stop(); });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
