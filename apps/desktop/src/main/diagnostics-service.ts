import { access, constants, lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  ConnectionRecord,
  DiagnosticsCheck,
  DiagnosticsReport,
  DiagnosticsStatus
} from "@github-pk/shared";
import { GitHubApiError, GitHubClient } from "@github-pk/providers";
import type { ConnectionStore, PortableTokenStore, SettingsStore } from "@github-pk/storage";

export interface DiagnosticsRepositoryInfo {
  archived?: boolean;
  default_branch?: string;
  permissions?: { push?: boolean };
}

export interface DiagnosticsGitHubClient {
  validateToken(): Promise<{ login: string; id: number }>;
  getRepository(owner: string, repository: string): Promise<DiagnosticsRepositoryInfo>;
  getBranchRef(owner: string, repository: string, branch: string): Promise<{ sha: string }>;
}

export interface DiagnosticsDependencies {
  dataRoot: string;
  appVersion: string;
  settingsStore: SettingsStore;
  connectionStore: ConnectionStore;
  tokenStore: PortableTokenStore;
  clientFactory?: (token: string) => DiagnosticsGitHubClient;
  now?: () => number;
}

type AddCheck = (check: DiagnosticsCheck) => void;

export class DiagnosticsService {
  private running: Promise<DiagnosticsReport> | null = null;
  private readonly clientFactory: (token: string) => DiagnosticsGitHubClient;

  constructor(private readonly dependencies: DiagnosticsDependencies) {
    this.clientFactory = dependencies.clientFactory
      ?? (token => new GitHubClient(token) as unknown as DiagnosticsGitHubClient);
  }

  run(): Promise<DiagnosticsReport> {
    if (this.running) return this.running;
    this.running = this.runInternal().finally(() => { this.running = null; });
    return this.running;
  }

  private async runInternal(): Promise<DiagnosticsReport> {
    const checks: DiagnosticsCheck[] = [];
    const add: AddCheck = check => { checks.push(check); };

    await this.checkPortableFolder(add);
    await this.checkSettings(add);
    const connections = await this.checkConnections(add);
    for (const connection of connections) await this.checkLocalFolder(connection, add);
    const clients = await this.checkTokens(connections, add);
    for (const connection of connections) {
      const client = clients.get(connection.tokenId);
      if (client) await this.checkGitHubAccess(connection, client, add);
    }

    const summary = {
      success: checks.filter(check => check.status === "success").length,
      warning: checks.filter(check => check.status === "warning").length,
      error: checks.filter(check => check.status === "error").length
    };
    return {
      generatedAt: new Date(this.dependencies.now?.() ?? Date.now()).toISOString(),
      appVersion: this.dependencies.appVersion,
      summary,
      checks
    };
  }

  private async checkPortableFolder(add: AddCheck): Promise<void> {
    const probe = path.join(this.dependencies.dataRoot, `.diagnostics-${randomUUID()}.tmp`);
    try {
      await mkdir(this.dependencies.dataRoot, { recursive: true });
      await writeFile(probe, "GitHub PK diagnostics write check", { encoding: "utf8", flag: "wx" });
      await unlink(probe);
      add({
        id: "portable-folder",
        title: "Portable-папка",
        status: "success",
        message: "Папка данных приложения доступна для записи."
      });
    } catch {
      await unlink(probe).catch(() => undefined);
      add({
        id: "portable-folder",
        title: "Portable-папка",
        status: "error",
        message: "Не удалось записать данные в portable-папку приложения.",
        recommendation: "Проверьте права на запись в папку приложения и свободное место на носителе."
      });
    }
  }

  private async checkSettings(add: AddCheck): Promise<void> {
    try {
      const settings = await this.dependencies.settingsStore.load();
      add({
        id: "settings",
        title: "Настройки приложения",
        status: "success",
        message: `Настройки прочитаны. Интервал проверки GitHub: ${settings.githubPollIntervalSeconds} секунд.`
      });
    } catch {
      add({
        id: "settings",
        title: "Настройки приложения",
        status: "error",
        message: "Настройки приложения не удалось прочитать: файл повреждён или имеет несовместимый формат.",
        recommendation: "Не изменяйте файл вручную. Восстановите настройки из ранее созданного экспорта."
      });
    }
  }

