import type {
  AuthServiceContract,
  PluginHttpBindings,
  SystemRuntimeServiceContract,
} from "@agentx/plugin-sdk";
import type { User } from "@agentx/protocol";
import { Hono } from "hono";
import { type ServerSettingsService, SystemOpsValidationError } from "./settings.ts";
import type { SystemUpdatesService } from "./updates.ts";

export class SystemOpsHttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 501;

  constructor(status: 400 | 401 | 403 | 404 | 501, message: string) {
    super(message);
    this.name = "SystemOpsHttpError";
    this.status = status;
  }
}

function requireInstanceAdmin(
  c: { env: unknown },
  auth: AuthServiceContract,
  orgId: string,
): { user: User; orgId: string; bindings: PluginHttpBindings } {
  const bindings = c.env as PluginHttpBindings | undefined;
  const user = bindings?.hostVars?.user;
  if (!bindings || !user) {
    throw new SystemOpsHttpError(401, "unauthorized");
  }
  if (!auth.isOrgMember(user.id, orgId)) {
    throw new SystemOpsHttpError(404, "organization not found");
  }
  const isRoot = auth.isInstanceAdmin ? auth.isInstanceAdmin(user.id) : false;
  if (!isRoot) {
    throw new SystemOpsHttpError(403, "instance admin role required");
  }
  return { user, orgId, bindings };
}

async function readJsonBody(req: Request, allowEmpty = false): Promise<unknown> {
  const text = await req.text();
  if (!text.trim()) {
    if (allowEmpty) return {};
    throw new SystemOpsHttpError(400, "Request body is required");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SystemOpsHttpError(400, "Malformed JSON body");
  }
}

export interface CreateSystemOpsRouterDeps {
  auth: AuthServiceContract;
  settingsService: ServerSettingsService;
  updatesService: SystemUpdatesService;
  systemRuntime: SystemRuntimeServiceContract;
}

export function createSystemOpsRouter(deps: CreateSystemOpsRouterDeps) {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof SystemOpsHttpError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof SystemOpsValidationError) {
      return c.json({ error: err.message }, 400);
    }
    return c.json({ error: "Internal system-ops error" }, 500);
  });

  const routes = app
    .get("/orgs/:orgId/server-settings", (c) => {
      const { orgId } = requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      return c.json(deps.settingsService.getSettings(orgId));
    })
    .put("/orgs/:orgId/server-settings", async (c) => {
      const { orgId } = requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      const body = await readJsonBody(c.req.raw);
      return c.json(deps.settingsService.updateSettings(orgId, body));
    })
    .post("/orgs/:orgId/server-settings/restart", async (c) => {
      requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      const supported = await deps.systemRuntime.requestRestart();
      if (!supported) {
        throw new SystemOpsHttpError(501, "Server restart is not supported in this runtime");
      }
      return c.json({ restarting: true });
    })
    .get("/orgs/:orgId/tool-updates", (c) => {
      requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      return c.json(deps.updatesService.getToolUpdatesOverview());
    })
    .put("/orgs/:orgId/tool-updates/settings", async (c) => {
      requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      const body = await readJsonBody(c.req.raw);
      return c.json(deps.updatesService.updateToolUpdateSettings(body));
    })
    .post("/orgs/:orgId/tool-updates/check", async (c) => {
      requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      const body = await readJsonBody(c.req.raw, true);
      return c.json(await deps.updatesService.checkToolUpdates(body, c.req.raw.signal));
    })
    .post("/orgs/:orgId/tool-updates/update", async (c) => {
      requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      const body = await readJsonBody(c.req.raw, true);
      return c.json(await deps.updatesService.runToolUpdates(body, c.req.raw.signal));
    })
    .get("/orgs/:orgId/self-update", (c) => {
      requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      return c.json(deps.updatesService.getSelfUpdateOverview());
    })
    .put("/orgs/:orgId/self-update/settings", async (c) => {
      requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      const body = await readJsonBody(c.req.raw);
      return c.json(deps.updatesService.updateSelfUpdateSettings(body));
    })
    .post("/orgs/:orgId/self-update/check", async (c) => {
      const { bindings } = requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      // The manager bounds GitHub calls and honors client disconnects. Bun's shorter
      // idle timer would close the HTTP response while a release is downloading.
      bindings.setRequestIdleTimeout?.(0);
      return c.json(await deps.updatesService.checkSelfUpdate(c.req.raw.signal));
    })
    .post("/orgs/:orgId/self-update/update", async (c) => {
      const { bindings } = requireInstanceAdmin(c, deps.auth, c.req.param("orgId"));
      bindings.setRequestIdleTimeout?.(0);
      return c.json(await deps.updatesService.runSelfUpdate(c.req.raw.signal));
    });

  return routes;
}

export type SystemOpsRoutes = ReturnType<typeof createSystemOpsRouter>;
