import { hc } from "hono/client";
import type { ScheduledTasksRoutes } from "../server/routes.ts";

export function createScheduledTasksClient(baseUrl: string, token?: string | null) {
  return hc<ScheduledTasksRoutes>(baseUrl, {
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
}

export type ScheduledTasksClient = ReturnType<typeof createScheduledTasksClient>;