  private async checkConnections(add: AddCheck): Promise<ConnectionRecord[]> {
    let connections: ConnectionRecord[];
    try {
      connections = await this.dependencies.connectionStore.load();
    } catch {
      add({
        id: "connections",
        title: "Список подключений",
        status: "error",
        message: "Список подключений не удалось прочитать: файл повреждён.",
        recommendation: "Проверьте файл данных подключений или восстановите его из ранее созданного экспорта."
      });
      return [];
    }
    add({
      id: "connections",
      title: "Список подключений",
      status: "success",
      message: `Список подключений прочитан. Подключений: ${connections.length}.`
    });
    if (connections.length === 0) {
      add({
        id: "connections-empty",
        title: "Проверка GitHub",
        status: "warning",
        message: "Подключения не настроены, поэтому доступ к GitHub-репозиториям не проверялся.",
        recommendation: "Добавьте подключение и повторите проверку."
      });
    }
    return connections;
  }

  private async checkLocalFolder(connection: ConnectionRecord, add: AddCheck): Promise<void> {
    const title = `Локальная папка подключения «${connection.name}»`;
    try {
      const linkInfo = await lstat(connection.localPath);
      if (linkInfo.isSymbolicLink() || !linkInfo.isDirectory()) {
        throw new Error("not a regular directory");
      }
      await access(connection.localPath, constants.R_OK | constants.W_OK);
      add({
        id: `local-folder:${connection.id}`,
        title,
        status: "success",
        message: `Локальная папка доступна для чтения и записи: ${connection.localPath}.`
      });
    } catch {
      add({
        id: `local-folder:${connection.id}`,
        title,
        status: "error",
        message: `Локальная папка недоступна или не является обычной папкой: ${connection.localPath}.`,
        recommendation: "Укажите в подключении существующую доступную локальную папку."
      });
    }
  }

  private async checkTokens(
    connections: readonly ConnectionRecord[],
    add: AddCheck
  ): Promise<Map<string, DiagnosticsGitHubClient>> {
    const groups = new Map<string, ConnectionRecord[]>();
    for (const connection of connections) {
      const group = groups.get(connection.tokenId) ?? [];
      group.push(connection);
      groups.set(connection.tokenId, group);
    }
    const clients = new Map<string, DiagnosticsGitHubClient>();
    for (const [tokenId, group] of groups) {
      const title = group.length === 1
        ? `Токен подключения «${group[0].name}»`
        : `Токен подключений: ${formatConnectionNames(group)}`;
      let token: string;
      try {
        token = (await this.dependencies.tokenStore.read(tokenId)).trim();
      } catch {
        add({
          id: `token:${tokenId}`,
          title,
          status: "error",
          message: "Файл токена отсутствует или нечитаем.",
          recommendation: "Назначьте токен в настройках подключения заново."
        });
        continue;
      }
      if (!token) {
        add({
          id: `token:${tokenId}`,
          title,
          status: "error",
          message: "Файл токена пуст.",
          recommendation: "Назначьте токен в настройках подключения заново."
        });
        continue;
      }
      try {
        const client = this.clientFactory(token);
        const account = await client.validateToken();
        clients.set(tokenId, client);
        add({
          id: `token:${tokenId}`,
          title,
          status: "success",
          message: `Токен действителен. Аккаунт GitHub: ${account.login}.`
        });
      } catch (error) {
        const failure = describeGitHubFailure(error, "token");
        add({
          id: `token:${tokenId}`,
          title,
          status: "error",
          message: failure.message,
          recommendation: failure.recommendation
        });
      }
    }
    return clients;
  }

  private async checkGitHubAccess(
    connection: ConnectionRecord,
    client: DiagnosticsGitHubClient,
    add: AddCheck
  ): Promise<void> {
    const repositoryTarget = `${connection.owner}/${connection.repository}`;
    let repository: DiagnosticsRepositoryInfo;
    try {
      repository = await client.getRepository(connection.owner, connection.repository);
    } catch (error) {
      const failure = describeGitHubFailure(error, "repository");
      add({
        id: `github-repository:${connection.id}`,
        title: `GitHub-доступ подключения «${connection.name}»`,
        status: "error",
        message: `Не удалось проверить репозиторий ${repositoryTarget}: ${failure.message}`,
        recommendation: failure.recommendation
      });
      return;
    }

    const warnings: string[] = [];
    const recommendations: string[] = [];
    if (repository.archived) {
      warnings.push("Репозиторий архивирован: запись и синхронизация невозможны.");
      recommendations.push("Разархивируйте репозиторий или укажите другой.");
    }
    if (repository.permissions?.push !== true) {
      warnings.push("Токен не подтвердил право записи в репозиторий.");
      recommendations.push("Добавьте токену разрешение Contents: Read and write.");
    }
    if (repository.default_branch && repository.default_branch !== connection.branch) {
      warnings.push(
        `Основная ветка репозитория изменилась: в подключении указана «${connection.branch}», в GitHub — «${repository.default_branch}».`
      );
      recommendations.push("Откройте подключение, сохраните его для обновления ветки и повторите проверку.");
    }
    const repositoryStatus: DiagnosticsStatus = warnings.length > 0 ? "warning" : "success";
    add({
      id: `github-repository:${connection.id}`,
      title: `GitHub-репозиторий подключения «${connection.name}»`,
      status: repositoryStatus,
      message: [
        `Доступ к репозиторию ${repositoryTarget} подтверждён.`,
        ...warnings
      ].join(" "),
      ...(recommendations.length > 0 ? { recommendation: recommendations.join(" ") } : {})
    });

    try {
      await client.getBranchRef(connection.owner, connection.repository, connection.branch);
      add({
        id: `github-branch:${connection.id}`,
        title: `Ветка подключения «${connection.name}»`,
        status: "success",
        message: `Ветка «${connection.branch}» доступна.`
      });
    } catch (error) {
      const failure = describeGitHubFailure(error, "branch");
      add({
        id: `github-branch:${connection.id}`,
        title: `Ветка подключения «${connection.name}»`,
        status: "error",
        message: `Ветка «${connection.branch}» недоступна: ${failure.message}`,
        recommendation: failure.recommendation
      });
    }
  }
}

