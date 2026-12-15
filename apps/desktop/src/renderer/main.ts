import "./styles.css";

declare global {
  interface Window {
    githubPk: import("@github-pk/shared").DesktopApi;
  }
}

const version = document.querySelector<HTMLElement>("#app-version");
const locationLabel = document.querySelector<HTMLElement>("#portable-location");
const repositoryLink = document.querySelector<HTMLButtonElement>("#repository-link");

async function initialize(): Promise<void> {
  try {
    const info = await window.githubPk.getAppInfo();
    if (version) version.textContent = `Версия ${info.version}`;
    if (locationLabel) locationLabel.textContent = `Portable-папка: ${info.portableRoot}`;
  } catch {
    if (version) version.textContent = "Не удалось получить сведения о приложении";
    if (locationLabel) locationLabel.textContent = "Ошибка инициализации";
  }
}

repositoryLink?.addEventListener("click", () => {
  void window.githubPk.openProjectRepository();
});

void initialize();
