import { contextBridge, ipcRenderer } from "electron";
import type { DesktopApi } from "@github-pk/shared";

const api: DesktopApi = {
  getAppInfo: () => ipcRenderer.invoke("app:get-info"),
  openProjectRepository: () => ipcRenderer.invoke("app:open-project-repository")
};

contextBridge.exposeInMainWorld("githubPk", api);
