export type ConversationType = "channel" | "thread" | "dm";
export type SenderType = "user" | "bot" | "system";
export type MessageKind = "text" | "event";
export type JsonValue =
  | null
  | string
  | number
  | boolean
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ProcessItem {
  /**
   * subagent_started / subagent_completed are state signals for the subagent
   * spawned by tool_call_id: its spawning call's own result arrives at launch
   * time, so it cannot indicate when the subagent actually finished.
   */
  type: "thinking" | "tool_call" | "tool_result" | "subagent_started" | "subagent_completed";
  text?: string;
  tool_name?: string;
  tool_call_id?: string;
  status?: string;
  input?: JsonValue;
  output?: JsonValue;
  raw?: JsonValue;
  created_at?: string;
  process_index?: number;
  has_detail?: boolean;
  /** Set on items produced by a subagent, naming the tool call that spawned it. */
  parent_tool_call_id?: string;
}

export interface MessageProcessItemDetail {
  item: ProcessItem;
  result?: ProcessItem;
}

export interface MessageMetricsSummary {
  run_id: string;
  provider: string;
  started_at?: string;
  completed_at?: string | null;
  ttft_ms?: number | null;
  tps?: number | null;
  duration_ms?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  cache_hit_rate?: number | null;
}

export interface TeamMetadata {
  session_id: string;
  root_message_id: string;
  leader_agent_id: string;
  phase: "leader" | "discussion" | "summary" | string;
  turn: number;
  source_message_id?: string;
}

export interface MessageContextUsage {
  total_tokens?: number | null;
  context_window_tokens?: number | null;
  used_percent?: number | null;
  model?: string;
  source?: string;
}

/** Snapshot of an agent's autonomous /goal run. */
export interface AgentGoal {
  objective: string;
  status:
    | "active"
    | "paused"
    | "blocked"
    | "usage_limited"
    | "budget_limited"
    | "complete"
    | "cleared"
    | string;
  tokens_used?: number;
  token_budget?: number;
  time_used_seconds?: number;
  /** Goal evaluations that found the goal not yet met (Claude Code). */
  iterations?: number;
  last_reason?: string;
}

export interface AgentPlanStep {
  step: string;
  status: "pending" | "in_progress" | "completed" | string;
}

/** Snapshot of the agent's step list (update_plan / TodoWrite / tasks). */
export interface AgentPlan {
  explanation?: string;
  steps: AgentPlanStep[];
}

export interface MessageMetadata {
  thinking?: string;
  process?: ProcessItem[];
  metrics?: MessageMetricsSummary;
  /** Context-window fill reported by the agent at the end of this reply. */
  context_usage?: MessageContextUsage;
  team?: TeamMetadata;
  /** Final goal state when the reply came from a /goal run. */
  goal?: AgentGoal;
  /** Final step list the agent tracked during the reply. */
  plan?: AgentPlan;
  error?: string;
  suppress_notifications?: boolean;
  [key: string]:
    | JsonValue
    | ProcessItem[]
    | MessageMetricsSummary
    | MessageContextUsage
    | TeamMetadata
    | AgentGoal
    | AgentPlan
    | undefined;
}

export interface MessageReference {
  message_id: string;
  deleted?: boolean;
  sender_type?: SenderType;
  sender_id?: string;
  body?: string;
  attachment_count?: number;
  created_at?: string;
}

export interface User {
  id: string;
  username?: string;
  display_name: string;
  created_at: string;
}

export interface Organization {
  id: string;
  name: string;
  role?: "owner" | "admin" | "member";
  created_at: string;
}

export interface NotificationSettings {
  organization_id: string;
  webhook_enabled: boolean;
  webhook_url: string;
  webhook_secret_configured: boolean;
  created_at: string;
  updated_at: string;
}

export interface ServerSettings {
  claude_command?: string;
  codex_command?: string;
  pi_command?: string;
  agy_command?: string;
  organization_id: string;
  listen_ip: string;
  listen_port: number;
  addr_override_active: boolean;
  addr_override_value?: string;
  effective_addr: string;
  effective_http_addr: string;
  effective_https_addr?: string;
  restart_required: boolean;
  tls: ServerTLSSettings;
}

export interface ServerTLSSettings {
  enabled: boolean;
  listen_port: number;
  cert_file: string;
  key_file: string;
}

