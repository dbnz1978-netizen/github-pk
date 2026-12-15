import { contextBridge, ipcRenderer } from "electron";
import type { AppSettings, ConnectionDraft, DesktopApi } from "@github-pk/shared";

const api: DesktopApi = {
  getAppInfo: () => ipcRenderer.invoke("app:get-info"),
  openProjectRepository: () => ipcRenderer.invoke("app:open-project-repository"),
  openPortableFolder: () => ipcRenderer.invoke("app:open-portable-folder"),
  openLogsFolder: () => ipcRenderer.invoke("app:open-logs-folder"),
  runDiagnostics: () => ipcRenderer.invoke("diagnostics:run"),
  exportDiagnostics: () => ipcRenderer.invoke("diagnostics:export"),
  listConnections: () => ipcRenderer.invoke("connections:list"),
  previewSync: connectionId => ipcRenderer.invoke("connections:sync-preview", connectionId),
  executeSync: connectionId => ipcRenderer.invoke("connections:sync-execute", connectionId),
  setConnectionEnabled: (connectionId, enabled) => ipcRenderer.invoke("connections:set-enabled", connectionId, enabled),
  validateToken: (token: string) => ipcRenderer.invoke("connections:validate-token", token),
  addConnection: (draft: ConnectionDraft) => ipcRenderer.invoke("connections:add", draft),
  updateConnection: (id: string, changes: Partial<ConnectionDraft>) =>
    ipcRenderer.invoke("connections:update", id, changes),
  updateConnectionPresentation: (id, changes) => ipcRenderer.invoke("connections:update-presentation", id, changes),
  setAllConnectionsCollapsed: collapsed => ipcRenderer.invoke("connections:set-all-collapsed", collapsed),
  reorderConnections: ids => ipcRenderer.invoke("connections:reorder", ids),
  openConnectionFolder: id => ipcRenderer.invoke("connections:open-folder", id),
  openConnectionGithub: id => ipcRenderer.invoke("connections:open-github", id),
  openHelpWindow: () => ipcRenderer.invoke("help:open-window"),
  removeConnection: (id: string) => ipcRenderer.invoke("connections:remove", id),
  openConnectionForm: (id?: string) => ipcRenderer.invoke("connections:open-form", id),
  chooseLocalFolder: () => ipcRenderer.invoke("connections:choose-folder"),
  countFolderFiles: (folderPath: string) => ipcRenderer.invoke("connections:count-folder-files", folderPath),
  onConnectionsChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on("connections:changed", listener);
    return () => ipcRenderer.removeListener("connections:changed", listener);
  },
  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke("settings:save", settings),
  openSettingsWindow: () => ipcRenderer.invoke("settings:open-window")
};

contextBridge.exposeInMainWorld("githubPk", api);
