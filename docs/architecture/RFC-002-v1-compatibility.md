# RFC-002 · 从 AgentX v1 一次性导入历史数据

[RFC-001](./RFC-001-v2-architecture.md) 的配套设计。v2 可以直接从空库启动。需要旧记录时，导入器尽量保留项目、Agent 配置和可阅读的对话。所有旧表名、旧 Runtime 名称和转换逻辑都限定在导入器与测试样本内。内核、插件 SDK 和 Web 只处理 v2 模型。

## 1. 导入后会发生什么

| v1 的 `agents.kind` | v2 Runtime | 变化 |
| --- | --- | --- |
| `claude`、`claude-persistent` | `claude` | 统一使用持久化 Claude Code |
| `codex`、`codex-persistent` | `codex` | 统一使用持久化 Codex app-server |
| `pi`、`agy`、`fake` | 同名 | pi 和 agy 使用持久化进程，fake 用于测试 |

**历史消息可查，下一次运行新建模型会话。** 跳过 `agent_sessions`、待答问题、队列和后台任务。跳过 `api_sessions`，用户需重新登录。预检和正式报告都列出由临时进程转为持久化的 Agent，并明确提示会话重置。v2 不提供临时进程选项或旧名称别名。

## 2. 数据取舍

| 范围 | 转换规则 |
| --- | --- |
| 用户与项目 | 优先保留用户、组织、项目、工作区、频道、帖子和 Agent 的 ID 与关联。`memberships` 转为 `org_members`，频道类型 `thread` 转为 `forum`。工作区保留路径，不复制代码目录。 |
| 参与者 | 频道以 `channel_agents` 为准，保留工作区覆盖。帖子无 `thread_agents` 时继承频道，有记录时限定到指定成员。旧 `conversation_bindings` 只用于识别遗留会话，不追加到现有成员列表。无法确定归属时报告，避免扩大成员范围。 |
| 消息与回复 | 保留正文、时间和回复关系。对 `sender_type=bot`，在同一组织内用 `messages.sender_id = agents.bot_user_id` 找到唯一 Agent，写入其 `agents.id`。匹配失败时保留原发送者 ID 和可用的 `bot_users.display_name` 作为历史署名，禁止据此派发任务。 |
| 附件 | 提供附件目录时按 `message_attachments` 复制可用文件到 v2 数据目录。缺文件时保留消息并报告缺失，避免引用旧库的磁盘路径。 |
| 可选数据 | 偏好、Roadmap、定时任务、指标和通知按已有 v2 功能尽量导入。缺少对应插件或字段时列入报告。导入的定时任务和外发通知默认停用，避免测试期间重复执行。 |

核对依据为 v1 的 `internal/store/sqlite/migrations/0001_init.sql:22–68`、`0002_management_workspace.sql:94–106`、`internal/app/conversations.go:315–465` 和 `internal/app/runtime_completion.go:61–62`。归档后这些路径均位于 `legacy/` 下。

## 3. 工具与验收

计划提供以下命令。

```sh
agentx migrate-v1 <v1.db> --to <new.db> [--attachments-dir <dir>] [--dry-run]
```

- 源库只读，目标必须为新库或空库。`--dry-run` 仅预检，不创建目标库或复制附件。
- 正式导入用事务写库。发生结构错误或数据完整性校验失败时回滚并清理本次暂存文件。报告按类别列出导入、转换、跳过和失败数量，异常附记录 ID 与原因。
- **M1** 用匿名 v1 样本验证核心映射，覆盖旧 Runtime 转换、孤立发送者、帖子成员继承和新会话启动。
- **M3** 交付 CLI，验证预检无写入、源库不变、失败回滚、附件缺失和导入后启动。验收以 v2 能正常查看历史并继续工作为准。旧 API、所有历史库版本和旧运行行为不在兼容承诺内。
