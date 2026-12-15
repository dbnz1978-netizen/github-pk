import "./styles.css";
import type { ConnectionRecord, DesktopApi } from "@github-pk/shared";

declare global {
  interface Window {
    githubPk: DesktopApi;
  }
}

const version = document.querySelector<HTMLElement>("#app-version");
const locationLabel = document.querySelector<HTMLElement>("#portable-location");
const repositoryLink = document.querySelector<HTMLButtonElement>("#repository-link");
const emptyState = document.querySelector<HTMLElement>(".empty-state");
const connectionList = document.querySelector<HTMLElement>("#connection-list");

const statusLabels: Record<ConnectionRecord["runtimeStatus"], string> = {
  starting: "Запуск",
  working: "Работает",
  paused: "Приостановлено",
  error: "Ошибка",
  disabled: "Выключено",
  "folder-unavailable": "Локальная папка недоступна"
};

function createConnectionCard(connection: ConnectionRecord): HTMLElement {
  const card = document.createElement("article");
  card.className = "connection-card";

  const header = document.createElement("div");
  header.className = "connection-card-header";
  const name = document.createElement("strong");
  name.textContent = connection.name;
  const status = document.createElement("span");
  status.className = `status status-${connection.runtimeStatus}`;
  status.textContent = statusLabels[connection.runtimeStatus];
  header.append(name, status);

  const repository = document.createElement("div");
  repository.className = "connection-repository";
  repository.textContent = `${connection.owner}/${connection.repository} · ${connection.branch}`;

  const localPath = document.createElement("div");
  localPath.className = "connection-path";
  localPath.textContent = connection.localPath;
  localPath.title = connection.localPath;

  card.append(header, repository, localPath);
  if (connection.description) {
    const description = document.createElement("p");
    description.className = "connection-description";
    description.textContent = connection.description;
    card.append(description);
  }
  return card;
}

async function renderConnections(): Promise<void> {
  if (!connectionList || !emptyState) return;
  try {
    const connections = await window.githubPk.listConnections();
    connectionList.replaceChildren(...connections
      .filter(connection => !connection.hidden)
      .sort((a, b) => a.order - b.order)
      .map(createConnectionCard));
    connectionList.hidden = connections.filter(connection => !connection.hidden).length === 0;
    emptyState.hidden = connectionList.hidden === false;
  } catch {
    emptyState.hidden = false;
    const message = document.createElement("p");
    message.className = "startup-error";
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

repositoryLink?.addEventListener("click", () => {
  void window.githubPk.openProjectRepository();
});

void initialize();