export function renderDiagnosticsText(report: DiagnosticsReport): string {
  const lines = [
    "GitHub PK — диагностический отчёт",
    `Версия приложения: ${report.appVersion}`,
    `Дата: ${new Date(report.generatedAt).toLocaleString("ru-RU")}`,
    `Итог: успешно ${report.summary.success}, предупреждений ${report.summary.warning}, ошибок ${report.summary.error}`,
    ""
  ];
  for (const check of report.checks) {
    lines.push(`[${statusLabel(check.status)}] ${check.title}`);
    lines.push(check.message);
    if (check.recommendation) lines.push(`Рекомендация: ${check.recommendation}`);
    lines.push("");
  }
  return `${lines.join("\r\n")}\r\n`;
}

export async function writeDiagnosticsReport(filePath: string, report: DiagnosticsReport): Promise<void> {
  await writeFile(filePath, `\uFEFF${renderDiagnosticsText(report)}`, "utf8");
}

function statusLabel(status: DiagnosticsStatus): string {
  if (status === "success") return "Успешно";
  if (status === "warning") return "Предупреждение";
  return "Ошибка";
}

function formatConnectionNames(connections: readonly ConnectionRecord[]): string {
  const names = connections.map(connection => `«${connection.name}»`);
  if (names.length <= 3) return names.join(", ");
  return `${names.slice(0, 3).join(", ")} и ещё ${names.length - 3}`;
}

function describeGitHubFailure(
  error: unknown,
  context: "token" | "repository" | "branch"
): { message: string; recommendation: string } {
  if (error instanceof GitHubApiError) {
    const limited = error.status === 429
      || (error.status === 403 && (error.rateLimit.remaining === 0 || error.rateLimit.retryAfterSeconds !== undefined))
      || error.message.toLowerCase().includes("secondary rate limit")
      || error.message.toLowerCase().includes("abuse detection");
    if (limited) {
      return {
        message: "GitHub ограничил частоту запросов.",
        recommendation: "Повторите проверку позже."
      };
    }
    if (error.status === 401) {
      return {
        message: "Токен недействителен или истёк.",
        recommendation: "Замените токен в настройках подключения."
      };
    }
    if (error.status === 403) {
      return {
        message: "Недостаточно прав для доступа к запрошенному ресурсу.",
        recommendation: "Проверьте разрешения токена и его доступ к репозиторию."
      };
    }
    if (error.status === 404) {
      return {
        message: context === "branch"
          ? "Ветка не найдена или недоступна токену."
          : "Репозиторий не найден или недоступен токену.",
        recommendation: context === "branch"
          ? "Проверьте название ветки и доступ токена к репозиторию."
          : "Проверьте владельца, имя репозитория и доступ токена."
      };
    }
    return {
      message: `GitHub API вернул ошибку ${error.status}: ${safeMessage(error.message)}.`,
      recommendation: "Проверьте доступ к GitHub и повторите проверку."
    };
  }
  if (error instanceof Error) {
    return {
      message: "Не удалось связаться с GitHub.",
      recommendation: "Проверьте подключение к интернету и повторите проверку."
    };
  }
  return {
    message: "Неизвестная ошибка проверки GitHub.",
    recommendation: "Повторите проверку позже."
  };
}

function safeMessage(message: string): string {
  const singleLine = message.replace(/\s+/g, " ").trim();
  return singleLine.length > 300 ? `${singleLine.slice(0, 297)}...` : singleLine;
}
