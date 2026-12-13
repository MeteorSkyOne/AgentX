import { hc } from "hono/client";
import type {
  CreateDiagramInput,
  DiagramFormat,
  DiagramListResponse,
  DiagramRecord,
  RenderDiagramResponse,
  UpdateDiagramInput,
} from "../schema.ts";
import type { DiagramsRoutes } from "../server/routes.ts";

export class DiagramsApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly current?: DiagramRecord;

  constructor(status: number, code: string, message: string, current?: DiagramRecord) {
    super(message);
    this.name = "DiagramsApiError";
    this.status = status;
    this.code = code;
    this.current = current;
  }
}

async function parseError(res: {
  status: number;
  json(): Promise<unknown>;
}): Promise<DiagramsApiError> {
  try {
    const body = (await res.json()) as {
      error?: string;
      message?: string;
      current?: DiagramRecord;
    };
    const code = body.error ?? `http_${res.status}`;
    const message = body.message ?? body.error ?? `Request failed (${res.status})`;
    return new DiagramsApiError(res.status, code, message, body.current);
  } catch {
    return new DiagramsApiError(res.status, `http_${res.status}`, `Request failed (${res.status})`);
  }
}

export function createDiagramsClient(
  getToken: () => string | null,
  baseUrl = "/api/plugins/diagrams",
) {
  const rpc = hc<DiagramsRoutes>(baseUrl, {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const token = getToken();
      const headers = new Headers(init?.headers);
      if (token && !headers.has("authorization")) {
        headers.set("authorization", `Bearer ${token}`);
      }
      return fetch(input, { ...init, headers });
    },
  });

  return {
    async listDiagrams(
      projectId: string,
      options: { limit?: number; offset?: number; format?: DiagramFormat } = {},
    ): Promise<DiagramListResponse> {
      const query: Record<string, string> = {};
      if (options.limit !== undefined) query.limit = String(options.limit);
      if (options.offset !== undefined) query.offset = String(options.offset);
      if (options.format !== undefined) query.format = options.format;
      const res = await rpc.projects[":projectId"].diagrams.$get({
        param: { projectId },
        query,
      });
      if (!res.ok) throw await parseError(res);
      return (await res.json()) as DiagramListResponse;
    },

    async getDiagram(diagramId: string): Promise<DiagramRecord> {
      const res = await rpc.diagrams[":diagramId"].$get({ param: { diagramId } });
      if (!res.ok) throw await parseError(res);
      const data = (await res.json()) as { diagram: DiagramRecord };
      return data.diagram;
    },

    async createDiagram(projectId: string, input: CreateDiagramInput): Promise<DiagramRecord> {
      const res = await rpc.projects[":projectId"].diagrams.$post({
        param: { projectId },
        json: input,
      });
      if (!res.ok) throw await parseError(res);
      const data = (await res.json()) as { diagram: DiagramRecord };
      return data.diagram;
    },

    async updateDiagram(diagramId: string, input: UpdateDiagramInput): Promise<DiagramRecord> {
      const res = await rpc.diagrams[":diagramId"].$patch({
        param: { diagramId },
        json: input,
      });
      if (!res.ok) throw await parseError(res);
      const data = (await res.json()) as { diagram: DiagramRecord };
      return data.diagram;
    },

    async deleteDiagram(diagramId: string): Promise<{ ok: true; id: string }> {
      const res = await rpc.diagrams[":diagramId"].$delete({ param: { diagramId } });
      if (!res.ok) throw await parseError(res);
      return (await res.json()) as { ok: true; id: string };
    },

    async renderDiagram(
      input: { format: DiagramFormat; source: string; projectId?: string },
      signal?: AbortSignal,
    ): Promise<RenderDiagramResponse> {
      const token = getToken();
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(`${baseUrl}/render`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
        signal,
      });
      if (!res.ok) throw await parseError(res);
      return (await res.json()) as RenderDiagramResponse;
    },
  };
}

export type DiagramsClient = ReturnType<typeof createDiagramsClient>;
