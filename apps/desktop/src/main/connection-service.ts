import { randomUUID } from "node:crypto";
import { access, constants, lstat, stat } from "node:fs/promises";
import path from "node:path";
import type { ConnectionDraft, ConnectionPresentationChanges, ConnectionRecord } from "@github-pk/shared";
import { GitHubClient } from "@github-pk/providers";
import { ConnectionStore, PortableTokenStore } from "@github-pk/storage";

export interface ConnectionValidation {
  account: { login: string; id: number };
  repository: { fullName: string; defaultBranch: string; isPrivate: boolean };
}

export class ConnectionService {
  constructor(
    private readonly connections: ConnectionStore,
    private readonly tokens: PortableTokenStore,
    private readonly clientFactory: (token: string) => GitHubClient = token => new GitHubClient(token)
  ) {}

  async list(): Promise<ConnectionRecord[]> {
    return this.connections.load();
  }

  async validateToken(token: string): Promise<{ login: string; id: number }> {
    if (!token.trim()) throw new Error("Введите Fine-grained Personal Access Token.");
    return this.clientFactory(token).validateToken();
  }

  async validateDraft(draft: ConnectionDraft, ignoreConnectionId?: string): Promise<ConnectionValidation> {
    const name = draft.name.trim();
    const owner = draft.owner.trim();
    const repository = draft.repository.trim();
    const localPath = draft.localPath.trim();
    if (!name) throw new Error("Укажите название подключения.");
    if (!owner || !repository) throw new Error("Укажите владельца и название репозитория.");
    if (!localPath) throw new Error("Выберите существующую локальную папку.");

    const account = await this.validateToken(draft.token);
    const client = this.clientFactory(draft.token);
    const remote = await client.getRepository(owner, repository);
    if (remote.archived) throw new Error("Репозиторий архивирован. Подключение для записи невозможно.");
    if (remote.permissions?.push !== true) {
      throw new Error("GitHub не подтвердил право записи в репозиторий. Проверьте разрешение Contents: Read and write.");
    }
    if (!remote.default_branch) throw new Error("У репозитория не обнаружена основная ветка.");
    await client.getBranchRef(owner, repository, remote.default_branch);

    await this.validateLocalFolder(localPath);

    const current = await this.connections.load();
    const normalizedPath = normalizeLocalPath(localPath);
    const repositoryKey = `${owner.toLowerCase()}/${repository.toLowerCase()}@${remote.default_branch.toLowerCase()}`;
    const conflict = current.find(item => item.id !== ignoreConnectionId && (
      normalizeLocalPath(item.localPath) === normalizedPath
      || `${item.owner.toLowerCase()}/${item.repository.toLowerCase()}@${item.branch.toLowerCase()}` === repositoryKey
    ));
    if (conflict) {
      throw new Error(`Эти данные уже используются подключением «${conflict.name}». Дублирующее подключение запрещено.`);
    }

    return {
      account,
      repository: {
        fullName: remote.full_name,
        defaultBranch: remote.default_branch,
        isPrivate: remote.private
      }
    };
  }

  private async validateLocalFolder(localPath: string): Promise<void> {
    const linkInfo = await lstat(localPath).catch(() => null);
    if (!linkInfo || linkInfo.isSymbolicLink()) throw new Error("Локальная папка отсутствует либо является символической ссылкой.");
    const folderInfo = await stat(localPath).catch(() => null);
    if (!folderInfo?.isDirectory()) throw new Error("Локальная папка отсутствует или недоступна.");
    await access(localPath, constants.R_OK | constants.W_OK);
  }

  async add(draft: ConnectionDraft): Promise<ConnectionRecord> {
    if (draft.createRepository) {
      const name = draft.name.trim();
      const owner = draft.owner.trim();
      const repository = draft.repository.trim();
      if (!name || !owner || !repository) throw new Error("Для создания репозитория укажите название подключения, владельца и имя репозитория.");
      await this.validateLocalFolder(draft.localPath);
      const existingBeforeCreate = await this.connections.load();
      const duplicate = existingBeforeCreate.find(item =>
        normalizeLocalPath(item.localPath) === normalizeLocalPath(draft.localPath)
        || (item.owner.toLowerCase() === owner.toLowerCase() && item.repository.toLowerCase() === repository.toLowerCase())
      );
      if (duplicate) throw new Error(`Эти данные уже используются подключением «${duplicate.name}». Дублирующее подключение запрещено.`);
      await this.clientFactory(draft.token).createRepository(
        owner, repository, draft.repositoryDescription ?? "", draft.repositoryPrivate ?? true
      );
    }
    const validated = await this.validateDraft(draft);
    const existing = await this.connections.load();
    const tokenResult = await this.resolveTokenId(draft.token, existing);
    const record: ConnectionRecord = {
      id: randomUUID(),
      name: draft.name.trim(),
      description: draft.description?.trim() ?? "",
      owner: draft.owner.trim(),
      repository: draft.repository.trim(),
      branch: validated.repository.defaultBranch,
      localPath: path.resolve(draft.localPath),
      tokenId: tokenResult.tokenId,
      enabled: false,
      hidden: false,
      notificationsEnabled: true,
      collapsed: true,
      order: existing.length,
      runtimeStatus: "disabled"
    };
    try {
      await this.connections.save([...existing, record]);
      return record;
    } catch (error) {
      if (tokenResult.created) await this.tokens.delete(tokenResult.tokenId);
      throw error;
    }
  }

