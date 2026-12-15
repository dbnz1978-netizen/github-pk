import "./styles.css";
import type { ConnectionRecord, DesktopApi } from "@github-pk/shared";

declare global { interface Window { githubPk: DesktopApi; } }

const version = document.querySelector<HTMLElement>("#app-version");
const locationLabel = document.querySelector<HTMLElement>("#portable-location");
const repositoryLink = document.querySelector<HTMLButtonElement>("#repository-link");
const addButton = document.querySelector<HTMLButtonElement>("#add-connection");
const settingsButton = document.querySelector<HTMLButtonElement>("#settings-button");
const helpButton = document.querySelector<HTMLButtonElement>("#help-button");
const emptyState = document.querySelector<HTMLElement>(".empty-state");
const connectionList = document.querySelector<HTMLElement>("#connection-list");
const tools = document.querySelector<HTMLElement>("#connection-tools");
const summary = document.querySelector<HTMLElement>("#connection-summary");
const searchInput = document.querySelector<HTMLInputElement>("#connection-search");
const filterSelect = document.querySelector<HTMLSelectElement>("#connection-filter");
let allConnections: ConnectionRecord[] = [];
let draggedId: string | null = null;

const statusLabels: Record<ConnectionRecord["runtimeStatus"], string> = {
  starting: "Запуск", working: "Работает", paused: "Приостановлено",
  error: "Ошибка", disabled: "Выключено", "folder-unavailable": "Локальная папка недоступна"
};

function runAction(button: HTMLButtonElement | HTMLInputElement, action: () => Promise<unknown>): void {
  button.disabled = true;
  void action().catch(error => window.alert(error instanceof Error ? error.message : "Не удалось выполнить действие."))
    .finally(() => { button.disabled = false; });
}

