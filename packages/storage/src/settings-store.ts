import type { AppSettings } from "@github-pk/shared";
import { DEFAULT_APP_SETTINGS } from "@github-pk/shared";
import { PortableJsonStore } from "./portable-store.js";

const SETTINGS_SCHEMA_VERSION = 1;
const ALLOWED_INTERVALS = new Set([5, 10, 15, 30]);

export class SettingsStore {
  constructor(private readonly store: PortableJsonStore) {}

  async load(): Promise<AppSettings> {
    try {
      const document = await this.store.read<AppSettings>(
        "settings/app-settings.json", SETTINGS_SCHEMA_VERSION
      );
      return validateSettings(document.data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ...DEFAULT_APP_SETTINGS, excludedExtensions: [...DEFAULT_APP_SETTINGS.excludedExtensions] };
      }
      throw error;
    }
  }

  async save(settings: AppSettings): Promise<void> {
    const validated = validateSettings(settings);
    await this.store.write("settings/app-settings.json", validated, SETTINGS_SCHEMA_VERSION);
  }
}

export function validateSettings(value: AppSettings): AppSettings {
  if (!value || typeof value !== "object") throw new Error("Настройки имеют неверный формат.");
  if (value.schemaVersion !== SETTINGS_SCHEMA_VERSION) throw new Error("Версия схемы настроек не поддерживается.");
  if (!ALLOWED_INTERVALS.has(value.githubPollIntervalSeconds)) {
    throw new Error("Интервал проверки GitHub должен быть 5, 10, 15 или 30 секунд.");
  }
  for (const key of [
    "speechNotificationsEnabled", "windowsNotificationsEnabled", "doNotDisturb",
    "launchAtWindowsStartup", "minimizeToTray"
  ] as const) {
    if (typeof value[key] !== "boolean") throw new Error(`Параметр ${key} должен быть логическим значением.`);
  }
  if (!Array.isArray(value.excludedExtensions) || value.excludedExtensions.some(
    extension => typeof extension !== "string" || !/^\.[a-z0-9]{1,12}$/i.test(extension)
  )) {
    throw new Error("Список исключений расширений имеет неверный формат.");
  }
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    githubPollIntervalSeconds: value.githubPollIntervalSeconds,
    speechNotificationsEnabled: value.speechNotificationsEnabled,
    windowsNotificationsEnabled: value.windowsNotificationsEnabled,
    doNotDisturb: value.doNotDisturb,
    launchAtWindowsStartup: value.launchAtWindowsStartup,
    minimizeToTray: value.minimizeToTray,
    excludedExtensions: [...new Set(value.excludedExtensions.map(extension => extension.toLowerCase()))]
  };
}
