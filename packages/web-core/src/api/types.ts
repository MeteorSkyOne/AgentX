import type {
  AgentEnvPatch,
  AgentFlags,
  AgentMcpConfig,
  Attachment,
  ConversationType,
  Message,
  SystemPromptMode,
} from "@agentx/protocol";

export interface UploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface SendMessageOptions {
  replyToId?: string | null;
  files?: File[];
  onUploadProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

export interface CreateThreadOptions {
  title: string;
  body?: string;
  files?: File[];
  onUploadProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

export interface ProcessItemDetail {
  item: Record<string, unknown>;
  result?: Record<string, unknown>;
}

export interface SubagentStopRequest {
  agentId?: string;
  runId?: string;
  subagentId?: string;
}

export interface ProjectPatchBody {
  name?: string;
  workspaceId?: string;
}

export interface ChannelPatchBody {
  name?: string;
  settings?: {
    teamMaxBatches?: number;
    teamMaxRuns?: number;
  };
}

export interface ThreadPatchBody {
  title?: string;
  archived?: boolean;
}

export interface AgentPatchBody {
  name?: string;
  handle?: string;
  kind?: string;
  description?: string;
  systemPrompt?: string;
  systemPromptMode?: SystemPromptMode;
  model?: string;
  effort?: string;
  defaultWorkspaceId?: string | null;
  flags?: Partial<AgentFlags>;
  mcpConfig?: AgentMcpConfig;
  runtimeConfig?: Record<string, unknown>;
  env?: Record<string, string>;
  envPatch?: AgentEnvPatch;
}

export interface ConversationMemberInput {
  agentId: string;
  runWorkspaceId?: string | null;
}

export type SendMessageFn = (
  type: ConversationType,
  id: string,
  body: string,
  opts?: SendMessageOptions,
) => Promise<Message>;

export type AttachmentSummary = Pick<
  Attachment,
  "id" | "filename" | "contentType" | "kind" | "sizeBytes"
>;
