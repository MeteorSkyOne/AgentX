import type { PluginSqlHandle } from "@agentx/plugin-sdk";
import { newId } from "@agentx/protocol";
import {
  DEFAULT_DIAGRAMS_LIMIT,
  type DiagramFormat,
  type DiagramListResponse,
  type DiagramRecord,
  MAX_DIAGRAMS_LIMIT,
  MAX_DIAGRAMS_PER_PROJECT,
} from "../schema.ts";

interface DiagramRow {
  id: string;
  org_id: string;
  project_id: string;
  title: string;
  format: string;
  source: string;
  description: string;
  version: number;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
}

interface CountRow {
  total_count: number;
}

function toDiagramRecord(row: DiagramRow): DiagramRecord {
  const format: DiagramFormat = row.format === "d2" ? "d2" : "mermaid";
  return {
    id: row.id,
    orgId: row.org_id,
    projectId: row.project_id,
    title: row.title,
    format,
    source: row.source,
    description: row.description,
    version: row.version,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class DiagramLimitError extends Error {
  readonly code = "diagram_limit_reached";
  constructor(limit: number) {
    super(`Project diagram limit reached (max ${limit})`);
    this.name = "DiagramLimitError";
  }
}

export class DiagramVersionConflictError extends Error {
  readonly code = "version_conflict";
  readonly current: DiagramRecord;
  constructor(current: DiagramRecord) {
    super(`Diagram version conflict: current version is ${current.version}`);
    this.name = "DiagramVersionConflictError";
    this.current = current;
  }
}

export class DiagramsStore {
  private readonly sql: PluginSqlHandle;

  constructor(sql: PluginSqlHandle) {
    this.sql = sql;
  }

  get isClosed(): boolean {
    return this.sql.isClosed;
  }

  listByProject(
    orgId: string,
    projectId: string,
    options: { limit?: number; offset?: number; format?: DiagramFormat } = {},
  ): DiagramListResponse {
    const limit = Math.max(
      1,
      Math.min(MAX_DIAGRAMS_LIMIT, options.limit ?? DEFAULT_DIAGRAMS_LIMIT),
    );
    const offset = Math.max(0, options.offset ?? 0);
    const format = options.format;
    const countRow =
      format !== undefined
        ? this.sql.get<CountRow>(
            `SELECT COUNT(*) AS total_count
             FROM p_diagrams_items
             WHERE org_id = ? AND project_id = ? AND format = ?`,
            orgId,
            projectId,
            format,
          )
        : this.sql.get<CountRow>(
            `SELECT COUNT(*) AS total_count
             FROM p_diagrams_items
             WHERE org_id = ? AND project_id = ?`,
            orgId,
            projectId,
          );

    const rows =
      format !== undefined
        ? this.sql.all<DiagramRow>(
            `SELECT * FROM p_diagrams_items
             WHERE org_id = ? AND project_id = ? AND format = ?
             ORDER BY updated_at DESC, id ASC
             LIMIT ? OFFSET ?`,
            orgId,
            projectId,
            format,
            limit,
            offset,
          )
        : this.sql.all<DiagramRow>(
            `SELECT * FROM p_diagrams_items
             WHERE org_id = ? AND project_id = ?
             ORDER BY updated_at DESC, id ASC
             LIMIT ? OFFSET ?`,
            orgId,
            projectId,
            limit,
            offset,
          );

    const totalCount = countRow?.total_count ?? 0;
    const diagrams = rows.map(toDiagramRecord);
    return {
      projectId,
      diagrams,
      totalCount,
      offset,
      hasMore: offset + diagrams.length < totalCount,
    };
  }

  getById(diagramId: string): DiagramRecord | null {
    const row = this.sql.get<DiagramRow>("SELECT * FROM p_diagrams_items WHERE id = ?", diagramId);
    return row ? toDiagramRecord(row) : null;
  }

  getByIdInOrg(orgId: string, diagramId: string): DiagramRecord | null {
    const row = this.sql.get<DiagramRow>(
      "SELECT * FROM p_diagrams_items WHERE id = ? AND org_id = ?",
      diagramId,
      orgId,
    );
    return row ? toDiagramRecord(row) : null;
  }

  create(params: {
    orgId: string;
    projectId: string;
    title: string;
    format: DiagramFormat;
    source: string;
    description: string;
    userId: string;
    now: number;
  }): DiagramRecord {
    return this.sql.transaction((tx) => {
      const countRow = tx.get<CountRow>(
        "SELECT COUNT(*) AS total_count FROM p_diagrams_items WHERE org_id = ? AND project_id = ?",
        params.orgId,
        params.projectId,
      );
      if ((countRow?.total_count ?? 0) >= MAX_DIAGRAMS_PER_PROJECT) {
        throw new DiagramLimitError(MAX_DIAGRAMS_PER_PROJECT);
      }

      const id = newId("dgm");
      tx.run(
        `INSERT INTO p_diagrams_items (
           id, org_id, project_id, title, format, source, description,
           version, created_by, updated_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        id,
        params.orgId,
        params.projectId,
        params.title,
        params.format,
        params.source,
        params.description,
        params.userId,
        params.userId,
        params.now,
        params.now,
      );

      const created = tx.get<DiagramRow>(
        "SELECT * FROM p_diagrams_items WHERE id = ? AND org_id = ?",
        id,
        params.orgId,
      );
      if (!created) {
        throw new Error("Failed to read created diagram");
      }
      return toDiagramRecord(created);
    });
  }

  update(params: {
    orgId: string;
    diagramId: string;
    title?: string;
    format?: DiagramFormat;
    source?: string;
    description?: string;
    expectedVersion?: number;
    userId: string;
    now: number;
  }): DiagramRecord | null {
    return this.sql.transaction((tx) => {
      const existingRow = tx.get<DiagramRow>(
        "SELECT * FROM p_diagrams_items WHERE id = ? AND org_id = ?",
        params.diagramId,
        params.orgId,
      );
      if (!existingRow) return null;

      const existing = toDiagramRecord(existingRow);
      if (params.expectedVersion !== undefined && existing.version !== params.expectedVersion) {
        throw new DiagramVersionConflictError(existing);
      }

      const nextTitle = params.title ?? existing.title;
      const nextFormat = params.format ?? existing.format;
      const nextSource = params.source ?? existing.source;
      const nextDescription = params.description ?? existing.description;
      const nextVersion = existing.version + 1;

      tx.run(
        `UPDATE p_diagrams_items
         SET title = ?, format = ?, source = ?, description = ?,
             version = ?, updated_by = ?, updated_at = ?
         WHERE id = ? AND org_id = ?`,
        nextTitle,
        nextFormat,
        nextSource,
        nextDescription,
        nextVersion,
        params.userId,
        params.now,
        params.diagramId,
        params.orgId,
      );

      const updated = tx.get<DiagramRow>(
        "SELECT * FROM p_diagrams_items WHERE id = ? AND org_id = ?",
        params.diagramId,
        params.orgId,
      );
      return updated ? toDiagramRecord(updated) : null;
    });
  }

  delete(orgId: string, diagramId: string): boolean {
    const res = this.sql.run(
      "DELETE FROM p_diagrams_items WHERE id = ? AND org_id = ?",
      diagramId,
      orgId,
    );
    return res.changes > 0;
  }
}
