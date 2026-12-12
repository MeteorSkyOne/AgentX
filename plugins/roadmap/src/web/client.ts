import { hc } from "hono/client";
import type { RoadmapRoutes } from "../server/routes.ts";

export function createRoadmapClient(baseUrl: string, token?: string | null) {
  return hc<RoadmapRoutes>(baseUrl, {
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
}

export type RoadmapClient = ReturnType<typeof createRoadmapClient>;
