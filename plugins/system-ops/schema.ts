import { z } from "zod";

export const TOOL_NAMES = ["claude", "codex", "pi", "agy"] as const;
export const ToolNameSchema = z.enum(TOOL_NAMES);
export type ToolName = z.infer<typeof ToolNameSchema>;

export const ToolUpdateTargetSchema = z.enum(["claude", "codex", "pi", "agy", "all"]);
export type ToolUpdateTarget = z.infer<typeof ToolUpdateTargetSchema>;

export const SelfUpdateChannelSchema = z.enum(["release", "dev"]);
export type SelfUpdateChannel = z.infer<typeof SelfUpdateChannelSchema>;

export const TimeOfDaySchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, "timeOfDay must use HH:MM (00:00 - 23:59)");

export function isValidTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed) return false;
  if (trimmed === "UTC" || trimmed === "Local") return true;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export const TimezoneSchema = z
  .string()
  .trim()
  .min(1)
  .refine(isValidTimezone, "timezone must be a valid IANA timezone or UTC");

export const RuntimeCommandsSchema = z.object({
  claude: z.string().trim().min(1).default("claude"),
  codex: z.string().trim().min(1).default("codex"),
  pi: z.string().trim().min(1).default("pi"),
  agy: z.string().trim().min(1).default("agy"),
});
export type RuntimeCommands = z.infer<typeof RuntimeCommandsSchema>;

export const ServerTlsSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  listenPort: z.number().int().min(1).max(65535).default(8443),
  certFile: z.string().trim().default(""),
  keyFile: z.string().trim().default(""),
  certConfigured: z.boolean().default(false),
  keyConfigured: z.boolean().default(false),
});
export type ServerTlsSettings = z.infer<typeof ServerTlsSettingsSchema>;

export const ServerTlsUpdateInputSchema = z.object({
  enabled: z.boolean().default(false),
  listenPort: z.number().int().min(1).max(65535).default(8443),
  certFile: z.string().trim().default(""),
  keyFile: z.string().trim().default(""),
  certPem: z.string().optional(),
  keyPem: z.string().optional(),
});
export type ServerTlsUpdateInput = z.infer<typeof ServerTlsUpdateInputSchema>;

export const ServerSettingsSchema = z.object({
  organizationId: z.string(),
  listenIp: z.string().trim().min(1).default("127.0.0.1"),
  listenPort: z.number().int().min(1).max(65535).default(3000),
  addrOverrideActive: z.boolean().optional(),
  addrOverrideValue: z.string().optional(),
  effectiveAddr: z.string(),
  effectiveHttpAddr: z.string(),
  effectiveHttpsAddr: z.string().optional(),
  restartRequired: z.boolean().default(false),
  runtimeCommands: RuntimeCommandsSchema,
  maxConcurrentRuns: z.number().int().min(1).max(128).default(4),
  tls: ServerTlsSettingsSchema,
});
export type ServerSettings = z.infer<typeof ServerSettingsSchema>;

export const ServerSettingsUpdateInputSchema = z.object({
  listenIp: z.string().trim().min(1).default("127.0.0.1"),
  listenPort: z.number().int().min(1).max(65535).default(3000),
  runtimeCommands: z
    .object({
      claude: z.string().trim().optional(),
      codex: z.string().trim().optional(),
      pi: z.string().trim().optional(),
      agy: z.string().trim().optional(),
    })
    .optional(),
  maxConcurrentRuns: z.number().int().min(1).max(128).optional(),
  tls: ServerTlsUpdateInputSchema,
});
export type ServerSettingsUpdateInput = z.infer<typeof ServerSettingsUpdateInputSchema>;

export const ToolUpdateSettingsSchema = z.object({
  autoEnabled: z.boolean().default(false),
  timeOfDay: TimeOfDaySchema.default("04:00"),
  timezone: TimezoneSchema.default("UTC"),
  claudeEnabled: z.boolean().default(true),
  codexEnabled: z.boolean().default(true),
  piEnabled: z.boolean().default(true),
  agyEnabled: z.boolean().default(true),
});
export type ToolUpdateSettings = z.infer<typeof ToolUpdateSettingsSchema>;

export const ToolUpdateStateValueSchema = z.enum([
  "idle",
  "checking",
  "updating",
  "up_to_date",
  "updated",
  "update_available",
  "error",
  "unavailable",
  "unsupported",
]);
export type ToolUpdateStateValue = z.infer<typeof ToolUpdateStateValueSchema>;

export const ToolUpdatesStateSchema = z.object({
  tool: ToolNameSchema,
  displayName: z.string(),
  command: z.string(),
  currentVersion: z.string().optional(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean().nullable().optional(),
  state: ToolUpdateStateValueSchema,
  message: z.string().optional(),
  lastCheckedAt: z.string().nullable().optional(),
  lastUpdatedAt: z.string().nullable().optional(),
  lastError: z.string().optional(),
  activeRunCount: z.number().int().nonnegative().default(0),
  runtimeResetPending: z.boolean().default(false),
});
export type ToolUpdatesState = z.infer<typeof ToolUpdatesStateSchema>;

export const ToolUpdatesOverviewSchema = z.object({
  settings: ToolUpdateSettingsSchema,
  tools: z.array(ToolUpdatesStateSchema),
});
export type ToolUpdatesOverview = z.infer<typeof ToolUpdatesOverviewSchema>;

export const ToolUpdateActionInputSchema = z.object({
  tool: ToolUpdateTargetSchema.default("all"),
  async: z.boolean().optional(),
});
export type ToolUpdateActionInput = z.infer<typeof ToolUpdateActionInputSchema>;

export function isValidProxyUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    const validScheme =
      parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "socks5:";
    return validScheme && Boolean(parsed.host) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export const SelfUpdateSettingsSchema = z.object({
  proxyUrl: z
    .string()
    .trim()
    .default("")
    .refine(isValidProxyUrl, "proxyUrl must be http, https, or socks5 URL without credentials"),
  proxyCaFile: z.string().trim().default(""),
  autoEnabled: z.boolean().default(false),
  timeOfDay: TimeOfDaySchema.default("04:00"),
  timezone: TimezoneSchema.default("UTC"),
  channel: SelfUpdateChannelSchema.default("release"),
});
export type SelfUpdateSettings = z.infer<typeof SelfUpdateSettingsSchema>;

export const SelfUpdateStateValueSchema = z.enum([
  "idle",
  "checking",
  "downloading",
  "replacing",
  "up_to_date",
  "updated",
  "update_available",
  "error",
  "unsupported",
]);
export type SelfUpdateStateValue = z.infer<typeof SelfUpdateStateValueSchema>;

export const SelfUpdateStateSchema = z.object({
  currentVersion: z.string(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean().nullable().optional(),
  state: SelfUpdateStateValueSchema,
  message: z.string().optional(),
  lastCheckedAt: z.string().nullable().optional(),
  lastUpdatedAt: z.string().nullable().optional(),
  lastError: z.string().optional(),
  restartRequired: z.boolean().default(false),
  channel: SelfUpdateChannelSchema.default("release"),
});
export type SelfUpdateState = z.infer<typeof SelfUpdateStateSchema>;

export const SelfUpdateOverviewSchema = z.object({
  settings: SelfUpdateSettingsSchema,
  status: SelfUpdateStateSchema,
});
export type SelfUpdateOverview = z.infer<typeof SelfUpdateOverviewSchema>;
