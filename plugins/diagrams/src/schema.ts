import { z } from "zod";

export const DIAGRAMS_PLUGIN_ID = "diagrams";

export const DIAGRAM_FORMATS = ["mermaid", "d2"] as const;
export const DiagramFormatSchema = z.enum(DIAGRAM_FORMATS);
export type DiagramFormat = z.infer<typeof DiagramFormatSchema>;

export const MAX_DIAGRAMS_PER_PROJECT = 200;
export const MAX_DIAGRAM_TITLE_LENGTH = 160;
export const MAX_DIAGRAM_DESCRIPTION_LENGTH = 500;
export const MAX_DIAGRAM_SOURCE_BYTES = 128 * 1024;
export const MAX_DIAGRAM_SVG_BYTES = 2 * 1024 * 1024;
export const DEFAULT_DIAGRAMS_LIMIT = 100;
export const MAX_DIAGRAMS_LIMIT = 200;

const NonEmptyIdSchema = z.string().min(1);
const TimestampMsSchema = z.number().int().nonnegative();

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export const DiagramSourceSchema = z
  .string()
  .refine((val) => val.trim().length > 0, "Diagram source is required")
  .refine(
    (val) => utf8ByteLength(val) <= MAX_DIAGRAM_SOURCE_BYTES,
    `Diagram source exceeds ${MAX_DIAGRAM_SOURCE_BYTES} bytes`,
  );

export const DiagramRecordSchema = z.object({
  id: NonEmptyIdSchema,
  orgId: NonEmptyIdSchema,
  projectId: NonEmptyIdSchema,
  title: z.string().min(1).max(MAX_DIAGRAM_TITLE_LENGTH),
  format: DiagramFormatSchema,
  source: z.string(),
  description: z.string().max(MAX_DIAGRAM_DESCRIPTION_LENGTH),
  version: z.number().int().positive(),
  createdBy: z.string(),
  updatedBy: z.string(),
  createdAt: TimestampMsSchema,
  updatedAt: TimestampMsSchema,
});
export type DiagramRecord = z.infer<typeof DiagramRecordSchema>;

export const DiagramListResponseSchema = z.object({
  projectId: NonEmptyIdSchema,
  diagrams: z.array(DiagramRecordSchema),
  totalCount: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type DiagramListResponse = z.infer<typeof DiagramListResponseSchema>;

export const CreateDiagramInputSchema = z.object({
  title: z.string().trim().min(1).max(MAX_DIAGRAM_TITLE_LENGTH),
  format: DiagramFormatSchema.default("mermaid"),
  source: DiagramSourceSchema,
  description: z.string().trim().max(MAX_DIAGRAM_DESCRIPTION_LENGTH).default(""),
});
export type CreateDiagramInput = z.infer<typeof CreateDiagramInputSchema>;

export const UpdateDiagramInputSchema = z
  .object({
    title: z.string().trim().min(1).max(MAX_DIAGRAM_TITLE_LENGTH).optional(),
    format: DiagramFormatSchema.optional(),
    source: DiagramSourceSchema.optional(),
    description: z.string().trim().max(MAX_DIAGRAM_DESCRIPTION_LENGTH).optional(),
    expectedVersion: z.number().int().positive().optional(),
  })
  .refine(
    (val) =>
      val.title !== undefined ||
      val.format !== undefined ||
      val.source !== undefined ||
      val.description !== undefined,
    "At least one field must be provided to update a diagram",
  );
export type UpdateDiagramInput = z.infer<typeof UpdateDiagramInputSchema>;

export const RenderDiagramInputSchema = z.object({
  format: DiagramFormatSchema,
  source: DiagramSourceSchema,
  projectId: NonEmptyIdSchema.optional(),
});
export type RenderDiagramInput = z.infer<typeof RenderDiagramInputSchema>;

export const RenderDiagramResponseSchema = z.object({
  format: DiagramFormatSchema,
  svg: z.string(),
  cached: z.boolean(),
});
export type RenderDiagramResponse = z.infer<typeof RenderDiagramResponseSchema>;
