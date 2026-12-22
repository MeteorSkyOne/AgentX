import { z } from "zod";

export const WORKSPACE_FILES_PLUGIN_ID = "@agentx/plugin-workspace-files";

export const MAX_WORKSPACE_UPLOAD_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_WORKSPACE_UPLOAD_BATCH_BYTES = 64 * 1024 * 1024;
export const MAX_WORKSPACE_UPLOAD_FILES = 100;

export const WorkspaceEntryTypeSchema = z.enum(["file", "directory", "symlink"]);
export type WorkspaceEntryType = z.infer<typeof WorkspaceEntryTypeSchema>;

export const WorkspaceTreeEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: WorkspaceEntryTypeSchema,
  targetType: z.enum(["file", "directory"]).optional(),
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

export const WorkspaceUploadResponseSchema = z.object({
  workspaceId: z.string(),
  targetDir: z.string(),
  entries: z.array(WorkspaceTreeEntrySchema),
});
export type WorkspaceUploadResponse = z.infer<typeof WorkspaceUploadResponseSchema>;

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

export const WorkspaceGitScopeSchema = z.enum(["working_tree", "branch", "commit"]);
export type WorkspaceGitScope = z.infer<typeof WorkspaceGitScopeSchema>;

export const WorkspaceGitChangeSchema = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  status: z.string(),
});
export type WorkspaceGitChange = z.infer<typeof WorkspaceGitChangeSchema>;

export const WorkspaceGitStatusResponseSchema = z.object({
  workspaceId: z.string(),
  isGitRepo: z.boolean(),
  branch: z.string(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  staged: z.array(GitChangedFileSchema),
  unstaged: z.array(GitChangedFileSchema),
  untracked: z.array(z.string()),
  branches: z.array(z.string()).optional(),
  scope: WorkspaceGitScopeSchema.optional(),
  base: z.string().optional(),
  target: z.string().optional(),
  compare: z.string().optional(),
  commit: z.string().optional(),
  changes: z.array(WorkspaceGitChangeSchema).optional(),
});
export type WorkspaceGitStatusResponse = z.infer<typeof WorkspaceGitStatusResponseSchema>;

export const GitDiffPayloadSchema = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  status: z.string(),
  scope: WorkspaceGitScopeSchema,
  original: z.string(),
  modified: z.string(),
  diff: z.string(),
  isBinary: z.boolean(),
});
export type GitDiffPayload = z.infer<typeof GitDiffPayloadSchema>;

export const WorkspaceGitDiffResponseSchema = GitDiffPayloadSchema.extend({
  workspaceId: z.string(),
  isGitRepo: z.boolean(),
  staged: z.boolean(),
  commit: z.string(),
  base: z.string().optional(),
  target: z.string().optional(),
  compare: z.string().optional(),
  branch: z.string().optional(),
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
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  branch: z.string().optional(),
});
export type WorkspaceGitHistoryResponse = z.infer<typeof WorkspaceGitHistoryResponseSchema>;
