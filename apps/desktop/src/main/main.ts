import { app, BrowserWindow, ipcMain, shell } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import { PortableJsonStore, PortableTokenStore, ConnectionStore } from "@github-pk/storage";
import type { ConnectionDraft } from "@github-pk/shared";
import { ConnectionService } from "./connection-service";

const isDev = !app.isPackaged;
const portableRoot = isDev
  ? path.resolve(__dirname, "../../../../")
  : path.dirname(process.execPath);
const dataRoot = path.join(portableRoot, "data");
const portableStore = new PortableJsonStore(dataRoot);
const tokenStore = new PortableTokenStore(path.join(dataRoot, "tokens"));
const connectionStore = new ConnectionStore(portableStore);
const connectionService = new ConnectionService(connectionStore, tokenStore);

if (!isDev) {
  app.setPath("userData", path.join(dataRoot, "electron"));
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) app.quit();

let mainWindow: BrowserWindow | null = null;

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
    token: requireString(draft.token, "token")
  };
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
  ipcMain.handle("connections:validate-token", (_event, token: unknown) =>
    connectionService.validateToken(requireString(token, "token"))
  );
  ipcMain.handle("connections:add", (_event, draft: unknown) =>
    connectionService.add(parseDraft(draft))
  );
  ipcMain.handle("connections:update", (_event, id: unknown, changes: unknown) =>
    connectionService.update(requireString(id, "id"), parsePartialDraft(changes))
  );
  ipcMain.handle("connections:remove", (_event, id: unknown) =>
    connectionService.remove(requireString(id, "id"))
  );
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
  try {
    await preparePortableFolders();
    registerIpc();
    await createWindow();
  } catch (error) {
    console.error("GitHub PK startup failed:", error);
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
