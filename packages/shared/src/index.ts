export type AppHealth = "starting" | "ready" | "degraded";

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  portableRoot: string;
  health: AppHealth;
}

export interface DesktopApi {
  getAppInfo(): Promise<AppInfo>;
  openProjectRepository(): Promise<void>;
}
