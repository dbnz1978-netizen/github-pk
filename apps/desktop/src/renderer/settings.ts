import "./styles.css";
import type { AppSettings, DesktopApi, DiagnosticsReport } from "@github-pk/shared";

declare global { interface Window { githubPk: DesktopApi; } }

const form = document.querySelector<HTMLFormElement>("#settings-form")!;
const speech = document.querySelector<HTMLInputElement>("#speech")!;
const windowsNotifications = document.querySelector<HTMLInputElement>("#windows-notifications")!;
const startup = document.querySelector<HTMLInputElement>("#startup")!;
const tray = document.querySelector<HTMLInputElement>("#tray")!;
const interval = document.querySelector<HTMLSelectElement>("#interval")!;
const extensions = document.querySelector<HTMLTextAreaElement>("#extensions")!;
const dndButton = document.querySelector<HTMLButtonElement>("#dnd")!;
const runDiagnosticsButton = document.querySelector<HTMLButtonElement>("#run-diagnostics")!;
const exportDiagnosticsButton = document.querySelector<HTMLButtonElement>("#export-diagnostics")!;
const diagnosticsState = document.querySelector<HTMLElement>("#diagnostics-state")!;
const diagnosticsReport = document.querySelector<HTMLElement>("#diagnostics-report")!;
const error = document.querySelector<HTMLElement>("#settings-error")!;
const saveButton = document.querySelector<HTMLButtonElement>("#save")!;
let currentSettings: AppSettings | null = null;

function showError(message: string): void {
  error.textContent = message;
  error.hidden = false;
}
function clearError(): void { error.textContent = ""; error.hidden = true; }

const diagnosticsLabels = {
  success: "Успешно",
  warning: "Предупреждение",
  error: "Ошибка"
} as const;

function renderDiagnostics(report: DiagnosticsReport): void {
  const summary = document.createElement("p");
  summary.className = "diagnostics-summary";
  summary.textContent = `Успешно: ${report.summary.success} · Предупреждений: ${report.summary.warning} · Ошибок: ${report.summary.error}`;
  const items = report.checks.map(check => {
    const element = document.createElement("article");
    element.className = `diagnostic-check ${check.status}`;
    const header = document.createElement("h3");
    const title = document.createElement("span");
    title.textContent = check.title;
    const status = document.createElement("span");
    status.className = `diagnostic-status ${check.status}`;
    status.textContent = diagnosticsLabels[check.status];
    header.append(title, status);
    const message = document.createElement("p");
    message.textContent = check.message;
    element.append(header, message);
    if (check.recommendation) {
      const recommendation = document.createElement("p");
      recommendation.textContent = `Рекомендация: ${check.recommendation}`;
      element.append(recommendation);
    }
    return element;
  });
  diagnosticsReport.replaceChildren(summary, ...items);
  diagnosticsReport.hidden = false;
  exportDiagnosticsButton.disabled = false;
}

function render(settings: AppSettings): void {
  currentSettings = { ...settings, excludedExtensions: [...settings.excludedExtensions] };
  speech.checked = settings.speechNotificationsEnabled;
  windowsNotifications.checked = settings.windowsNotificationsEnabled;
  startup.checked = settings.launchAtWindowsStartup;
  tray.checked = settings.minimizeToTray;
  interval.value = String(settings.githubPollIntervalSeconds);
  extensions.value = settings.excludedExtensions.join(", ");
  dndButton.textContent = settings.doNotDisturb ? "Включён" : "Выключен";
  dndButton.classList.toggle("active-toggle", settings.doNotDisturb);
}

dndButton.addEventListener("click", () => {
  if (!currentSettings) return;
  currentSettings.doNotDisturb = !currentSettings.doNotDisturb;
  dndButton.textContent = currentSettings.doNotDisturb ? "Включён" : "Выключен";
  dndButton.classList.toggle("active-toggle", currentSettings.doNotDisturb);
});