export interface ServerSettingsUpdatePayload {
  claude_command?: string;
  codex_command?: string;
  pi_command?: string;
  agy_command?: string;
  listen_ip: string;
  listen_port: number;
  tls: ServerTLSSettings & {
    cert_pem?: string;
    key_pem?: string;
  };
}

export interface ToolUpdateSettings {
  auto_enabled: boolean;
  time_of_day: string;
  timezone: string;
  claude_enabled: boolean;
  codex_enabled: boolean;
  pi_enabled: boolean;
  agy_enabled: boolean;
}

export interface ToolUpdateStatus {
  tool: "claude" | "codex" | "pi" | "agy";
  display_name: string;
  command: string;
  current_version?: string;
  latest_version?: string;
  update_available?: boolean | null;
  state: string;
  message?: string;
  last_checked_at?: string | null;
  last_updated_at?: string | null;
  last_error?: string;
  active_run_count: number;
  runtime_reset_pending: boolean;
}

export interface ToolUpdateOverview {
  settings: ToolUpdateSettings;
  tools: ToolUpdateStatus[];
}

export interface SelfUpdateSettings {
  proxy_url?: string;
  proxy_ca_file?: string;
  auto_enabled: boolean;
  time_of_day: string;
  timezone: string;
  channel: "release" | "dev";
}

export interface SelfUpdateStatus {
  current_version: string;
  latest_version?: string;
  update_available?: boolean | null;
  state: string;
  message?: string;
  last_checked_at?: string | null;
  last_updated_at?: string | null;
  last_error?: string;
  restart_required: boolean;
  channel: "release" | "dev";
}

export interface SelfUpdateOverview {
  settings: SelfUpdateSettings;
  status: SelfUpdateStatus;
}

export interface UserPreferences {
  show_ttft: boolean;
  show_tps: boolean;
  hide_avatars: boolean;
}

export interface D2RenderResponse {
  svg: string;
  cached: boolean;
}

export type MetricsProvider = "claude" | "codex" | "pi" | "agy" | "fake";

export interface AgentRunMetric {
  run_id: string;
  organization_id: string;
  project_id?: string;
  project_name?: string;
  channel_id?: string;
  channel_name?: string;
  thread_id?: string;
  thread_title?: string;
  conversation_type: ConversationType;
  conversation_id: string;
  message_id: string;
  response_message_id?: string;
  agent_id: string;
  agent_name: string;
  provider: string;
  model: string;
  status: string;
  run_count?: number;
  completed_runs?: number;
  failed_runs?: number;
  started_at: string;
  first_token_at?: string | null;
  completed_at?: string | null;
  ttft_ms?: number | null;
  duration_ms?: number | null;
  tps?: number | null;
  input_tokens?: number | null;
  cached_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  output_tokens?: number | null;
  reasoning_output_tokens?: number | null;
  total_tokens?: number | null;
  cache_hit_rate?: number | null;
  total_cost_usd?: number | null;
  created_at: string;
}

export interface Channel {
  id: string;
  organization_id: string;
  project_id: string;
  type: "text" | "thread";
  name: string;
  team_max_batches: number;
  team_max_runs: number;
  created_at: string;
  updated_at: string;
  archived_at?: string;
}

