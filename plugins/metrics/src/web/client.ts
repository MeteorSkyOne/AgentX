import { hc } from "hono/client";
import type { MetricsRoutes } from "../server/routes.ts";

export function createMetricsClient(baseUrl: string, token?: string | null) {
  return hc<MetricsRoutes>(baseUrl, {
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
}

export type MetricsClient = ReturnType<typeof createMetricsClient>;