document.querySelector<HTMLButtonElement>("#repository-link")?.addEventListener("click", () => {
  void window.githubPk.openProjectRepository();
});
document.querySelector<HTMLButtonElement>("#open-portable-folder")?.addEventListener("click", async () => {
  clearError();
  try {
    await window.githubPk.openPortableFolder();
  } catch (reason) {
    showError(reason instanceof Error ? reason.message : "Не удалось открыть папку приложения.");
  }
});
document.querySelector<HTMLButtonElement>("#open-logs-folder")?.addEventListener("click", async () => {
  clearError();
  try {
    await window.githubPk.openLogsFolder();
  } catch (reason) {
    showError(reason instanceof Error ? reason.message : "Не удалось открыть папку журналов.");
  }
});
runDiagnosticsButton.addEventListener("click", async () => {
  clearError();
  const originalLabel = runDiagnosticsButton.textContent ?? "Проверить работу приложения";
  runDiagnosticsButton.disabled = true;
  runDiagnosticsButton.textContent = "Проверка…";
  exportDiagnosticsButton.disabled = true;
  diagnosticsReport.hidden = true;
  diagnosticsState.hidden = false;
  diagnosticsState.textContent = "Выполняется проверка работы приложения…";
  try {
    const report = await window.githubPk.runDiagnostics();
    renderDiagnostics(report);
    diagnosticsState.hidden = true;
  } catch (reason) {
    showError(reason instanceof Error ? reason.message : "Не удалось выполнить проверку приложения.");
    diagnosticsState.hidden = true;
  } finally {
    runDiagnosticsButton.disabled = false;
    runDiagnosticsButton.textContent = originalLabel;
  }
});
exportDiagnosticsButton.addEventListener("click", async () => {
  clearError();
  exportDiagnosticsButton.disabled = true;
  diagnosticsState.hidden = false;
  diagnosticsState.textContent = "Сохранение диагностического отчёта…";
  try {
    const saved = await window.githubPk.exportDiagnostics();
    diagnosticsState.textContent = saved ? "Диагностический отчёт сохранён." : "Сохранение отчёта отменено.";
  } catch (reason) {
    diagnosticsState.hidden = true;
    showError(reason instanceof Error ? reason.message : "Не удалось сохранить диагностический отчёт.");
  } finally {
    exportDiagnosticsButton.disabled = false;
  }
});
document.querySelector<HTMLButtonElement>("#cancel")?.addEventListener("click", () => window.close());

form.addEventListener("submit", async event => {
  event.preventDefault();
  clearError();
  if (!currentSettings) return;
  saveButton.disabled = true;
  saveButton.textContent = "Сохранение…";
  try {
    const list = extensions.value.split(/[\s,;]+/).map(value => value.trim()).filter(Boolean);
    const settings: AppSettings = {
      schemaVersion: 1,
      githubPollIntervalSeconds: Number(interval.value) as AppSettings["githubPollIntervalSeconds"],
      speechNotificationsEnabled: speech.checked,
      windowsNotificationsEnabled: windowsNotifications.checked,
      doNotDisturb: currentSettings.doNotDisturb,
      launchAtWindowsStartup: startup.checked,
      minimizeToTray: tray.checked,
      excludedExtensions: list
    };
    const saved = await window.githubPk.saveSettings(settings);
    render(saved);
    window.close();
  } catch (reason) {
    showError(reason instanceof Error ? reason.message : "Не удалось сохранить настройки.");
  } finally {
    saveButton.disabled = false;
    saveButton.textContent = "Сохранить";
  }
});

async function initialize(): Promise<void> {
  try {
    const [settings, info] = await Promise.all([
      window.githubPk.getSettings(),
      window.githubPk.getAppInfo()
    ]);
    render(settings);
    const version = document.querySelector<HTMLElement>("#version");
    if (version) version.textContent = info.version;
  } catch (reason) {
    showError(reason instanceof Error ? reason.message : "Не удалось загрузить настройки.");
  }
}
void initialize();
