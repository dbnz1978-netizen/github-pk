import { app, BrowserWindow, ipcMain, shell } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { AppInfo } from "@github-pk/shared";

const isDev = !app.isPackaged;
const portableRoot = isDev
  ? path.resolve(__dirname, "../../../../")
  : path.dirname(process.execPath);
const dataRoot = path.join(portableRoot, "data");

if (!isDev) {
  app.setPath("userData", path.join(dataRoot, "electron"));
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) app.quit();

let mainWindow: BrowserWindow | null = null;

async function preparePortableFolders(): Promise<void> {
  for (const folder of ["tokens", "connections", "settings", "logs", "updates"]) {
    await fs.mkdir(path.join(dataRoot, folder), { recursive: true });
  }
}

function registerIpc(): void {
  ipcMain.handle("app:get-info", (): AppInfo => ({
    name: "GitHub PK",
    version: app.getVersion(),
    platform: process.platform,
    portableRoot,
    health: "ready"
  }));

  ipcMain.handle("app:open-project-repository", async () => {
    await shell.openExternal("https://github.com/dbnz1978-netizen/github-pk");
  });
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 860,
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
