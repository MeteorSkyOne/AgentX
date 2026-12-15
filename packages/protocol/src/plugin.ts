import { z } from "zod";

export const PermissionSchema = z.enum([
  "chat:read",
  "chat:write",
  "agents:read",
  "agents:write",
  "orchestrator:run",
  "orchestrator:intercept",
  "events:subscribe",
  "events:emit",
  "workspace:read",
  "workspace:write",
  "terminal:exec",
  "http:routes",
  "http:public_webhook",
  "runtime:register",
  "mcp:register",
  "storage:kv",
  "storage:secrets",
  "db:tables",
  "system:read",
  "system:admin",
  "process:exec",
  "network:outbound",
]);
export type Permission = z.infer<typeof PermissionSchema>;

export const PluginLifecycleStateSchema = z.enum([
  "registered",
  "starting",
  "active",
  "draining",
  "stopped",
  "failed",
]);
export type PluginLifecycleState = z.infer<typeof PluginLifecycleStateSchema>;

export const PluginSourceSchema = z.enum(["builtin", "local", "npm", "git"]);
export type PluginSource = z.infer<typeof PluginSourceSchema>;

export const PluginModeSchema = z.enum(["in-process", "out-of-process"]);
export type PluginMode = z.infer<typeof PluginModeSchema>;

export const OutOfProcessConfigSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  cwd: z.string().optional(),
  startupTimeoutMs: z.number().int().min(100).max(60_000).optional(),
  requestTimeoutMs: z.number().int().min(100).max(300_000).optional(),
  gracefulKillTimeoutMs: z.number().int().min(50).max(10_000).optional(),
});
export type OutOfProcessConfig = z.infer<typeof OutOfProcessConfigSchema>;

export const PluginConfigScopeTypeSchema = z.enum(["global", "org", "project", "channel"]);
export type PluginConfigScopeType = z.infer<typeof PluginConfigScopeTypeSchema>;

export const PluginConfigScopeSchema = z.object({
  orgId: z.string().optional(),
  projectId: z.string().optional(),
  channelId: z.string().optional(),
});
export type PluginConfigScope = z.infer<typeof PluginConfigScopeSchema>;

export const UiSlotIdSchema = z.enum([
  "nav.projectViews",
  "conversation.headerActions",
  "conversation.rightPanels",
  "composer.actions",
  "composer.banners",
  "message.renderers",
  "markdown.codeBlocks",
  "settings.sections",
  "shell.bottomDocks",
  "shell.overlays",
  "shell.commandPalette",
]);
export type UiSlotId = z.infer<typeof UiSlotIdSchema>;

export const UiSlotGroupSchema = z.enum(["primary", "tools", "admin", "footer"]);
export type UiSlotGroup = z.infer<typeof UiSlotGroupSchema>;

export const UiSlotContributionMetaSchema = z.object({
  slot: UiSlotIdSchema,
  id: z.string().min(1),
  label: z.string().min(1),
  icon: z.string().optional(),
  group: UiSlotGroupSchema.optional(),
  order: z.number().int().optional(),
  shortcut: z.string().optional(),
  badgeKey: z.string().optional(),
});
export type UiSlotContributionMeta = z.infer<typeof UiSlotContributionMetaSchema>;

export const PluginManifestSchema = z
  .object({
    id: z
      .string()
      .regex(/^(@[a-z0-9-]+\/)?[a-z0-9-]+$/, "Plugin ID must be lowercase kebab-case or scoped"),
    name: z.string().min(1),
    version: z.string().min(1),
    description: z.string().optional(),
    engineVersion: z.string().default("^2.0.0"),
    mode: PluginModeSchema.default("in-process"),
    inject: z
      .object({
        required: z.array(z.string()).default([]),
        optional: z.array(z.string()).default([]),
      })
      .default({}),
    provides: z.array(z.string()).default([]),
    permissions: z.array(PermissionSchema).default([]),
    entry: z
      .object({
        server: z.string().optional(),
        web: z.string().optional(),
      })
      .optional(),
    process: OutOfProcessConfigSchema.optional(),
    configJsonSchema: z.record(z.unknown()).optional(),
    contributes: z
      .object({
        commands: z.array(z.string()).optional(),
        runtimes: z.array(z.string()).optional(),
        uiSlots: z.array(UiSlotIdSchema).optional(),
        mcpTools: z.array(z.string()).optional(),
      })
      .optional(),
  })
  .superRefine((val, ctx) => {
    if (val.mode === "out-of-process" && !val.process) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["process"],
        message: 'Out-of-process plugins must declare "process" configuration (command, args)',
      });
    }
  });
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const SlashCommandDescriptorSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  description: z.string(),
  usage: z.string().optional(),
  supportsTargets: z.boolean().default(true),
  pluginId: z.string(),
});
export type SlashCommandDescriptor = z.infer<typeof SlashCommandDescriptorSchema>;

export const McpToolAnnotationsSchema = z.object({
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});
export type McpToolAnnotations = z.infer<typeof McpToolAnnotationsSchema>;

export const McpToolDescriptorSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  title: z.string().optional(),
  description: z.string(),
  inputJsonSchema: z.record(z.unknown()),
  pluginId: z.string(),
  annotations: McpToolAnnotationsSchema.optional(),
  requiredRole: z.enum(["member", "admin"]).optional(),
});
export type McpToolDescriptor = z.infer<typeof McpToolDescriptorSchema>;
