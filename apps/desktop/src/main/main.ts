import { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell, Tray } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import { PortableJsonStore, PortableTokenStore, ConnectionStore, SettingsStore, MirrorStateStore, SyncQueueStore, WindowStateStore, PortableLog } from "@github-pk/storage";
import type { AppSettings, ConnectionDraft, ConnectionPresentationChanges, DiagnosticsReport } from "@github-pk/shared";
import { ConnectionService } from "./connection-service";
import { SyncPlanningService } from "./sync-planning-service";
import { SyncExecutionService } from "./sync-execution-service";
import { SyncRuntimeCoordinator } from "./sync-runtime-coordinator";
import { GitHubApiStateStore } from "@github-pk/storage";
import { sharedGitHubApiDispatcher } from "@github-pk/providers";
import { buildTrayMenuTemplate } from "./tray-menu";
import { resolveWindowPlacement } from "./window-placement";
import { DiagnosticsService, writeDiagnosticsReport } from "./diagnostics-service";

const isDev = !app.isPackaged;
const portableRoot = isDev
  ? path.resolve(__dirname, "../../../../")
  : path.dirname(process.execPath);
const dataRoot = path.join(portableRoot, "data");
const assetsRoot = isDev
  ? path.resolve(__dirname, "../../assets")
  : path.join(process.resourcesPath, "assets");
const appIconPath = path.join(assetsRoot, "icon.ico");
const trayIconPath = path.join(assetsRoot, "tray.ico");
const portableStore = new PortableJsonStore(dataRoot);
const tokenStore = new PortableTokenStore(path.join(dataRoot, "tokens"));
const connectionStore = new ConnectionStore(portableStore);
const settingsStore = new SettingsStore(portableStore);
const mirrorStateStore = new MirrorStateStore(portableStore);
const syncQueueStore = new SyncQueueStore(portableStore);
const windowStateStore = new WindowStateStore(portableStore);
const logger = new PortableLog(path.join(dataRoot, "logs"));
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
let tray: Tray | null = null;
let currentSettings: AppSettings | null = null;
let quitting = false;
let shutdownComplete = false;
let quitPromise: Promise<void> | null = null;
let closePromptOpen = false;
let windowStateTimer: NodeJS.Timeout | undefined;
let secondInstanceDialogOpen = false;
let logPruneTimer: NodeJS.Timeout | undefined;
let diagnosticsService: DiagnosticsService | undefined;
let lastDiagnosticsReport: DiagnosticsReport | null = null;

async function saveWindowStateNow(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (windowStateTimer) {
    clearTimeout(windowStateTimer);
    windowStateTimer = undefined;
  }
  try {
    await windowStateStore.save({
      ...mainWindow.getNormalBounds(),
      maximized: mainWindow.isMaximized()
    });
  } catch (error) {
    console.error("Не удалось сохранить состояние окна:", error);
  }
}

function scheduleWindowStateSave(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => {
    windowStateTimer = undefined;
    void saveWindowStateNow();
  }, 400);
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray(): void {
  if (tray) return;
  try {
    const nextTray = new Tray(trayIconPath);
    nextTray.setToolTip("GitHub PK");
    nextTray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(
      () => showMainWindow(),
      () => { void requestQuit(); }
    )));
    nextTray.on("click", () => showMainWindow());
    nextTray.on("double-click", () => showMainWindow());
    tray = nextTray;
  } catch (error) {
    console.error("Не удалось создать значок в системном трее:", error);
  }
}

function destroyTray(): void {
  if (!tray) return;
  tray.destroy();
  tray = null;
}

function applyMinimizeToTray(enabled: boolean, showHiddenWindow: boolean): void {
  if (enabled) {
    createTray();
    return;
  }
  const wasHidden = showHiddenWindow && mainWindow !== null && !mainWindow.isDestroyed() && !mainWindow.isVisible();
  destroyTray();
  if (wasHidden) showMainWindow();
}

function applyLoginItem(enabled: boolean): void {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: [] });
}

