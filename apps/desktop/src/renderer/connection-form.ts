import "./styles.css";
import type { ConnectionRecord, DesktopApi } from "@github-pk/shared";

declare global {
  interface Window { githubPk: DesktopApi; }
}

const form = document.querySelector<HTMLFormElement>("#connection-form")!;
const title = document.querySelector<HTMLElement>("#form-title")!;
const nameInput = document.querySelector<HTMLInputElement>("#name")!;
const descriptionInput = document.querySelector<HTMLTextAreaElement>("#description")!;
const tokenInput = document.querySelector<HTMLInputElement>("#token")!;
const ownerInput = document.querySelector<HTMLInputElement>("#owner")!;
const repositoryInput = document.querySelector<HTMLInputElement>("#repository")!;
const existingMode = document.querySelector<HTMLInputElement>("#repo-existing")!;
const createMode = document.querySelector<HTMLInputElement>("#repo-create")!;
const createOptions = document.querySelector<HTMLElement>("#create-repository-options")!;
const repositoryDescription = document.querySelector<HTMLTextAreaElement>("#repository-description")!;
const repositoryVisibility = document.querySelector<HTMLSelectElement>("#repository-visibility")!;
const localPathInput = document.querySelector<HTMLInputElement>("#local-path")!;
const tokenStatus = document.querySelector<HTMLElement>("#token-status")!;
const formError = document.querySelector<HTMLElement>("#form-error")!;
const saveButton = document.querySelector<HTMLButtonElement>("#save")!;
const editId = new URLSearchParams(window.location.search).get("edit");
let originalLocalPath = "";
let tokenCheckTimer: number | undefined;
let tokenCheckSequence = 0;

function showError(message: string): void {
  formError.textContent = message;
  formError.hidden = false;
}

function clearError(): void {
  formError.textContent = "";
  formError.hidden = true;
}

async function validateToken(): Promise<void> {
  const token = tokenInput.value.trim();
  const sequence = ++tokenCheckSequence;
  if (!token) {
    tokenStatus.textContent = editId
      ? "Оставьте поле пустым, чтобы сохранить действующий токен."
      : "Введите токен для проверки доступа.";
    tokenStatus.className = "inline-status";
    return;
  }
  tokenStatus.textContent = "Проверка токена…";
  tokenStatus.className = "inline-status pending";
  try {
    const account = await window.githubPk.validateToken(token);
    if (sequence !== tokenCheckSequence) return;
    tokenStatus.textContent = `Токен действителен · аккаунт GitHub: ${account.login}`;
    tokenStatus.className = "inline-status success";
  } catch (error) {
    if (sequence !== tokenCheckSequence) return;
    tokenStatus.textContent = error instanceof Error ? error.message : "Не удалось проверить токен.";
    tokenStatus.className = "inline-status error";
  }
}

function updateRepositoryMode(): void {
  createOptions.hidden = !(createMode.checked && !editId);
}
existingMode.addEventListener("change", updateRepositoryMode);
createMode.addEventListener("change", updateRepositoryMode);

async function loadExisting(): Promise<void> {
  if (!editId) return;
  const records: ConnectionRecord[] = await window.githubPk.listConnections();
  const record = records.find(item => item.id === editId);
  if (!record) throw new Error("Подключение не найдено.");
  title.textContent = "Редактирование подключения";
  existingMode.disabled = true;
  createMode.disabled = true;
  updateRepositoryMode();
  saveButton.textContent = "Сохранить изменения";
  nameInput.value = record.name;
  descriptionInput.value = record.description;
  ownerInput.value = record.owner;
  repositoryInput.value = record.repository;
  localPathInput.value = record.localPath;
  originalLocalPath = record.localPath;
  tokenStatus.textContent = "Токен уже сохранён. Оставьте поле пустым, чтобы не менять его.";
}

tokenInput.addEventListener("input", () => {
  if (tokenCheckTimer !== undefined) window.clearTimeout(tokenCheckTimer);
  tokenCheckTimer = window.setTimeout(() => { void validateToken(); }, 500);
});

document.querySelector<HTMLButtonElement>("#show-token")?.addEventListener("click", event => {
  const button = event.currentTarget as HTMLButtonElement;
  const visible = tokenInput.type === "text";
  tokenInput.type = visible ? "password" : "text";
  button.textContent = visible ? "Показать" : "Скрыть";
});

document.querySelector<HTMLButtonElement>("#choose-folder")?.addEventListener("click", async () => {
  clearError();
  try {
    const folder = await window.githubPk.chooseLocalFolder();
    if (folder) localPathInput.value = folder;
  } catch (error) {
    showError(error instanceof Error ? error.message : "Не удалось открыть выбор папки.");
  }
});

document.querySelector<HTMLButtonElement>("#cancel")?.addEventListener("click", () => window.close());

form.addEventListener("submit", async event => {
  event.preventDefault();
  clearError();
  saveButton.disabled = true;
  saveButton.textContent = "Проверка и сохранение…";
  try {
    if (editId && localPathInput.value !== originalLocalPath) {
      const count = await window.githubPk.countFolderFiles(localPathInput.value);
      const countText = count === null ? "Количество файлов определить не удалось." : `В новой папке обнаружено файлов: ${count}.`;
      const approved = window.confirm(
        `Внимание: содержимое GitHub будет приведено к содержимому новой локальной папки. Это может привести к удалению и перезаписи файлов.\n\n${countText}\n\nПродолжить?`
      );
      if (!approved) return;
    }

    const draft = {
      name: nameInput.value,
      description: descriptionInput.value,
      owner: ownerInput.value,
      repository: repositoryInput.value,
      localPath: localPathInput.value,
      token: tokenInput.value,
      createRepository: createMode.checked && !editId,
      repositoryDescription: repositoryDescription.value,
      repositoryPrivate: repositoryVisibility.value === "private"
    };
    if (editId) await window.githubPk.updateConnection(editId, draft);
    else await window.githubPk.addConnection(draft);
    window.close();
  } catch (error) {
    showError(error instanceof Error ? error.message : "Не удалось сохранить подключение.");
  } finally {
    saveButton.disabled = false;
    saveButton.textContent = editId ? "Сохранить изменения" : "Сохранить подключение";
  }
});

updateRepositoryMode();
void loadExisting().catch(error => showError(error instanceof Error ? error.message : "Ошибка загрузки подключения."));
