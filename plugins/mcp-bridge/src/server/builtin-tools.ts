import type {
  AuthServiceContract,
  ChatServiceContract,
  McpToolExecutionContext,
  McpToolRegistration,
} from "@agentx/plugin-sdk";
import type { Message, Thread } from "@agentx/protocol";
import { MCP_BRIDGE_PLUGIN_ID, type McpToolCallResult } from "../schema.ts";
import { makeToolError, makeToolText, readAttachmentForMcp } from "./attachments.ts";
import {
  buildTranscriptPost,
  DEFAULT_PAGE_SIZE,
  DEFAULT_SEARCH_LIMIT,
  MAX_PAGE_BYTES,
  MAX_PAGE_SIZE,
  MAX_SEARCH_LIMIT,
  renderTranscriptPage,
  searchTranscriptPost,
} from "./transcript.ts";

export interface BuiltinToolsDeps {
  chat: ChatServiceContract;
  auth: AuthServiceContract;
  dataDir?: string;
}

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, openWorldHint: false } as const;

function parseOptionalIntArg(
  value: unknown,
  name: string,
): { value: number | undefined; error?: McpToolCallResult } {
  if (value === undefined) return { value: undefined };
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return { value: undefined, error: makeToolError(`${name} must be an integer`) };
  }
  return { value };
}

function clampLimit(value: number | undefined, fallback: number, ceiling: number): number {
  if (value === undefined || value <= 0) return fallback;
  return Math.min(value, ceiling);
}

function loadScopedThread(
  chat: ChatServiceContract,
  postId: string,
  context?: McpToolExecutionContext,
): Thread | null {
  const thread = chat.getThread(postId);
  if (!thread) return null;
  if (context?.orgId && thread.orgId !== context.orgId) return null;
  if (context?.projectId && thread.projectId !== context.projectId) return null;
  return thread;
}

function loadPostForMcp(
  deps: BuiltinToolsDeps,
  postId: string,
  context?: McpToolExecutionContext,
): { post?: ReturnType<typeof buildTranscriptPost>; error?: McpToolCallResult } {
  if (context?.signal?.aborted) {
    return { error: makeToolError("Request cancelled") };
  }
  const trimmed = postId.trim();
  if (!trimmed) {
    return { error: makeToolError("post_id is required") };
  }
  const thread = loadScopedThread(deps.chat, trimmed, context);
  if (!thread) {
    return { error: makeToolError(`no AgentX post found with ID "${trimmed}"`) };
  }

  const project = deps.chat.getProject(thread.projectId);
  const channel = deps.chat.getChannel(thread.channelId);
  const messages = deps.chat.listMessages
    ? deps.chat.listMessages("thread", thread.id, 100_000)
    : [];

  const agentLabels = new Map<string, string>();
  const agents = deps.chat.listAgents ? deps.chat.listAgents(thread.orgId) : [];
  for (const agent of agents) {
    agentLabels.set(agent.id, agent.handle ? `${agent.name} (@${agent.handle})` : agent.name);
  }
  const userLabels = new Map<string, string>();

  const resolveSender = (msg: Message): string => {
    if (msg.senderType === "agent") {
      return agentLabels.get(msg.senderId) ?? "Agent";
    }
    if (msg.senderType === "user") {
      const cached = userLabels.get(msg.senderId);
      if (cached) return cached;
      const user = deps.auth.getUser?.(msg.senderId);
      const label = user?.displayName.trim() || user?.username || "User";
      userLabels.set(msg.senderId, label);
      return label;
    }
    return "System";
  };

  return {
    post: buildTranscriptPost(thread, messages, resolveSender, {
      projectName: project?.name,
      channelName: channel?.name,
    }),
  };
}