function makeButton(label: string, className: string, action: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button"; button.className = className; button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

function createConnectionCard(connection: ConnectionRecord): HTMLElement {
  const card = document.createElement("article");
  card.className = "connection-card";
  card.draggable = true;
  card.dataset.connectionId = connection.id;
  card.addEventListener("dragstart", event => {
    draggedId = connection.id;
    card.classList.add("dragging");
    event.dataTransfer?.setData("text/plain", connection.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  });
  card.addEventListener("dragend", () => { draggedId = null; card.classList.remove("dragging"); });
  card.addEventListener("dragover", event => { event.preventDefault(); card.classList.add("drag-over"); });
  card.addEventListener("dragleave", () => card.classList.remove("drag-over"));
  card.addEventListener("drop", event => {
    event.preventDefault(); card.classList.remove("drag-over");
    const sourceId = draggedId ?? event.dataTransfer?.getData("text/plain");
    if (!sourceId || sourceId === connection.id) return;
    const shownIds = [...(connectionList?.querySelectorAll<HTMLElement>("[data-connection-id]") ?? [])]
      .map(item => item.dataset.connectionId!).filter(Boolean);
    const from = shownIds.indexOf(sourceId); const to = shownIds.indexOf(connection.id);
    if (from < 0 || to < 0) return;
    shownIds.splice(from, 1); shownIds.splice(to, 0, sourceId);
    void window.githubPk.reorderConnections(shownIds)
      .then(() => renderConnections())
      .catch(error => window.alert(error instanceof Error ? error.message : "Не удалось изменить порядок карточек."));
  });

  const header = document.createElement("div");
  header.className = "connection-card-header";
  const titleArea = document.createElement("div"); titleArea.className = "connection-title-area";
  const drag = document.createElement("span"); drag.className = "drag-handle"; drag.textContent = "⠿"; drag.title = "Перетащите карточку, чтобы изменить порядок";
  const name = document.createElement("strong"); name.textContent = connection.name;
  titleArea.append(drag, name);

  const status = document.createElement("span");
  status.className = `status status-${connection.runtimeStatus}`;
  status.textContent = statusLabels[connection.runtimeStatus];
  const collapse = makeButton(connection.collapsed ? "Развернуть" : "Свернуть", "secondary-button", () => {
    runAction(collapse, async () => { await window.githubPk.updateConnectionPresentation(connection.id, { collapsed: !connection.collapsed }); await renderConnections(); });
  });
  const enabledLabel = document.createElement("label");
  enabledLabel.className = "inline-toggle";
  const enabledToggle = document.createElement("input");
  enabledToggle.type = "checkbox";
  enabledToggle.checked = connection.enabled;
  enabledToggle.setAttribute("aria-label", "Автоматическая синхронизация");
  enabledToggle.addEventListener("change", async () => {
    const desired = enabledToggle.checked;
    enabledToggle.disabled = true;
    try {
      await window.githubPk.setConnectionEnabled(connection.id, desired);
    } catch (error) {
      enabledToggle.checked = !desired;
      window.alert(error instanceof Error ? error.message : "Не удалось изменить состояние синхронизации.");
    } finally {
      enabledToggle.disabled = false;
      await renderConnections();
    }
  });
  enabledLabel.append(enabledToggle, document.createTextNode("Автосинхронизация"));

  const sync = makeButton("Начальная синхронизация", "primary-button", () => {
    runAction(sync, async () => {
      const plan = await window.githubPk.previewSync(connection.id);
      if (!plan.firstSync) {
        window.alert("Начальная синхронизация уже выполнена. Включите переключатель «Автосинхронизация», чтобы приложение отслеживало изменения автоматически.");
        return;
      }
      const preview = [
        `Подключение: ${plan.connectionName}`,
        "Первое подключение: локальная папка имеет приоритет.",
        "",
        `Добавить в GitHub: ${plan.upload - plan.replaceRemote}`,
        `Заменить в GitHub: ${plan.replaceRemote}`,
        `Скачать из GitHub: ${plan.download}`,
        `Удалить локально: ${plan.deleteLocal}`,
        `Удалить в GitHub: ${plan.deleteRemote}`,
        `Только метаданные (без передачи содержимого): ${plan.metadataOnly}`,
        `Конфликты, требующие отдельного решения: ${plan.conflicts}`,
        `Проблемы проверки: ${plan.issues.length}`,
        "",
        `Операций подготовлено: ${plan.queueCount}`
      ].join("\\n");
      if (plan.queueCount === 0) {
        window.alert(preview + "\\n\\nИзменений для выполнения нет.");
        return;
      }
      const warning = plan.deleteLocal + plan.deleteRemote > 0
        ? "\\n\\nВНИМАНИЕ: план содержит удаления. Проверьте список перед подтверждением."
        : "";
      if (!window.confirm(preview + warning + "\\n\\nВыполнить показанные операции?")) return;
      const result = await window.githubPk.executeSync(connection.id);
      window.alert(
        `Синхронизация завершена.\\nВыполнено операций: ${result.completed}.\\nОсталось в очереди: ${result.remaining}.\\nЗагрузок: ${result.uploaded}.\\nСкачиваний: ${result.downloaded}.\\nУдалено локально: ${result.deletedLocal}.\\nУдалено в GitHub: ${result.deletedRemote}.`
      );
      await renderConnections();
    });
  });
  sync.disabled = connection.enabled;
  header.append(titleArea, status, enabledLabel, sync, collapse);
  card.append(header);

  if (!connection.collapsed) {
    const details = document.createElement("div"); details.className = "connection-details";
    const repository = document.createElement("div"); repository.className = "connection-repository";
    repository.textContent = `${connection.owner}/${connection.repository} · ${connection.branch}`;
    const localPath = document.createElement("div"); localPath.className = "connection-path";
    localPath.textContent = connection.localPath; localPath.title = connection.localPath;
    details.append(repository, localPath);
    if (connection.description) {
      const description = document.createElement("p"); description.className = "connection-description";
      description.textContent = connection.description; details.append(description);
    }

    const renameArea = document.createElement("div"); renameArea.className = "rename-area";
    const renameInput = document.createElement("input"); renameInput.value = connection.name; renameInput.maxLength = 120;
    renameInput.setAttribute("aria-label", "Новое название подключения"); renameInput.hidden = true;
    const rename = makeButton("Переименовать", "secondary-button", () => { renameInput.hidden = false; renameInput.focus(); });
    const renameSave = makeButton("Сохранить", "secondary-button", () => {
      runAction(renameSave, async () => {
        await window.githubPk.updateConnectionPresentation(connection.id, { name: renameInput.value });
        await renderConnections();
      });
    });
    renameSave.hidden = true;
    renameInput.addEventListener("input", () => { renameSave.hidden = false; });
    renameArea.append(rename, renameInput, renameSave); details.append(renameArea);

    const preferences = document.createElement("div"); preferences.className = "card-preferences";
    const notificationsLabel = document.createElement("label"); notificationsLabel.className = "inline-toggle";
    const notifications = document.createElement("input"); notifications.type = "checkbox"; notifications.checked = connection.notificationsEnabled;
    notifications.addEventListener("change", () => runAction(notifications, async () => {
      await window.githubPk.updateConnectionPresentation(connection.id, { notificationsEnabled: notifications.checked });
      await renderConnections();
    }));
    notificationsLabel.append(notifications, document.createTextNode("Уведомления")); preferences.append(notificationsLabel);

    const actions = document.createElement("div"); actions.className = "connection-actions";
    const hide = makeButton(connection.hidden ? "Показать карточку" : "Скрыть карточку", "secondary-button", () => {
      runAction(hide, async () => { await window.githubPk.updateConnectionPresentation(connection.id, { hidden: !connection.hidden }); await renderConnections(); });
    });
    const edit = makeButton("Редактировать", "secondary-button", () => { void window.githubPk.openConnectionForm(connection.id); });
    const openFolder = makeButton("Открыть папку", "secondary-button", () => runAction(openFolder, () => window.githubPk.openConnectionFolder(connection.id)));
    const openGithub = makeButton("Открыть GitHub", "secondary-button", () => runAction(openGithub, () => window.githubPk.openConnectionGithub(connection.id)));
    const remove = makeButton("Удалить", "secondary-button danger-button", () => {
        if (!window.confirm(`Удалить подключение «${connection.name}»? Локальная папка и репозиторий GitHub останутся без изменений.`)) return;
        runAction(remove, async () => { await window.githubPk.removeConnection(connection.id); await renderConnections(); });
      });
    actions.append(edit, openFolder, openGithub, hide, remove);
    details.append(preferences, actions); card.append(details);
  }
  return card;
}

function renderSummary(): void {
  if (!summary) return;
  const total = allConnections.length;
  const working = allConnections.filter(item => item.runtimeStatus === "working").length;
  const paused = allConnections.filter(item => item.runtimeStatus === "paused").length;
  const errors = allConnections.filter(item => item.runtimeStatus === "error" || item.runtimeStatus === "folder-unavailable").length;
  const hidden = allConnections.filter(item => item.hidden).length;
  summary.textContent = `Всего: ${total} · Работают: ${working} · Приостановлены: ${paused} · Ошибки: ${errors} · Скрыты: ${hidden}`;
}

function matchesFilter(item: ConnectionRecord, filter: string): boolean {
  if (filter === "hidden") return item.hidden;
  if (item.hidden) return false;
  if (filter === "working") return item.runtimeStatus === "working";
  if (filter === "paused") return item.runtimeStatus === "paused";
  if (filter === "error") return item.runtimeStatus === "error" || item.runtimeStatus === "folder-unavailable";
  return true;
}

async function renderConnections(): Promise<void> {
  if (!connectionList || !emptyState) return;
  try {
    allConnections = await window.githubPk.listConnections();
    renderSummary();
    const query = searchInput?.value.trim().toLocaleLowerCase("ru") ?? "";
    const filter = filterSelect?.value ?? "all";
    const shown = allConnections.filter(item => matchesFilter(item, filter)
      && (!query || [item.name, item.description, item.repository, item.owner, item.localPath]
        .some(value => value.toLocaleLowerCase("ru").includes(query))))
      .sort((a, b) => a.order - b.order);
    connectionList.replaceChildren(...shown.map(createConnectionCard));
    const hasConnections = allConnections.length > 0;
    if (tools) tools.hidden = !hasConnections;
    connectionList.hidden = shown.length === 0;
    emptyState.hidden = hasConnections;
    if (hasConnections && shown.length === 0) {
      const noResults = document.createElement("p"); noResults.className = "no-results";
      noResults.textContent = "По выбранным условиям подключения не найдены.";
      connectionList.append(noResults); connectionList.hidden = false;
    }
  } catch {
    emptyState.hidden = false;
    const message = document.createElement("p"); message.className = "startup-error";
    message.textContent = "Не удалось прочитать список подключений. Данные не были изменены.";
    emptyState.append(message);
  }
}

async function initialize(): Promise<void> {
  try {
    const info = await window.githubPk.getAppInfo();
    if (version) version.textContent = `Версия ${info.version}`;
    if (locationLabel) locationLabel.textContent = `Portable-папка: ${info.portableRoot}`;
    await renderConnections();
  } catch {
    if (version) version.textContent = "Не удалось получить сведения о приложении";
    if (locationLabel) locationLabel.textContent = "Ошибка инициализации";
  }
}

addButton?.addEventListener("click", () => { void window.githubPk.openConnectionForm(); });
settingsButton?.addEventListener("click", () => { void window.githubPk.openSettingsWindow(); });
helpButton?.addEventListener("click", () => { void window.githubPk.openHelpWindow(); });
repositoryLink?.addEventListener("click", () => { void window.githubPk.openProjectRepository(); });
searchInput?.addEventListener("input", () => { void renderConnections(); });
filterSelect?.addEventListener("change", () => { void renderConnections(); });
document.querySelector<HTMLButtonElement>("#collapse-all")?.addEventListener("click", event => {
  const button = event.currentTarget as HTMLButtonElement;
  runAction(button, async () => { await window.githubPk.setAllConnectionsCollapsed(true); await renderConnections(); });
});
document.querySelector<HTMLButtonElement>("#expand-all")?.addEventListener("click", event => {
  const button = event.currentTarget as HTMLButtonElement;
  runAction(button, async () => { await window.githubPk.setAllConnectionsCollapsed(false); await renderConnections(); });
});
window.githubPk.onConnectionsChanged(() => { void renderConnections(); });
void initialize();