async function confirmMainWindowClose(): Promise<void> {
  if (closePromptOpen) return;
  closePromptOpen = true;
  try {
    const options = {
      type: "question" as const,
      title: "GitHub PK",
      message: "Закрыть GitHub PK?",
      detail: "Текущая передача данных будет безопасно завершена, после чего синхронизация остановится.",
      buttons: ["Закрыть", "Отмена"],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    };
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showMessageBox(mainWindow, options)
      : await dialog.showMessageBox(options);
    if (result.response === 0) void requestQuit();
  } finally {
    closePromptOpen = false;
  }
}

function requestQuit(): Promise<void> {
  if (quitPromise) return quitPromise;
  quitting = true;
  quitPromise = (async () => {
    try {
      syncExecutionService.requestStop();
      await syncRuntimeCoordinator.stopAndWait();
      await syncExecutionService.waitForIdle();
    } catch (error) {
      console.error("Ошибка при завершении работы:", error);
    } finally {
      await saveWindowStateNow();
      if (logPruneTimer) {
        clearInterval(logPruneTimer);
        logPruneTimer = undefined;
      }
      shutdownComplete = true;
      destroyTray();
      app.quit();
    }
  })();
  return quitPromise;
}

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
  await logger.prune();
}

async function openFolder(target: string): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  const result = await shell.openPath(target);
  if (result) throw new Error(`Не удалось открыть папку: ${result}`);
}

function localDateStamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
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
  ipcMain.handle("app:open-portable-folder", () => openFolder(portableRoot));
  ipcMain.handle("app:open-logs-folder", () => openFolder(path.join(dataRoot, "logs")));
  ipcMain.handle("diagnostics:run", async () => {
    if (!diagnosticsService) throw new Error("Сервис диагностики ещё не готов.");
    const report = await diagnosticsService.run();
    lastDiagnosticsReport = report;
    void logger.write("info", "diagnostics.completed", {
      success: report.summary.success, warning: report.summary.warning, error: report.summary.error
    });
    return report;
  });
  ipcMain.handle("diagnostics:export", async () => {
    if (!diagnosticsService) throw new Error("Сервис диагностики ещё не готов.");
    const report = lastDiagnosticsReport ?? await diagnosticsService.run();
    lastDiagnosticsReport = report;
    const options = {
      title: "Экспорт диагностического отчёта",
      defaultPath: path.join(
        portableRoot, `GitHub-PK-Diagnostics-${localDateStamp(new Date())}.txt`
      ),
      filters: [{ name: "Текстовый файл", extensions: ["txt"] }]
    };
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showSaveDialog(mainWindow, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return false;
    const target = result.filePath.toLowerCase().endsWith(".txt")
      ? result.filePath : `${result.filePath}.txt`;
    await writeDiagnosticsReport(target, report);
    void logger.write("info", "diagnostics.exported", { checks: report.checks.length });
    return true;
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
      void logger.write("info", "sync.completed", {
        connectionId, completed: result.completed, remaining: result.remaining,
        commitCount: result.commitCount, uploaded: result.uploaded, downloaded: result.downloaded,
        deletedLocal: result.deletedLocal, deletedRemote: result.deletedRemote
      });
      syncPlanningService.invalidateLocalSnapshot(connectionId);
      mainWindow?.webContents.send("connections:changed");
      return result;
    } catch (error) {
      void logger.write("error", "sync.failed", { connectionId, source: "manual", error });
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
  ipcMain.handle("connections:validate-token", async (_event, token: unknown) => {
    try {
      return await connectionService.validateToken(requireString(token, "token"));
    } catch (error) {
      void logger.write("error", "token.validation_failed", { error });
      throw error;
    }
  });
  ipcMain.handle("connections:add", async (_event, draft: unknown) => {
    const result = await connectionService.add(parseDraft(draft));
    void logger.write("info", "connection.added", {
      connectionId: result.id, name: result.name,
      repository: `${result.owner}/${result.repository}`, branch: result.branch
    });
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
    void logger.write("info", "connection.updated", {
      connectionId: result.id, name: result.name,
      repository: `${result.owner}/${result.repository}`, branch: result.branch
    });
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
    void logger.write("info", "connection.removed", { connectionId });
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
    const saved = await settingsStore.load();
    currentSettings = saved;
    applyMinimizeToTray(saved.minimizeToTray, true);
    applyLoginItem(saved.launchAtWindowsStartup);
    void logger.write("info", "settings.saved", {
      githubPollIntervalSeconds: saved.githubPollIntervalSeconds,
      speechNotificationsEnabled: saved.speechNotificationsEnabled,
      windowsNotificationsEnabled: saved.windowsNotificationsEnabled,
      doNotDisturb: saved.doNotDisturb,
      launchAtWindowsStartup: saved.launchAtWindowsStartup,
      minimizeToTray: saved.minimizeToTray
    });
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
    icon: appIconPath,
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
    icon: appIconPath,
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
    icon: appIconPath,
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
  const primaryDisplay = screen.getPrimaryDisplay();
  const savedState = await windowStateStore.load().catch(error => {
    console.error("Не удалось прочитать состояние окна:", error);
    return null;
  });
  const placement = resolveWindowPlacement(
    savedState,
    screen.getAllDisplays().map(display => ({
      workArea: display.workArea,
      primary: display.id === primaryDisplay.id
    }))
  );
  mainWindow = new BrowserWindow({
    x: placement.bounds.x,
    y: placement.bounds.y,
    width: placement.bounds.width,
    height: placement.bounds.height,
    minWidth: 500,
    minHeight: 600,
    show: false,
    icon: appIconPath,
    backgroundColor: "#111318",
    title: "GitHub PK",
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once("ready-to-show", () => {
    if (placement.maximized) mainWindow?.maximize();
    mainWindow?.show();
  });
  mainWindow.on("close", event => {
    if (quitting) return;
    event.preventDefault();
    scheduleWindowStateSave();
    if (currentSettings?.minimizeToTray && tray) {
      mainWindow?.hide();
      return;
    }
    void confirmMainWindowClose();
  });
  mainWindow.on("move", () => scheduleWindowStateSave());
  mainWindow.on("resize", () => scheduleWindowStateSave());
  mainWindow.on("maximize", () => scheduleWindowStateSave());
  mainWindow.on("unmaximize", () => scheduleWindowStateSave());
  mainWindow.on("closed", () => { mainWindow = null; });

  if (isDev) {
    await mainWindow.loadURL("http://127.0.0.1:5173");
    mainWindow.webContents.openDevTools({ mode: "detach" });
  } else {
    await mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
}

app.on("second-instance", () => {
  showMainWindow();
  if (!mainWindow || mainWindow.isDestroyed() || secondInstanceDialogOpen) return;
  secondInstanceDialogOpen = true;
  void dialog.showMessageBox(mainWindow, {
    type: "info",
    title: "GitHub PK",
    message: "GitHub PK уже открыт.",
    detail: "Приложение уже запущено. Синхронизация продолжается в существующем окне.",
    buttons: ["ОК"],
    defaultId: 0,
    noLink: true
  }).finally(() => { secondInstanceDialogOpen = false; });
});

app.whenReady().then(async () => {
  if (!hasLock) return;
  try {
    await preparePortableFolders();
    diagnosticsService = new DiagnosticsService({
      dataRoot, appVersion: app.getVersion(), settingsStore, connectionStore, tokenStore
    });
    registerIpc();
    const settings = await settingsStore.load();
    currentSettings = settings;
    await createWindow();
    syncRuntimeCoordinator.setStatusListener(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("connections:changed");
      }
    });
    syncRuntimeCoordinator.setErrorListener((connectionId, error) => {
      void logger.write("error", "sync.failed", { connectionId, source: "background", error });
    });
    applyMinimizeToTray(settings.minimizeToTray, false);
    applyLoginItem(settings.launchAtWindowsStartup);
    await syncRuntimeCoordinator.start();
    await logger.write("info", "app.started", {
      version: app.getVersion(), platform: process.platform, packaged: app.isPackaged
    });
    logPruneTimer = setInterval(() => { void logger.prune(); }, 15 * 60 * 1000);
  } catch (error) {
    await logger.write("error", "app.startup_failed", { error });
    console.error("GitHub PK startup failed:", error);
    app.quit();
  }
});

app.on("before-quit", event => {
  if (!shutdownComplete) {
    event.preventDefault();
    void requestQuit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