export function createBuiltinMcpTools(deps: BuiltinToolsDeps): McpToolRegistration[] {
  const getPostTool: McpToolRegistration = {
    name: "get_post",
    title: "Read AgentX post",
    description:
      "Read the conversation of an AgentX forum post as Markdown, oldest message first. Long posts are paged: pass offset to continue where the previous page ended. Use get_attachment with an attachment ID (att_...) to view attached images or read text attachments.",
    pluginId: MCP_BRIDGE_PLUGIN_ID,
    annotations: READ_ONLY_ANNOTATIONS,
    requiredRole: "member",
    inputJsonSchema: {
      type: "object",
      properties: {
        post_id: { type: "string", description: "Post ID copied from AgentX, e.g. thr_abc123." },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Number of messages to skip. Default 0.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_PAGE_SIZE,
          description: `Maximum messages to return. Default ${DEFAULT_PAGE_SIZE}.`,
        },
        include_process: {
          type: "boolean",
          description: "Include agent thinking and tool calls. Default false.",
        },
        resume: {
          type: "integer",
          minimum: 0,
          description:
            "Continue a message that was cut off: pass the resume value from the previous response together with the offset it names.",
        },
      },
      required: ["post_id"],
      additionalProperties: false,
    },
    async execute(args, context) {
      const offsetArg = parseOptionalIntArg(args.offset, "offset");
      if (offsetArg.error) return offsetArg.error;
      const limitArg = parseOptionalIntArg(args.limit, "limit");
      if (limitArg.error) return limitArg.error;
      const resumeArg = parseOptionalIntArg(args.resume, "resume");
      if (resumeArg.error) return resumeArg.error;

      const postId = typeof args.post_id === "string" ? args.post_id : "";
      const loaded = loadPostForMcp(deps, postId, context);
      if (loaded.error || !loaded.post) return loaded.error ?? makeToolError("post not found");

      const offset = Math.max(0, offsetArg.value ?? 0);
      const limit = clampLimit(limitArg.value, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
      const resume = Math.max(0, resumeArg.value ?? 0);
      const includeProcess = args.include_process === true;

      const page = renderTranscriptPage(loaded.post, {
        includeProcess,
        offset,
        limit,
        maxBytes: MAX_PAGE_BYTES,
        resume,
      });

      let text = page.text;
      if (loaded.post.messages.length === 0) {
        text += "\n(This post has no messages.)\n";
      } else if (page.last === 0) {
        text += `\n(offset ${offset} is past the last message; the post has ${loaded.post.messages.length} messages.)\n`;
      } else if (page.truncated) {
        text += `\n---\n\n(Message ${page.last} was cut to fit the response size limit. Call get_post with offset=${page.last - 1} and resume=${page.resume} to read the rest of it.)\n`;
      } else if (page.last < loaded.post.messages.length) {
        text += `\n---\n\n(${loaded.post.messages.length - page.last} more messages. Call get_post with offset=${page.last} to continue.)\n`;
      }
      return makeToolText(text);
    },
  };

  const searchPostTool: McpToolRegistration = {
    name: "search_post",
    title: "Search AgentX post",
    description:
      "Find messages in an AgentX forum post containing all of the given keywords (case-insensitive). Searches message text and attachment names, plus thinking and tool calls when include_process is true. Returns message numbers with snippets; read surrounding context with get_post using offset = number - 1.",
    pluginId: MCP_BRIDGE_PLUGIN_ID,
    annotations: READ_ONLY_ANNOTATIONS,
    requiredRole: "member",
    inputJsonSchema: {
      type: "object",
      properties: {
        post_id: { type: "string", description: "Post ID copied from AgentX, e.g. thr_abc123." },
        query: {
          type: "string",
          description: "Space-separated keywords; every keyword must appear in the message.",
        },
        include_process: {
          type: "boolean",
          description:
            "Also search agent thinking and tool calls (inputs and outputs). Default false.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
          description: `Maximum matches to return. Default ${DEFAULT_SEARCH_LIMIT}.`,
        },
      },
      required: ["post_id", "query"],
      additionalProperties: false,
    },
    async execute(args, context) {
      const limitArg = parseOptionalIntArg(args.limit, "limit");
      if (limitArg.error) return limitArg.error;

      const postId = typeof args.post_id === "string" ? args.post_id : "";
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return makeToolError("query is required");

      const loaded = loadPostForMcp(deps, postId, context);
      if (loaded.error || !loaded.post) return loaded.error ?? makeToolError("post not found");

      const limit = clampLimit(limitArg.value, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
      const matches = searchTranscriptPost(loaded.post, query, {
        includeProcess: args.include_process === true,
        limit,
      });

      const lines = [
        `Post \`${loaded.post.id}\`: ${loaded.post.title} (${loaded.post.messages.length} messages)`,
      ];
      if (matches.length === 0) {
        lines.push(`\nNo messages match "${query}".`);
        return makeToolText(`${lines.join("\n")}\n`);
      }
      lines.push(`\n${matches.length} matching messages for "${query}":`);
      for (const m of matches) {
        const where = m.inProcess ? " [in process; read with include_process=true]" : "";
        const ts = new Date(m.message.createdAt)
          .toISOString()
          .replace("T", " ")
          .replace(/\.\d{3}Z$/, " UTC");
        lines.push(
          `\n[${m.message.index}] ${m.message.senderName} (${m.message.senderType}) - ${ts}${where}\n${m.snippet}`,
        );
      }
      return makeToolText(`${lines.join("\n")}\n`);
    },
  };

  const getAttachmentTool: McpToolRegistration = {
    name: "get_attachment",
    title: "Read AgentX post attachment",
    description:
      "Fetch an attachment from an AgentX forum post by its attachment ID (shown under Attachments in get_post). Returns image attachments as MCP image content so vision-capable models can inspect them directly, and returns UTF-8 text attachments as paged text.",
    pluginId: MCP_BRIDGE_PLUGIN_ID,
    annotations: READ_ONLY_ANNOTATIONS,
    requiredRole: "member",
    inputJsonSchema: {
      type: "object",
      properties: {
        post_id: { type: "string", description: "Post ID copied from AgentX, e.g. thr_abc123." },
        attachment_id: {
          type: "string",
          description: "Attachment ID shown under Attachments in get_post, e.g. att_abc123.",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description:
            "Byte offset for continuing a large text attachment. Ignored for images. Default 0.",
        },
      },
      required: ["post_id", "attachment_id"],
      additionalProperties: false,
    },
    async execute(args, context) {
      if (context?.signal?.aborted) return makeToolError("Request cancelled");
      const offsetArg = parseOptionalIntArg(args.offset, "offset");
      if (offsetArg.error) return offsetArg.error;
      const postId = typeof args.post_id === "string" ? args.post_id.trim() : "";
      if (!postId) return makeToolError("post_id is required");
      const attachmentId = typeof args.attachment_id === "string" ? args.attachment_id.trim() : "";
      if (!attachmentId) return makeToolError("attachment_id is required");

      const thread = loadScopedThread(deps.chat, postId, context);
      if (!thread) {
        return makeToolError(`no AgentX post found with ID "${postId}"`);
      }

      const attachment = deps.chat.getAttachment?.(attachmentId) ?? null;
      if (!attachment || attachment.orgId !== thread.orgId) {
        return makeToolError(`no attachment "${attachmentId}" found in post "${postId}"`);
      }

      const message = deps.chat.getMessage?.(attachment.messageId) ?? null;
      if (
        !message ||
        message.orgId !== thread.orgId ||
        message.conversationType !== "thread" ||
        message.conversationId !== thread.id
      ) {
        return makeToolError(`no attachment "${attachmentId}" found in post "${postId}"`);
      }

      return readAttachmentForMcp(thread.id, attachment, {
        dataDir: deps.dataDir,
        offset: offsetArg.value,
      });
    },
  };

  return [getPostTool, searchPostTool, getAttachmentTool];
}
