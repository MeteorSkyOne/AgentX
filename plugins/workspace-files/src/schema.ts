import { z } from "zod";

export const WORKSPACE_FILES_PLUGIN_ID = "@agentx/plugin-workspace-files";

export const WorkspaceEntryTypeSchema = z.enum(["file", "directory", "symlink"]);
export type WorkspaceEntryType = z.infer<typeof WorkspaceEntryTypeSchema>;

export const WorkspaceTreeEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: WorkspaceEntryTypeSchema,
  size: z.number().int().nonnegative(),
  modifiedAt: z.number().int().nonnegative(),
  hasChildren: z.boolean().optional(),
});
export type WorkspaceTreeEntry = z.infer<typeof WorkspaceTreeEntrySchema>;

export const WorkspaceTreeResponseSchema = z.object({
  workspaceId: z.string(),
  path: z.string(),
  entries: z.array(WorkspaceTreeEntrySchema),
  truncated: z.boolean(),
});
export type WorkspaceTreeResponse = z.infer<typeof WorkspaceTreeResponseSchema>;

export const WorkspaceFileEncodingSchema = z.enum(["utf-8", "binary", "unsupported"]);
export type WorkspaceFileEncoding = z.infer<typeof WorkspaceFileEncodingSchema>;

export const WorkspaceLineEndingSchema = z.enum(["lf", "crlf", "mixed"]);
export type WorkspaceLineEnding = z.infer<typeof WorkspaceLineEndingSchema>;

export const WorkspaceFileResponseSchema = z.object({
  workspaceId: z.string(),
  path: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  modifiedAt: z.number().int().nonnegative(),
  contentType: z.string(),
  isBinary: z.boolean(),
  editable: z.boolean(),
  encoding: WorkspaceFileEncodingSchema,
  hasBom: z.boolean(),
  lineEnding: WorkspaceLineEndingSchema,
  content: z.string(),
});
export type WorkspaceFileResponse = z.infer<typeof WorkspaceFileResponseSchema>;

export const PutWorkspaceFileInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  hasBom: z.boolean().optional(),
  lineEnding: WorkspaceLineEndingSchema.optional(),
});
export type PutWorkspaceFileInput = z.infer<typeof PutWorkspaceFileInputSchema>;

export const CreateWorkspaceEntryInputSchema = z.object({
  path: z.string().min(1),
  type: z.enum(["file", "directory"]),
  content: z.string().optional(),
});
export type CreateWorkspaceEntryInput = z.infer<typeof CreateWorkspaceEntryInputSchema>;

export const MoveWorkspaceEntryInputSchema = z.object({
  fromPath: z.string().min(1),
  toPath: z.string().min(1),
});
export type MoveWorkspaceEntryInput = z.infer<typeof MoveWorkspaceEntryInputSchema>;

export const WorkspaceSearchResultSchema = z.object({
  path: z.string(),
  name: z.string(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  preview: z.string().optional(),
});
export type WorkspaceSearchResult = z.infer<typeof WorkspaceSearchResultSchema>;

export const WorkspaceSearchResponseSchema = z.object({
  workspaceId: z.string(),
  query: z.string(),
  mode: z.enum(["files", "content"]),
  results: z.array(WorkspaceSearchResultSchema),
  truncated: z.boolean(),
});
export type WorkspaceSearchResponse = z.infer<typeof WorkspaceSearchResponseSchema>;

export const GitChangedFileSchema = z.object({
  path: z.string(),
  status: z.string(),
  origPath: z.string().optional(),
});
export type GitChangedFile = z.infer<typeof GitChangedFileSchema>;

export const WorkspaceGitStatusResponseSchema = z.object({
  workspaceId: z.string(),
  isGitRepo: z.boolean(),
  branch: z.string(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  staged: z.array(GitChangedFileSchema),
  unstaged: z.array(GitChangedFileSchema),
  untracked: z.array(z.string()),
});
export type WorkspaceGitStatusResponse = z.infer<typeof WorkspaceGitStatusResponseSchema>;

export const WorkspaceGitDiffResponseSchema = z.object({
  workspaceId: z.string(),
  isGitRepo: z.boolean(),
  path: z.string(),
  staged: z.boolean(),
  commit: z.string(),
  diff: z.string(),
  truncated: z.boolean(),
});
export type WorkspaceGitDiffResponse = z.infer<typeof WorkspaceGitDiffResponseSchema>;

export const GitCommitEntrySchema = z.object({
  hash: z.string(),
  shortHash: z.string(),
  author: z.string(),
  date: z.string(),
  subject: z.string(),
});
export type GitCommitEntry = z.infer<typeof GitCommitEntrySchema>;

export const WorkspaceGitHistoryResponseSchema = z.object({
  workspaceId: z.string(),
  isGitRepo: z.boolean(),
  commits: z.array(GitCommitEntrySchema),
});
export type WorkspaceGitHistoryResponse = z.infer<typeof WorkspaceGitHistoryResponseSchema>;
