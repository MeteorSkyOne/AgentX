import { z } from "zod";

export const TERMINAL_PLUGIN_ID = "@agentx/plugin-terminal";

export const DEFAULT_TERMINAL_COLS = 80;
export const DEFAULT_TERMINAL_ROWS = 24;
export const MIN_TERMINAL_COLS = 10;
export const MAX_TERMINAL_COLS = 500;
export const MIN_TERMINAL_ROWS = 4;
export const MAX_TERMINAL_ROWS = 200;
export const MAX_TERMINAL_SESSIONS_PER_WORKSPACE = 8;
export const MAX_TERMINAL_REPLAY_BYTES = 1024 * 1024;
export const MAX_TERMINAL_INPUT_BYTES = 64 * 1024;
export const MAX_TERMINAL_TITLE_CHARS = 80;
export const DEFAULT_TERMINAL_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export const TerminalSessionStatusSchema = z.enum(["running", "exited"]);
export type TerminalSessionStatus = z.infer<typeof TerminalSessionStatusSchema>;

export const TerminalSessionSummarySchema = z.object({
  id: z.string(),
  orgId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  shell: z.string(),
  cwd: z.string(),
  status: TerminalSessionStatusSchema,
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  exitCode: z.number().int().nullable(),
  error: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  lastActiveAt: z.number().int().nonnegative(),
  exitedAt: z.number().int().nonnegative().nullable(),
  latestSeq: z.number().int().nonnegative(),
});
export type TerminalSessionSummary = z.infer<typeof TerminalSessionSummarySchema>;

export const CreateTerminalInputSchema = z.object({
  title: z
    .string()
    .max(MAX_TERMINAL_TITLE_CHARS * 2)
    .optional(),
  cols: z.number().int().min(MIN_TERMINAL_COLS).max(MAX_TERMINAL_COLS).optional(),
  rows: z.number().int().min(MIN_TERMINAL_ROWS).max(MAX_TERMINAL_ROWS).optional(),
});
export type CreateTerminalInput = z.infer<typeof CreateTerminalInputSchema>;

export function hasTerminalControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export const RenameTerminalInputSchema = z.object({
  title: z
    .string()
    .min(1)
    .max(MAX_TERMINAL_TITLE_CHARS * 2)
    .refine((val) => val.trim().length > 0, "Terminal title cannot be empty")
    .refine(
      (val) => !hasTerminalControlChars(val),
      "Terminal title contains invalid control characters",
    ),
});
export type RenameTerminalInput = z.infer<typeof RenameTerminalInputSchema>;

export const TerminalInputPayloadSchema = z.object({
  data: z.string().min(1),
  encoding: z.enum(["utf8", "base64"]).optional(),
});
export type TerminalInputPayload = z.infer<typeof TerminalInputPayloadSchema>;

export const TerminalResizePayloadSchema = z.object({
  cols: z.number().int().min(MIN_TERMINAL_COLS).max(MAX_TERMINAL_COLS),
  rows: z.number().int().min(MIN_TERMINAL_ROWS).max(MAX_TERMINAL_ROWS),
});
export type TerminalResizePayload = z.infer<typeof TerminalResizePayloadSchema>;

export const TerminalFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    session: TerminalSessionSummarySchema,
    historyTruncated: z.boolean(),
  }),
  z.object({
    type: z.literal("replay"),
    session: TerminalSessionSummarySchema,
    historyTruncated: z.boolean(),
    history: z.array(
      z.object({
        seq: z.number().int().positive(),
        data: z.string(),
      }),
    ),
  }),
  z.object({
    type: z.literal("output"),
    seq: z.number().int().positive(),
    data: z.string(),
  }),
  z.object({
    type: z.literal("resized"),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("exit"),
    exitCode: z.number().int().nullable(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
]);
export type TerminalFrame = z.infer<typeof TerminalFrameSchema>;

export const TerminalWsClientFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("input"),
    data: z.string(),
    encoding: z.enum(["utf8", "base64"]).optional(),
  }),
  z.object({
    type: z.literal("resize"),
    cols: z.number().int().min(MIN_TERMINAL_COLS).max(MAX_TERMINAL_COLS),
    rows: z.number().int().min(MIN_TERMINAL_ROWS).max(MAX_TERMINAL_ROWS),
  }),
  z.object({
    type: z.literal("rename"),
    title: z
      .string()
      .min(1)
      .max(MAX_TERMINAL_TITLE_CHARS * 2)
      .refine((val) => val.trim().length > 0, "Terminal title cannot be empty")
      .refine(
        (val) => !hasTerminalControlChars(val),
        "Terminal title contains invalid control characters",
      ),
  }),
]);
export type TerminalWsClientFrame = z.infer<typeof TerminalWsClientFrameSchema>;

export const TerminalSessionListResponseSchema = z.object({
  workspaceId: z.string(),
  sessions: z.array(TerminalSessionSummarySchema),
});
export type TerminalSessionListResponse = z.infer<typeof TerminalSessionListResponseSchema>;
