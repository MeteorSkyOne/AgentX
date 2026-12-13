import { existsSync, realpathSync, statSync } from "node:fs";
import type { AuthServiceContract, ChatServiceContract } from "@agentx/plugin-sdk";
import type { Organization, Project, User } from "@agentx/protocol";
import type { McpSetupCommands } from "../schema.ts";
import type { McpBridgeStore } from "./store.ts";

export function createKeyedLock() {
  const locks = new Map<string, Promise<unknown>>();
  return <T>(key: string, fn: () => T | Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => fn());
    locks.set(key, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (locks.get(key) === next) locks.delete(key);
      });
    return next;
  };
}

export function resolveProjectAccess(
  auth: AuthServiceContract,
  chat: ChatServiceContract,
  user: User | undefined,
  projectId: string,
):
  | { ok: true; user: User; project: Project; org: Organization }
  | { ok: false; status: 401 | 404; error: string } {
  if (!user) return { ok: false, status: 401, error: "unauthorized" };
  const project = chat.getProject(projectId);
  if (!project) return { ok: false, status: 404, error: "project_not_found" };
  const orgs = auth.listOrganizationsForUser(user.id);
  const org = orgs.find((o) => o.id === project.orgId);
  if (!org) return { ok: false, status: 404, error: "project_not_found" };
  return { ok: true, user, project, org };
}

export function resolveServerAccess(
  auth: AuthServiceContract,
  store: McpBridgeStore,
  user: User | undefined,
  serverId: string,
):
  | {
      ok: true;
      user: User;
      org: Organization;
      server: NonNullable<ReturnType<McpBridgeStore["getServerById"]>>;
    }
  | { ok: false; status: 401 | 404; error: string } {
  if (!user) return { ok: false, status: 401, error: "unauthorized" };
  const server = store.getServerById(serverId);
  if (!server) return { ok: false, status: 404, error: "server_not_found" };
  const orgs = auth.listOrganizationsForUser(user.id);
  const org = orgs.find((o) => o.id === server.orgId);
  if (!org) return { ok: false, status: 404, error: "server_not_found" };
  return { ok: true, user, org, server };
}

const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_./:@+-]+$/;

export function shellQuoteArg(value: string): string {
  if (SAFE_SHELL_TOKEN_RE.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function readHostUser(env: unknown): User | undefined {
  const envObj = env as { hostVars?: { user?: User } } | undefined;
  return envObj?.hostVars?.user;
}

export function buildSetupCommands(
  projectId: string,
  orgId: string,
  dbPath?: string,
  dataDir?: string,
): McpSetupCommands {
  const parts = ["agentx", "mcp"];
  if (dbPath && dbPath !== ":memory:") {
    parts.push("--db", shellQuoteArg(dbPath));
  }
  if (dataDir?.trim()) {
    parts.push("--data-dir", shellQuoteArg(dataDir.trim()));
  }
  parts.push("--org", shellQuoteArg(orgId), "--project", shellQuoteArg(projectId));
  const baseCmd = parts.join(" ");
  return {
    command: baseCmd,
    claudeCommand: `claude mcp add agentx -- ${baseCmd}`,
    codexCommand: `codex mcp add agentx -- ${baseCmd}`,
    piCommand: `pi mcp add agentx -- ${baseCmd}`,
    agyCommand: `agy mcp add agentx -- ${baseCmd}`,
  };
}

export function resolveOptionalWorkspacePath(
  chat: ChatServiceContract,
  orgId: string,
  workspaceId: string | null | undefined,
): { workspaceId?: string; workspacePath?: string; error?: string } {
  if (!workspaceId) return {};
  const ws = chat.getWorkspace(workspaceId);
  if (!ws || ws.orgId !== orgId) {
    return { error: "Workspace not found in organization" };
  }
  if (!existsSync(ws.path)) {
    return { error: `Workspace path does not exist: ${ws.path}` };
  }
  const realPath = realpathSync(ws.path);
  if (!statSync(realPath).isDirectory()) {
    return { error: `Workspace path is not a directory: ${realPath}` };
  }
  return { workspaceId: ws.id, workspacePath: realPath };
}