  async update(id: string, changes: Partial<ConnectionDraft>): Promise<ConnectionRecord> {
    const existing = await this.connections.load();
    const current = existing.find(item => item.id === id);
    if (!current) throw new Error("Подключение не найдено.");

    const token = changes.token?.trim()
      ? changes.token.trim()
      : await this.tokens.read(current.tokenId);
    const draft: ConnectionDraft = {
      name: changes.name ?? current.name,
      description: changes.description ?? current.description,
      owner: changes.owner ?? current.owner,
      repository: changes.repository ?? current.repository,
      localPath: changes.localPath ?? current.localPath,
      token
    };
    const validated = await this.validateDraft(draft, id);
    const tokenResult = changes.token?.trim()
      ? await this.resolveTokenId(token, existing)
      : { tokenId: current.tokenId, created: false };

    const updated: ConnectionRecord = {
      ...current,
      name: draft.name.trim(),
      description: draft.description?.trim() ?? "",
      owner: draft.owner.trim(),
      repository: draft.repository.trim(),
      branch: validated.repository.defaultBranch,
      localPath: path.resolve(draft.localPath),
      tokenId: tokenResult.tokenId,
      ...(current.enabled && current.tokenId !== tokenResult.tokenId ? { runtimeStatus: "starting" as const } : {})
    };
    try {
      await this.connections.save(existing.map(item => item.id === id ? updated : item));
    } catch (error) {
      if (tokenResult.created) await this.tokens.delete(tokenResult.tokenId);
      throw error;
    }
    if (current.tokenId !== updated.tokenId) await this.deleteTokenIfUnused(current.tokenId, [updated, ...existing.filter(item => item.id !== id)]);
    return updated;
  }

  async updatePresentation(id: string, changes: ConnectionPresentationChanges): Promise<ConnectionRecord> {
    const existing = await this.connections.load();
    const current = existing.find(item => item.id === id);
    if (!current) throw new Error("Подключение не найдено.");
    const updated: ConnectionRecord = {
      ...current,
      ...(changes.name === undefined ? {} : { name: changes.name.trim() }),
      ...(changes.hidden === undefined ? {} : { hidden: changes.hidden }),
      ...(changes.notificationsEnabled === undefined ? {} : { notificationsEnabled: changes.notificationsEnabled }),
      ...(changes.collapsed === undefined ? {} : { collapsed: changes.collapsed })
    };
    if (changes.name !== undefined && !updated.name) throw new Error("Название подключения не может быть пустым.");
    if (updated.name.length > 120) throw new Error("Название подключения не должно превышать 120 символов.");
    await this.connections.save(existing.map(item => item.id === id ? updated : item));
    return updated;
  }

  async setEnabled(id: string, enabled: boolean): Promise<ConnectionRecord> {
    const existing = await this.connections.load();
    const current = existing.find(item => item.id === id);
    if (!current) throw new Error("Подключение не найдено.");
    if (enabled) await this.validateLocalFolder(current.localPath);
    const updated: ConnectionRecord = {
      ...current,
      enabled,
      runtimeStatus: enabled ? "starting" : "disabled"
    };
    await this.connections.save(existing.map(item => item.id === id ? updated : item));
    return updated;
  }

  async setAllCollapsed(collapsed: boolean): Promise<void> {
    const existing = await this.connections.load();
    await this.connections.save(existing.map(item => ({ ...item, collapsed })));
  }

  async reorder(ids: string[]): Promise<void> {
    const existing = await this.connections.load();
    if (new Set(ids).size !== ids.length) throw new Error("Список порядка содержит повторяющиеся подключения.");
    const ordered = [...existing].sort((a, b) => a.order - b.order);
    const selected = new Set(ids);
    if (ids.some(id => !ordered.some(item => item.id === id))) {
      throw new Error("Список порядка содержит неизвестное подключение.");
    }
    let cursor = 0;
    const reordered = ordered.map(item => {
      if (!selected.has(item.id)) return item;
      const nextId = ids[cursor++];
      return ordered.find(record => record.id === nextId)!;
    });
    await this.connections.save(reordered.map((item, index) => ({ ...item, order: index })));
  }

  async remove(id: string): Promise<void> {
    const existing = await this.connections.load();
    const removed = existing.find(item => item.id === id);
    if (!removed) return;
    const remaining = existing.filter(item => item.id !== id);
    await this.connections.save(remaining);
    await this.deleteTokenIfUnused(removed.tokenId, remaining);
  }

  private async resolveTokenId(
    token: string,
    records: readonly ConnectionRecord[]
  ): Promise<{ tokenId: string; created: boolean }> {
    for (const record of records) {
      try {
        if (await this.tokens.read(record.tokenId) === token.trim()) {
          return { tokenId: record.tokenId, created: false };
        }
      } catch {
        // A missing/broken token is handled by normal connection validation.
      }
    }
    const tokenId = this.tokens.createId();
    await this.tokens.save(tokenId, token);
    return { tokenId, created: true };
  }

  private async deleteTokenIfUnused(tokenId: string, records: readonly ConnectionRecord[]): Promise<void> {
    if (!records.some(record => record.tokenId === tokenId)) {
      await this.tokens.delete(tokenId);
    }
  }
}

function normalizeLocalPath(value: string): string {
  return path.resolve(value).replace(/[\\/]+$/, "").toLocaleLowerCase("en-US");
}
