import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APP_SETTINGS, type ConnectionRecord, type DiagnosticsReport } from "@github-pk/shared";
import { GitHubApiError } from "@github-pk/providers";
import {
  DiagnosticsService,
  renderDiagnosticsText,
  writeDiagnosticsReport,
  type DiagnosticsGitHubClient
} from "../src/main/diagnostics-service.js";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = ""; });

function connection(localPath: string): ConnectionRecord {
  return {
    id: "connection-1", name: "Основной", description: "", owner: "owner", repository: "repo",
    branch: "main", localPath, tokenId: "token-1", enabled: false, hidden: false,
    notificationsEnabled: true, collapsed: false, order: 0, runtimeStatus: "disabled"
  };
}

function fakeClient(overrides: Partial<Record<keyof DiagnosticsGitHubClient, unknown>> = {}) {
  return {
    validateToken: vi.fn(async () => ({ login: "tester", id: 1 })),
    getRepository: vi.fn(async () => ({
      archived: false, default_branch: "main", permissions: { push: true }
    })),
    getBranchRef: vi.fn(async () => ({ sha: "abc123" })),
    ...overrides
  } as unknown as DiagnosticsGitHubClient;
}

function service(options: {
  dataRoot: string;
  localPath?: string;
  connections?: ConnectionRecord[];
  token?: string;
  tokenError?: boolean;
  client?: DiagnosticsGitHubClient;
  settingsError?: boolean;
  clientFactory?: (token: string) => DiagnosticsGitHubClient;
}) {
  const localPath = options.localPath ?? root;
  return new DiagnosticsService({
    dataRoot: options.dataRoot,
    appVersion: "0.1.0",
    settingsStore: {
      load: vi.fn(async () => {
        if (options.settingsError) throw new Error("corrupt settings");
        return DEFAULT_APP_SETTINGS;
      })
    } as never,
    connectionStore: {
      load: vi.fn(async () => options.connections ?? [connection(localPath)])
    } as never,
    tokenStore: {
      read: vi.fn(async () => {
        if (options.tokenError) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return options.token ?? "test-token-value";
      })
    } as never,
    clientFactory: options.clientFactory ?? (() => options.client ?? fakeClient()),
    now: () => Date.parse("2026-12-15T12:00:00Z")
  });
}

describe("diagnostics service", () => {
  it("reports successful settings, token, repository and local folder checks", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-diag-"));
    const localPath = path.join(root, "local");
    await mkdir(localPath);
    const token = "github_pat_test_token_1234567890";
    const client = fakeClient();
    const diagnostics = service({
      dataRoot: root, localPath, token,
      clientFactory: vi.fn(() => client)
    });
    const report = await diagnostics.run();

    expect(report.appVersion).toBe("0.1.0");
    expect(report.summary).toEqual({ success: 7, warning: 0, error: 0 });
    expect(report.checks.every(check => check.status === "success")).toBe(true);
    expect(client.validateToken).toHaveBeenCalledOnce();
    expect(client.getRepository).toHaveBeenCalledWith("owner", "repo");
    expect(client.getBranchRef).toHaveBeenCalledWith("owner", "repo", "main");
    expect(renderDiagnosticsText(report)).not.toContain(token);
    expect((await readdir(root)).some(name => name.startsWith(".diagnostics-"))).toBe(false);

    const reportPath = path.join(root, "diagnostics.txt");
    await writeDiagnosticsReport(reportPath, report);
    const raw = await readFile(reportPath);
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = raw.toString("utf8");
    expect(text).toContain("Успешно");
    expect(text).not.toContain(token);
  });

  it("warns and skips GitHub checks when no connections are configured", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-diag-"));
    const clientFactory = vi.fn();
    const diagnostics = service({ dataRoot: root, connections: [], clientFactory });
    const report = await diagnostics.run();
    expect(report.summary).toEqual({ success: 3, warning: 1, error: 0 });
    expect(report.checks.find(check => check.id === "connections-empty")).toMatchObject({
      status: "warning"
    });
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("reports an unreadable token and skips the token's repository checks", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-diag-"));
    const clientFactory = vi.fn();
    const diagnostics = service({ dataRoot: root, tokenError: true, clientFactory });
    const report = await diagnostics.run();
    expect(report.checks.find(check => check.id === "token:token-1")).toMatchObject({
      status: "error", message: "Файл токена отсутствует или нечитаем."
    });
    expect(clientFactory).not.toHaveBeenCalled();
    expect(report.summary.error).toBe(1);
  });

  it("reports an invalid token without exposing its value", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-diag-"));
    const token = "github_pat_invalid_abcdef123456";
    const client = fakeClient({
      validateToken: vi.fn(async () => {
        throw new GitHubApiError("Bad credentials", 401, {});
      })
    });
    const diagnostics = service({ dataRoot: root, token, clientFactory: () => client });
    const report = await diagnostics.run();
    expect(report.checks.find(check => check.id === "token:token-1")).toMatchObject({
      status: "error", message: "Токен недействителен или истёк."
    });
    expect(client.getRepository).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain(token);
  });

  it("reports repository access failure and does not check the branch", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-diag-"));
    const client = fakeClient({
      getRepository: vi.fn(async () => {
        throw new GitHubApiError("Not Found", 404, {});
      })
    });
    const diagnostics = service({ dataRoot: root, clientFactory: () => client });
    const report = await diagnostics.run();
    expect(report.checks.find(check => check.id === "github-repository:connection-1")).toMatchObject({
      status: "error"
    });
    expect(client.getBranchRef).not.toHaveBeenCalled();
  });

  it("warns about archived repository, missing write permission and changed default branch", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-diag-"));
    const client = fakeClient({
      getRepository: vi.fn(async () => ({
        archived: true, default_branch: "develop", permissions: { push: false }
      }))
    });
    const diagnostics = service({ dataRoot: root, clientFactory: () => client });
    const report = await diagnostics.run();
    const repositoryCheck = report.checks.find(check => check.id === "github-repository:connection-1");
    expect(repositoryCheck).toMatchObject({ status: "warning" });
    expect(repositoryCheck?.message).toContain("архивирован");
    expect(repositoryCheck?.message).toContain("Основная ветка");
    expect(repositoryCheck?.recommendation).toContain("Contents: Read and write");
    expect(report.checks.find(check => check.id === "github-branch:connection-1")).toMatchObject({
      status: "success"
    });
  });

  it("reports a portable folder write failure and a settings read failure", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-diag-"));
    const notDirectory = path.join(root, "not-a-directory");
    await writeFile(notDirectory, "file");
    const diagnostics = service({
      dataRoot: path.join(notDirectory, "data"),
      localPath: root,
      settingsError: true,
      connections: []
    });
    const report = await diagnostics.run();
    expect(report.checks.find(check => check.id === "portable-folder")).toMatchObject({
      status: "error"
    });
    expect(report.checks.find(check => check.id === "settings")).toMatchObject({
      status: "error"
    });
  });

  it("reports a branch access failure after a successful repository check", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "github-pk-diag-"));
    const client = fakeClient({
      getBranchRef: vi.fn(async () => {
        throw new GitHubApiError("Not Found", 404, {});
      })
    });
    const diagnostics = service({ dataRoot: root, clientFactory: () => client });
    const report = await diagnostics.run();
    expect(report.checks.find(check => check.id === "github-branch:connection-1")).toMatchObject({
      status: "error"
    });
    expect(report.checks.find(check => check.id === "github-repository:connection-1")).toMatchObject({
      status: "success"
    });
  });
});