export interface Project {
  id: string;
  organization_id: string;
  name: string;
  workspace_id: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export type ScheduledTaskKind = "agent_prompt" | "forum_post" | "shell_command";
export type ScheduledTaskTrigger = "scheduled" | "manual";
export type ScheduledTaskRunStatus = "running" | "completed" | "failed" | "skipped";

export interface ScheduledTask {
  id: string;
  organization_id: string;
  project_id: string;
  name: string;
  kind: ScheduledTaskKind;
  enabled: boolean;
  schedule: string;
  timezone: string;
  conversation_type?: ConversationType;
  conversation_id?: string;
  agent_id?: string;
  workspace_id?: string;
  prompt?: string;
  command?: string;
  post_title?: string;
  fresh_context: boolean;
  notify: boolean;
  timeout_seconds: number;
  created_by: string;
  last_run_id?: string;
  last_run_status?: string;
  last_run_at?: string;
  last_finished_at?: string;
  next_run_at?: string;
  created_at: string;
  updated_at: string;
}

export interface ScheduledTaskRun {
  id: string;
  task_id: string;
  organization_id: string;
  project_id: string;
  kind: ScheduledTaskKind;
  trigger: ScheduledTaskTrigger;
  scheduled_for?: string;
  started_at: string;
  finished_at?: string;
  status: ScheduledTaskRunStatus;
  error?: string;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
  output_truncated: boolean;
  message_id?: string;
  thread_id?: string;
}

export type RoadmapStageStatus = "active" | "completed";

export interface RoadmapStage {
  id: string;
  organization_id: string;
  project_id: string;
  name: string;
  description: string;
  status: RoadmapStageStatus;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface RoadmapTask {
  id: string;
  organization_id: string;
  stage_id: string;
  title: string;
  description: string;
  completed: boolean;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface RoadmapStageWithTasks {
  stage: RoadmapStage;
  tasks: RoadmapTask[];
}

export type WorkspaceEntryType = "file" | "directory";

export interface WorkspaceEntry {
  path: string;
  type: WorkspaceEntryType;
}

export interface Thread {
  id: string;
  organization_id: string;
  project_id: string;
  channel_id: string;
  title: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  archived_at?: string;
}

export interface MCPSetup {
  command: string;
  args: string[];
  claude_command: string;
  codex_command: string;
  pi_command: string;
  agy_command: string;
  /** False when the server runs from a temporary `go run` binary. */
  available: boolean;
}

export interface BotUser {
  id: string;
  organization_id: string;
  display_name: string;
  created_at: string;
}

/** How an agent's system prompt combines with the runtime's default prompt. */
export type SystemPromptMode = "append" | "replace";

export interface Agent {
  id: string;
  organization_id: string;
  bot_user_id: string;
  kind: string;
  name: string;
  handle: string;
  description: string;
  system_prompt: string;
  system_prompt_mode: SystemPromptMode;
  model: string;
  effort: string;
  config_workspace_id: string;
  default_workspace_id: string;
  enabled: boolean;
  fast_mode: boolean;
  yolo_mode: boolean;
  env?: Record<string, string>;
  created_at: string;
  updated_at: string;
}

export interface AgentEnvPatch {
  set?: Record<string, string>;
  unset?: string[];
  rename?: Record<string, string>;
}

export type AgentProviderLimitStatus = "ok" | "unavailable" | "error";

export interface AgentProviderLimitAuth {
  logged_in: boolean;
  method?: string;
  provider?: string;
  plan?: string;
}

export interface AgentProviderLimitWindow {
  kind: string;
  label: string;
  used_percent: number | null;
  window_minutes: number;
  resets_at: string | null;
}

export interface AgentProviderLimits {
  agent_id: string;
  provider: string;
  status: AgentProviderLimitStatus;
  auth: AgentProviderLimitAuth;
  windows: AgentProviderLimitWindow[];
  fetched_at: string;
  cache_ttl_seconds: number;
  message?: string;
}

export interface Workspace {
  id: string;
  organization_id: string;
  type: string;
  name: string;
  path: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface TerminalSessionSummary {
  id: string;
  organization_id: string;
  workspace_id: string;
  title: string;
  shell: string;
  status: "running" | "exited";
  cols: number;
  rows: number;
  exit_code?: number;
  error?: string;
  created_at: string;
  updated_at: string;
  last_active_at: string;
  exited_at?: string;
}

export interface TerminalFrame {
  type: "ready" | "output" | "exit" | "error" | "history_truncated";
  terminal_id?: string;
  session?: TerminalSessionSummary;
  seq?: number;
  data?: string;
  exit_code?: number;
  error?: string;
  truncated?: boolean;
}

export type WorkspaceGitScope = "working_tree" | "branch" | "commit";
export type WorkspaceGitHistoryMode = "repository" | "file";

export interface WorkspaceGitChange {
  path: string;
  old_path?: string;
  status: "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "typechange";
  staged?: boolean;
  unstaged?: boolean;
  untracked?: boolean;
  index_status?: string;
  work_status?: string;
}

export interface WorkspaceGitTarget {
  name: string;
  default?: boolean;
}

export interface WorkspaceGitStatus {
  available: boolean;
  scope: WorkspaceGitScope;
  branch?: string;
  base?: string;
  target?: string;
  compare?: string;
  commit?: string;
  targets?: WorkspaceGitTarget[];
  message?: string;
  changes: WorkspaceGitChange[];
}

export interface WorkspaceGitDiff {
  scope: WorkspaceGitScope;
  branch?: string;
  base?: string;
  target?: string;
  compare?: string;
  commit?: string;
  path: string;
  old_path?: string;
  status: WorkspaceGitChange["status"];
  original: string;
  modified: string;
}

export interface WorkspaceGitCommit {
  sha: string;
  short_sha: string;
  subject: string;
  author_name: string;
  author_email: string;
  authored_at: string;
}

export interface WorkspaceGitHistory {
  available: boolean;
  branch?: string;
  mode: WorkspaceGitHistoryMode;
  path?: string;
  query?: string;
  limit: number;
  offset: number;
  has_more: boolean;
  message?: string;
  commits: WorkspaceGitCommit[];
}

export type WorkspaceSearchMode = "files" | "content";
export type WorkspaceSearchEngine = "rg" | "fallback";

export interface WorkspaceSearchResult {
  path: string;
  name: string;
  line_number?: number;
  column?: number;
  preview?: string;
}

export interface WorkspaceSearchResponse {
  query: string;
  mode: WorkspaceSearchMode;
  engine: WorkspaceSearchEngine;
  truncated: boolean;
  results: WorkspaceSearchResult[];
}

export interface ConversationBinding {
  id: string;
  organization_id: string;
  conversation_type: ConversationType;
  conversation_id: string;
  agent_id: string;
  workspace_id: string;
  created_at: string;
  updated_at: string;
}

export interface ChannelAgent {
  channel_id: string;
  agent_id: string;
  run_workspace_id?: string;
  created_at: string;
  updated_at: string;
}

export interface ConversationAgentContext {
  binding: ChannelAgent;
  agent: Agent;
  config_workspace: Workspace;
  run_workspace: Workspace;
}

export interface AgentChannelContext {
  binding: ChannelAgent;
  channel: Channel;
  project: Project;
  run_workspace: Workspace;
}

export interface ConversationContext {
  project: Project;
  channel: Channel;
  thread?: Thread;
  agents: ConversationAgentContext[];
  binding: ConversationBinding;
  agent: Agent;
  workspace: Workspace;
}

export interface ConversationSkill {
  name: string;
  display_name: string;
  description: string;
  conflicts_with_builtin: boolean;
}

export interface ConversationAgentSkills {
  agent_id: string;
  agent_handle: string;
  agent_name: string;
  skills: ConversationSkill[];
}

export interface Message {
  id: string;
  organization_id: string;
  conversation_type: ConversationType;
  conversation_id: string;
  sender_type: SenderType;
  sender_id: string;
  kind: MessageKind;
  body: string;
  metadata?: MessageMetadata;
  reply_to_message_id?: string;
  reply_to?: MessageReference;
  attachments?: MessageAttachment[];
  created_at: string;
}

export interface MessageAttachment {
  id: string;
  message_id: string;
  filename: string;
  content_type: string;
  kind: "image" | "text" | "file";
  size_bytes: number;
  created_at: string;
}

export interface BootstrapResponse {
  session_token: string;
  user: User;
  organization: Organization;
  project: Project;
  channel: Channel;
  bot_user: BotUser;
  agent: Agent;
  workspace: Workspace;
  project_workspace: Workspace;
}

export interface AuthResponse {
  session_token: string;
  user: User;
}

export interface AuthStatus {
  setup_required: boolean;
  setup_token_required: boolean;
}

export interface CreateThreadResponse {
  thread: Thread;
  message: Message;
}

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  type: "directory" | "file";
  has_children?: boolean;
  children_loaded?: boolean;
  children?: WorkspaceTreeEntry[];
}

export interface WorkspaceFile {
  path: string;
  body: string;
  content: string;
}

export type BackgroundTaskKind = "shell" | "monitor" | "agent";

/** Work an agent left running outside its reply. `status` is "running" until it ends. */
export interface BackgroundTask {
  id: string;
  agent_id: string;
  kind: BackgroundTaskKind | string;
  description?: string;
  command?: string;
  tool_call_id?: string;
  status: string;
  summary?: string;
  has_output: boolean;
  started_at: string;
  ended_at?: string;
}

export interface BackgroundTaskOutput {
  output: string;
  /** Earlier output was left out. */
  truncated: boolean;
}
