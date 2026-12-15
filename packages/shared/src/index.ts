export type AppHealth = "starting" | "ready" | "degraded";

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  portableRoot: string;
  health: AppHealth;
}

export interface ConnectionDraft {
  name: string;
  description?: string;
  owner: string;
  repository: string;
  localPath: string;
  token: string;
  createRepository?: boolean;
  repositoryDescription?: string;
  repositoryPrivate?: boolean;
}

export interface ConnectionPresentationChanges {
  name?: string;
  hidden?: boolean;
  notificationsEnabled?: boolean;
  collapsed?: boolean;
}

export interface SyncPlanPreview {
  connectionId: string;
  connectionName: string;
  firstSync: boolean;
  localFileCount: number;
  remoteFileCount: number;
  upload: number;
  replaceRemote: number;
  download: number;
  deleteLocal: number;
  deleteRemote: number;
  metadataOnly: number;
  conflicts: number;
  queueCount: number;
  issues: Array<{ side: "local" | "remote"; path: string; message: string }>;
  remoteHeadSha: string;
  remoteTreeSha: string;
}

export interface SyncExecutionResult {
  connectionId: string;
  completed: number;
  remaining: number;
  commitCount: number;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
}

export type DiagnosticsStatus = "success" | "warning" | "error";

export interface DiagnosticsCheck {
  id: string;
  title: string;
  status: DiagnosticsStatus;
  message: string;
  recommendation?: string;
}

export interface DiagnosticsSummary {
  success: number;
  warning: number;
  error: number;
}

export interface DiagnosticsReport {
  generatedAt: string;
  appVersion: string;
  summary: DiagnosticsSummary;
  checks: DiagnosticsCheck[];
}

export interface DesktopApi {
  getAppInfo(): Promise<AppInfo>;
  openProjectRepository(): Promise<void>;
  openPortableFolder(): Promise<void>;
  openLogsFolder(): Promise<void>;
  runDiagnostics(): Promise<DiagnosticsReport>;
  exportDiagnostics(): Promise<boolean>;
  listConnections(): Promise<ConnectionRecord[]>;
  previewSync(connectionId: string): Promise<SyncPlanPreview>;
  executeSync(connectionId: string): Promise<SyncExecutionResult>;
  setConnectionEnabled(connectionId: string, enabled: boolean): Promise<ConnectionRecord>;
  validateToken(token: string): Promise<{ login: string; id: number }>;
  addConnection(draft: ConnectionDraft): Promise<ConnectionRecord>;
  updateConnection(id: string, changes: Partial<ConnectionDraft>): Promise<ConnectionRecord>;
  updateConnectionPresentation(id: string, changes: ConnectionPresentationChanges): Promise<ConnectionRecord>;
  setAllConnectionsCollapsed(collapsed: boolean): Promise<void>;
  reorderConnections(ids: string[]): Promise<void>;
  openConnectionFolder(id: string): Promise<void>;
  openConnectionGithub(id: string): Promise<void>;
  openHelpWindow(): Promise<void>;
  removeConnection(id: string): Promise<void>;
  openConnectionForm(id?: string): Promise<void>;
  chooseLocalFolder(): Promise<string | null>;
  countFolderFiles(folderPath: string): Promise<number | null>;
  onConnectionsChanged(callback: () => void): () => void;
  getSettings(): Promise<AppSettings>;
  saveSettings(settings: AppSettings): Promise<AppSettings>;
  openSettingsWindow(): Promise<void>;
}

export type ConnectionRuntimeStatus =
  | "starting" | "working" | "paused" | "error" | "disabled" | "folder-unavailable";

export interface ConnectionRecord {
  id: string;
  name: string;
  description: string;
  owner: string;
  repository: string;
  branch: string;
  localPath: string;
  tokenId: string;
  enabled: boolean;
  hidden: boolean;
  notificationsEnabled: boolean;
  collapsed: boolean;
  order: number;
  runtimeStatus: ConnectionRuntimeStatus;
}

export interface AppSettings {
  schemaVersion: number;
  githubPollIntervalSeconds: 5 | 10 | 15 | 30;
  speechNotificationsEnabled: boolean;
  windowsNotificationsEnabled: boolean;
  doNotDisturb: boolean;
  launchAtWindowsStartup: boolean;
  minimizeToTray: boolean;
  excludedExtensions: string[];
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  schemaVersion: 1,
  githubPollIntervalSeconds: 30,
  speechNotificationsEnabled: false,
  windowsNotificationsEnabled: true,
  doNotDisturb: false,
  launchAtWindowsStartup: false,
  minimizeToTray: false,
  excludedExtensions: [
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".svg",
    ".mp4", ".avi", ".mkv", ".mov", ".wmv", ".webm",
    ".mp3", ".wav", ".flac", ".aac", ".ogg",
    ".zip", ".rar", ".7z", ".iso"
  ]
};
