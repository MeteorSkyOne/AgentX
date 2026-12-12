# RFC-002: v1 历史数据导入映射规范（`agentx migrate-v1`）

- **状态**: Approved (随 RFC-001 定稿)
- **关联文档**: [RFC-001: AgentX v2 架构设计](./RFC-001-v2-architecture.md)
- **定位**: 定义 `agentx migrate-v1 <v1.db> --to <v2.db>` 的单向尽力导入（best-effort）规则，用于导入真实历史数据进行兼容性与体验测试，**绝不反过来约束或污染 v2 内核 Schema**。

---

## 1. 导入原则

1. **源库只读**：以 SQLite `readonly: true` 打开 v1 数据库，绝不修改任何源数据。
2. **目标库事务原子写入**：全量导入在单个事务内执行（支持 `--dry-run` 预检并输出逐表计数、转换明细与警告），失败自动回滚。
3. **不保留历史兼容表**：v1 的 `bot_users`、`conversation_bindings`、`channel_agents`、`thread_agents`、`memberships` 等历史命名与冗余表在导入阶段一次性归一为干净的 v2 结构。
4. **时间与 ID 规整**：
   - 保留原有业务 ID（确保外部链接、帖子 ID `thr_...` 等引用不变）；
   - v1 中的 RFC3339 / ISO-8601 文本时间戳统一解析为 v2 的 UTC 毫秒整数（`integer`）；解析失败时记录 warning 并回退至 `Date.now()`。

---

## 2. 核心表逐表映射（基于 v1 真实 20 个 Migration 核对）

| v1 真实表名 | v2 目标表名 | 关键字段转换与边界处理 |
| :--- | :--- | :--- |
| `users` | `users` | 直接映射 `id`, `username`, `display_name`, `password_hash`, `password_updated_at`, `created_at`；`updated_at` 缺省回填 `created_at` |
| `api_sessions` | `api_sessions` | 仅导入未过期会话（`expires_at > now`）；兼容早期无 `token_hash` 的旧记录直接跳过并提示重新登录 |
| `user_preferences` | `user_preferences` | `show_ttft`, `show_tps`, `hide_avatars` 聚合写入 `preferences_json` |
| `organizations` | `organizations` | 直接映射 `id`, `name`, `created_at` |
| `memberships` | `org_members` | 映射 `org_id`, `user_id`, `role`, `created_at`（修正 v1 表名为 `memberships`） |
| `workspaces` | `workspaces` | 直接映射 `id`, `org_id`, `type`, `name`, `path`, `created_by`, `created_at`, `updated_at`；`config_json = '{}'` |
| `projects` | `projects` | 直接映射 `id`, `org_id`, `name`, `workspace_id`, `created_by`, `created_at`, `updated_at` |
| `channels` | `channels` | `type`: `'thread' -> 'forum'`，`'text' -> 'text'`；`team_max_batches` / `team_max_runs` 收敛至 `settings_json` |
| `threads` | `threads` | 直接映射 `id`, `org_id`, `project_id`, `channel_id`, `title`, `created_by`, `archived_at`, `created_at`, `updated_at` |
| `bot_users` + `agents` | `agents`（**丢弃 `bot_users` 表**） | 导入时在内存中建立 `botUserIdToAgentId: Map<string, string>` 与 `botUserIdToName: Map<string, string>` 供 `messages` 转换使用；`enabled`, `fast_mode`, `yolo_mode` 合并入 `flags_json`；`kind` 按第 3 节映射为 v2 持久化 kind；`mcp_config_json = '{}'` |
| `channel_agents` + `thread_agents` + `conversation_bindings` | `conversation_members` | 按优先级合并去重：(1) `channel_agents` → `('channel', channel_id, agent_id, run_workspace_id)`；(2) `thread_agents` → `('thread', thread_id, agent_id, null)`；(3) `conversation_bindings` 仅当目标会话尚无成员记录时作为兜底补录 |
| `messages` | `messages` | 关键身份转换：`sender_type='user'` 保留；`sender_type='bot'` 通过 `botUserIdToAgentId` 转为 `sender_type='agent'` + `sender_id=agent.id`（若对应 Agent 已删则降级 `system` 并在 `metadata_json.legacy_bot_name` 保留原名）；`reply_to_message_id` → `reply_to_id`；`metadata_json` 原样保留 |
| `message_attachments` | `attachments` | 直接映射；若传入 `--attachments-dir`，同步复制附件文件并校验相对路径 |
| `agent_sessions` | `agent_sessions` | 直接映射 `agent_id`, `conversation_type`, `conversation_id`, `provider_session_id`, `status`, `context_started_at`, `context_usage_json`, `updated_at` |

---

## 3. Runtime `kind` 归并映射

由于 v2 砍掉了不再使用的 `ephemeral` 模式，导入时自动将旧 `kind` 归一到 v2 的 5 个持久化 Runtime：

| v1 `agents.kind` | v2 `agents.kind` | 说明 |
| :--- | :--- | :--- |
| `fake` | `fake` | 原样映射 |
| `claude` / `claude-persistent` | `claude` | 统一升级为持久化 Claude Runtime |
| `codex` / `codex-persistent` | `codex` | 统一升级为持久化 Codex Runtime |
| `pi` | `pi` | 原样映射 |
| `agy` | `agy` | 原样映射 |
| 其他未知值 | 原样保留 + 输出 warning | 允许用户后续安装自定义 Runtime 插件承接 |

---

## 4. 官方业务插件表映射（在对应插件启用时导入）

| v1 真实表名 | v2 插件目标表 | 转换说明 |
| :--- | :--- | :--- |
| `roadmap_stages` | `p_roadmap_stages` | 直接映射（时间转毫秒整数） |
| `roadmap_tasks` | `p_roadmap_tasks` | 直接映射（`completed` 转为 boolean/0-1） |
| `scheduled_tasks` | `p_scheduler_tasks` | 直接映射，保留 cron、timezone、kind、fresh_context、notify |
| `scheduled_task_runs` | `p_scheduler_runs` | 直接映射历史执行记录与关联 `message_id` / `thread_id` |
| `agent_run_metrics` | `p_metrics_runs` | 直接映射 token / ttft / tps / cost / duration 统计 |
| `notification_settings` | `p_notifications_channels` | 每条启用的组织 Webhook 转换为一条 `type = 'webhook'` 的通知渠道记录 |

---

## 5. 分阶段验证计划

- **M1**：实现核心领域表（第 2 节）的 `agentx migrate-v1 --core-only` 并纳入自动化测试，验证从 v1 fixture 库导入后可正常登录、浏览频道/帖子、正确识别所有历史 Agent 回复身份与附件。
- **M3**：补全业务插件表（第 4 节）导入与 `--dry-run` 汇总报告，并使用一份脱敏后的真实 v1 数据库做端到端导入验收。
