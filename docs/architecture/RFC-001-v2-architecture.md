# RFC-001: AgentX v2 全栈 TypeScript 微内核与时空可组合插件架构

- **状态**: Approved (Review 定稿，准备进入 M0 实施)
- **分支**: `v2/ts-rewrite`
- **日期**: 2026-12-12
- **关联文档**: [RFC-002: v1 历史数据导入映射规范](./RFC-002-v1-migration.md)
- **目标读者**: 项目负责人、后续参与开发与维护的 AI Agent

---

## 1. 背景、北极星指标与设计原则

### 1.1 为什么重写为全栈 TypeScript + Bun
AgentX v1（Go 4.5 万行 + React/TS 2.8 万行）验证了核心产品形态，但暴露出三个阻碍 AI 长期高速迭代的结构性问题：
1. **双语言契约割裂**：后端 Go `domain/httpapi` 与前端 TS `api/types/client` 靠人工同步，全栈迭代容易漏改。
2. **单体膨胀**：`internal/app/` 30+ 业务模块全挂在同一个 `*App` 上；前端 `App.tsx` / `Shell.tsx` / `DesktopShell.tsx` 出现千行巨石组件与近百个 props 透传。
3. **扩展点静态写死**：Runtime、Slash Commands、通知渠道、定时任务、MCP Tools、前端页面与渲染器均无法插拔。

### 1.2 三条核心北极星衡量标准
衡量 AgentX v2 架构成功与否的根本指标不是“框架有多炫”，而是下面三条面向 AI 长期维护的硬标准：
1. **AI 新增一个普通业务插件时，能否完全不修改内核与公共 Protocol 代码？**
2. **AI 修改一个 Runtime 插件时，能否通过独立测试验证它不会破坏其他 Runtime？**
3. **AI 修改核心业务后，能否通过自动化测试确认现有数据结构与关键交互行为依然稳固？**

### 1.3 五大架构原则
1. **清晰的四层划分（去耦合优先，允许稳定内核）**：插件化以降低模块耦合为目标，而不是强行消灭内核：
   ```text
   AgentX v2
   ├── Core      (通用插件基础设施：Context / Effect / Service Registry / EventBus / Hooks)
   ├── Kernel    (稳定的核心业务：Auth / Org / Project / Chat / Agent / Session / Orchestrator / Plugin Host)
   ├── Providers (可替换的基础能力接缝：Runtime / Workspace / Notification)
   └── Plugins   (完全解耦的独立业务功能：Roadmap / Tasks / Metrics / Terminal / Diagrams / 外部集成)
   ```
2. **单语言 + 两层类型分治**：后端、前端、插件 100% 严格模式 TypeScript（`strict: true`）+ Zod。内核 API 走主 Hono RPC；**每个插件自己内部独立维护自己的 Schema 与 Hono RPC**，互不污染。
3. **健全且克制的生命周期引擎（借鉴 Cordis，拒绝过度设计）**：吸收 Cordis 论文（*A Programming Paradigm for Spatiotemporal Composability*）最核心的 **可逆副作用（`effect` LIFO 清理）+ 显式依赖注入（`Service` / `inject`）+ 5 态排空状态机（`DRAINING`）**；首版显式优于隐式，砍掉黑盒式响应式级联热替换。
4. **个人完全信任定位 + 护栏式权限声明**：面向个人自托管使用场景，不引入重型 OS 沙箱或 iframe 隔离；保留 `permissions` 声明作为 **AI 开发防越界护栏与能力审计清单**。
5. **不背历史技术债**：v2 Schema、Runtime 形态均按最好用的设计重新来过（砍掉不再使用的 `ephemeral` 模式）；v1 历史数据通过独立的 `agentx migrate-v1` 工具尽力导入，不反过来绑架 v2 内核。

---

## 2. 技术栈与 Monorepo 结构

### 2.1 技术栈选型

| 层级 | 选型 | 选型理由 |
| :--- | :--- | :--- |
| **运行时 & 打包** | **Bun 1.3.8+** | 原生 `bun:sqlite`、原生 PTY（`Bun.spawn({ terminal })`，无需 `node-pty` 编译）、原生 `Bun.serve` + WebSocket pub/sub、原生 `bun test`、原生 `bun build --compile` 单文件免依赖分发（实测最小约 98MB+，胜在零环境依赖与零原生编译） |
| **语言与校验** | **TypeScript (`strict: true`) + Zod** | AI 能力最强栈；Zod 统一承担 API 校验、类型推导、插件配置表自动渲染、MCP Tool Schema |
| **HTTP / RPC** | **Hono + Hono RPC + Dynamic Plugin Router** | 内核路由走 Hono RPC 端到端类型安全；插件路由挂在固定通配入口 `/api/plugins/:id/*` 的动态分发器上，插件内部同样使用独立 Hono RPC |
| **数据库** | **SQLite (`bun:sqlite`) + Drizzle ORM** | 单文件自托管、极高性能；Drizzle 贴近 SQL 且类型推导极强 |
| **前端框架** | **React 19 + Vite + Tailwind 4 + Radix + TanStack Query + Zustand** | 复用 v1 打磨好的 UI 组件资产；用 Zustand 彻底消灭巨石组件与百个 props 透传 |
| **代码质量与测试** | **Biome + `bun test` + Vitest (web) + Playwright** | 毫秒级 lint/format 与测试反馈环 |

### 2.2 Monorepo 目录蓝图

```text
agentx/
├── package.json                  # Bun workspace 根配置 & 全局脚本
├── tsconfig.base.json            # 严格 TS 基线配置
├── biome.json                    # 统一 lint / format 护栏（排除 legacy/）
├── docs/
│   └── architecture/
│       ├── RFC-001-v2-architecture.md
│       └── RFC-002-v1-migration.md
├── legacy/                       # 原 v1 代码只读归档区（cmd/ internal/ web/ scripts/ 等）
│                                 # 仅供 AI 迁移对照，严禁修改；在 workspace/tsconfig/biome 中彻底排除
├── packages/
│   ├── core/                     # 自研精简插件引擎：Context / Effect(LIFO) / Service Registry / Hooks / 5态状态机
│   ├── protocol/                 # 宿主公共契约（仅放核心 Domain、Kernel API、WS Events、Plugin Manifest、UI Slot 接口）
│   ├── plugin-sdk/               # 插件开发 SDK：definePlugin()、ProcessPool、Hono RPC Helper、测试 Harness
│   ├── kernel/                   # 稳定的微内核：DB、HTTP/WS、Auth、Chat、Orchestrator、RuntimeRegistry、PluginHost
│   ├── web-core/                 # 前端壳：Layout、Chat、Composer、Zustand Stores、Kernel Hono RPC、UI Slot Registry
│   └── cli/                      # CLI 入口 & 单二进制装配入口（start / dev / plugin / mcp / migrate-v1）
└── plugins/                      # 官方一等公民插件（每个插件自包含 schema/server/web/migrations/tests）
    ├── runtime-fake/             # 测试/冒烟 Fake Runtime
    ├── runtime-claude/           # Claude Code CLI（持久化 + 后台任务/自唤醒）
    ├── runtime-codex/            # Codex CLI（app-server 持久化）
    ├── runtime-pi/               # pi CLI（RPC + Bridge 扩展）
    ├── runtime-agy/              # Antigravity CLI（ACP + brainMonitor 后台任务/自唤醒）
    ├── workspace-files/          # 工作区文件树 / Monaco 编辑器 / 搜索 / Git
    ├── terminal/                 # Bun 原生 PTY 终端 Dock
    ├── scheduled-tasks/          # Cron 定时任务（支持扩展新 TaskKind）
    ├── roadmap/                  # 项目 Roadmap 看板
    ├── metrics/                  # Token / TTFT / TPS / 成本统计面板
    ├── notifications/            # Webhook / 浏览器通知（支持扩展新 Notifier Provider）
    ├── diagrams/                 # D2 / Mermaid 渲染器
    └── mcp-bridge/               # 聚合内核与所有插件的 MCP Tools（默认全开 + 按项目/Agent 开关）
```

### 2.3 单个业务插件的标准自治目录结构
每个插件完全自包含，新增或修改插件时**零改动 `@agentx/kernel` 与 `@agentx/protocol`**：

```text
plugins/roadmap/
├── package.json
├── manifest.ts                   # 插件元信息、inject 依赖、permissions、Zod configSchema
├── schema.ts                     # 插件专属领域模型、API 入参/出参 Zod Schema（前后端共享）
├── migrations/                   # 插件专属表迁移（命名空间前缀 p_roadmap_*）
├── server/
│   ├── index.ts                  # 后端入口：setup(ctx)
│   └── routes.ts                 # 导出 Hono 子路由 & export type RoadmapRoutes = typeof routes
├── web/
│   ├── index.ts                  # 前端入口：setupWeb(ui) 注册 UI Slots
│   ├── client.ts                 # 使用 hc<RoadmapRoutes>('/api/plugins/roadmap') 获端到端类型
│   └── RoadmapView.tsx
└── tests/
    └── roadmap.test.ts           # 基于 createTestHost() 的独立闭环单测
```

### 2.4 包依赖有向无环图（严格单向，CI 强制校验）

```text
@agentx/cli  (装配与单二进制构建入口)
 ├──▶ @agentx/kernel     (稳定的核心业务)
 │     ├──▶ @agentx/plugin-sdk
 │     ├──▶ @agentx/core     (通用插件基础设施)
 │     └──▶ @agentx/protocol (宿主公共契约)
 ├──▶ @agentx/web-core   (前端壳 & Slot 引擎)
 │     ├──▶ @agentx/plugin-sdk
 │     └──▶ @agentx/protocol
 └──▶ plugins/*          (所有官方 & 第三方插件)
       ├──▶ @agentx/plugin-sdk
       │     ├──▶ @agentx/core
       │     └──▶ @agentx/protocol
       └──▶ @agentx/protocol
```

> **铁律**：`plugins/*` 禁止直接 import `@agentx/kernel` 的内部实现文件；业务插件专属 Schema 禁止写入 `@agentx/protocol`。

---

## 3. 自研插件引擎与生命周期机制（`@agentx/core`）

遵循“**显式优于隐式、确定性优先、零泄漏清理**”原则，聚焦实现 Cordis 最有价值的核心子集，避免首版引入难以追踪的隐式黑盒行为。

### 3.1 首版核心能力 vs 延后能力边界

| 能力 | 首版（M0） | 延后（M4 / 按需） | 说明 |
| :--- | :---: | :---: | :--- |
| `Context` & `Scope` | ✅ | | 每个插件实例独立作用域与配置视图 |
| `ctx.effect(fn)` + LIFO 逐项容错回滚 | ✅ | | 所有注册动作强制绑定生命周期，自动清理 |
| `Service Registry` + 显式 `inject` 拓扑启动 | ✅ | | 声明依赖服务，启动时校验缺漏与循环依赖 |
| 5 态生命周期状态机 + `DRAINING` 排空保护 | ✅ | | 卸载/重载长任务插件前安全排空，防止状态损坏 |
| `EventBus` + `Hooks`（优先级/超时/降级） | ✅ | | 全链路事件监听与同步拦截管道 |
| 分层静态配置（Global → Org → Project → Channel） | ✅ | | 业务调用时按作用域合并读取配置 |
| 响应式依赖自动级联重建 | | 延后 | 避免 AI 难以追踪的隐式级联重挂载 |
| 任意层级 `Context` 运行时动态分叉 | | 延后 | 首版用显式 `scope` 参数传给 `config.get(scope)` 替代 |
| 运行中长任务 Runtime 无损热替换 | | 延后 | 首版采用 `DRAINING` 等任务结束（或用户强制停止）再重载 |
| 进程外 JSON-RPC 2.0 跨语言桥接 | M3 | | 支持 Python/Go 等外部插件 |

### 3.2 健全的 5 态生命周期状态机

```text
REGISTERED ──▶ STARTING ──▶ ACTIVE ──▶ DRAINING ──▶ STOPPED
                  │            │           │
                  ▼            ▼           ▼
                FAILED ◀───────┴───────────┘
               (自动触发已登记 effect 的 LIFO 回滚)
```

**关键防出错保障机制：**
1. **启动期显式拓扑校验**：
   - 加载阶段收集所有启用插件的 `inject.required` / `inject.optional` 与提供的 `Service` 列表；
   - 进行确定性拓扑排序；若存在缺失必选依赖或循环依赖，启动期直接抛出清晰诊断信息；
   - 单个非核心插件在 `STARTING` 阶段抛错时，自动进入 `FAILED` 并**立刻回滚该插件已经登记的半成品 `effect`**，不拖垮宿主和其他插件。
2. **强制 `ctx.effect()` 登记与容错 LIFO 回滚**：
   - 所有宿主注册 API（`ctx.events.on`、`ctx.hooks.use`、`ctx.http.route`、`ctx.commands.register`、`ctx.runtimes.register`、`ctx.mcp.registerTool`）内部全部包装为 `ctx.effect()`；
   - 卸载时按 **LIFO（后进先出）** 顺序依次执行每个 `disposer`，**每个 disposer 独立 `try/catch` + 超时保护（默认 5s）**，确保单个资源清理异常不会导致后续资源漏清理。
3. **排空保护（`DRAINING`）**：
   - 插件可注册 `onDrain(signal)` 回调（例如 Runtime 插件声明“当前是否还有进行中的 Run / Pending InputRequest”、Terminal 插件声明“是否还有活跃 PTY”）；
   - 正常停用/重载时先切 `DRAINING`（拒绝接收新请求，等待在途任务结束或达到排空超时）；若用户明确点击“强制重载”，则触发取消信号（`cancel` + 清理子进程）后再执行 LIFO 回滚；
   - 重载新版本若 `STARTING` 失败，保留清晰错误状态与日志，不破坏数据库持久状态。
4. **Hook 故障隔离**：
   - 同步拦截 Hook（Waterfall）按 `priority` 串行执行，默认单插件超时 `3000ms`、降级策略 `fail_open`（记录错误并跳过，绝不卡死主对话链路；确需强阻断的 Hook 可显式指定 `fail_closed`）。

### 3.3 双模插件运行机制（TS 一等公民 + M3 跨语言桥接）

```text
               @agentx/core 插件引擎
          ┌──────────────┴──────────────┐
          ▼                             ▼
  In-Process Loader (M0)       Out-of-Process Bridge (M3)
  (同进程 ESM / TS)            (JSON-RPC 2.0 stdio/UDS)
          │                             │
          ▼                             ▼
  TS/JS 插件 (内置 & 本地)      Python / Go / Rust 插件
  零开销 + 自带独立 web/ UI     独立子进程映射为标准 Effect
```

---

## 4. 两层 API 契约与全能力暴露面

### 4.1 动态插件路由 + 两层独立 Hono RPC（彻底解耦静态类型与动态插件）

```text
HTTP 请求
 ├── /api/core/*   ──▶ Kernel Hono App（编译期静态路由，Web-Core 通过主 Hono RPC 获端到端类型）
 └── /api/plugins/:pluginId/*
                   ──▶ 固定通配入口 ──▶ PluginRouterRegistry (Map<pluginId, Hono>)
                                         ├── roadmap   (内部独立 Hono RPC ↔ plugins/roadmap/web)
                                         ├── metrics   (内部独立 Hono RPC ↔ plugins/metrics/web)
                                         └── <any-ext> (运行时随时增删，卸载自动 delete)
```

- **动态性**：Hono 主应用只注册一条固定的 `/api/plugins/:pluginId/*` 转发器，绕开 Hono `SmartRouter` 启动后不可增删路由的限制；插件加载时注册子 Hono 实例，卸载时 `ctx.effect` 自动移除。
- **类型安全**：`@agentx/protocol` 只维护宿主公共契约；每个插件在自己目录内共享 `schema.ts` 并用 `hc<PluginRoutes>('/api/plugins/<id>')` 获得完整的端到端编译期类型安全。

### 4.2 信任模型与护栏式权限清单
- **信任定位**：AgentX v2 面向**个人自托管完全信任环境**，首版不构建 OS 沙箱或前端 iframe 隔离；
- **权限清单定位**：`manifest.permissions` 作为**防 AI 写插件越界误操作的开发护栏**与**插件能力审计清单**（当插件通过 `ctx` 调用未声明能力时，开发期与测试期立刻报错提醒）。

核心权限枚举：`chat:read`, `chat:write`, `agents:read`, `agents:write`, `orchestrator:run`, `orchestrator:intercept`, `events:subscribe`, `events:emit`, `workspace:read`, `workspace:write`, `terminal:exec`, `http:routes`, `http:public_webhook`, `runtime:register`, `mcp:register`, `storage:kv`, `storage:secrets`, `db:tables`, `system:read`。

### 4.3 Host API（宿主暴露给插件调用的全量能力）
1. **`ctx.chat`**：Org / Project / Channel / Thread CRUD；发送/编辑/删除消息（支持自定义 `kind`、`content_json`、`metadata_json`、附件）；管理会话成员；按关键词与游标检索历史消息。
2. **`ctx.agents`**：Agent CRUD；查询在线状态与 Provider 配额；管理 Agent Session 边界与 Context Usage。
3. **`ctx.orchestrator`**：触发单 Agent 或 Team Run；对运行中会话执行 `steer` / `cancel` / `stop` / `stopSubagent` / `resetContext`；查询/代答 `InputRequest`；查询/停止 Background Tasks。
4. **`ctx.workspaces`**：目录树、文件读写、全文搜索、Git status / diff / history。
5. **`ctx.storage`**：
   - `kv.get / set / delete / list(prefix)`（按 `plugin_id + scope` 隔离，支持 TTL）；
   - `secrets.get / set / delete`（脱敏存储）；
   - `config.get(scope?)`（自动按 `Global → Org → Project → Channel` 合并并经 Zod 校验）。
6. **`ctx.events` & `ctx.ws`**：订阅强类型内核与插件事件；向指定组织/会话的前端 WebSocket 推送自定义事件。
7. **`ctx.http`**：通过 `PluginRouterRegistry` 动态挂载 `/api/plugins/:pluginId/*` 路由与 WebSocket（支持 `public: true` 公开 Webhook）。
8. **`ctx.db`**：在声明 `db:tables` 后获取插件隔离的 migration 注册入口（强制表名前缀 `p_<plugin>_`）。
9. **`ctx.logger`**：带 `pluginId` 标签的结构化日志。

### 4.4 Extension Points（插件向宿主注册的全量扩展点）
1. **核心链路 Hooks**：
   - 同步拦截型：`message.beforeSend`、`prompt.beforeBuild`（动态注入 System Prompt / RAG 记忆 / 附件）、`run.beforeStart`、`inputRequest.beforeAsk`（自动审批或转发至外部 IM）、`team.beforeHandoff`；
   - 异步观察型：`message.afterCreate`、`run.onDelta`、`run.afterComplete`、`run.onFailed`、`backgroundTurn.onWakeup`。
2. **自定义 Slash Commands（`ctx.commands.register`）**：自动同步至前端 Composer 补全列表。
3. **自定义 Agent Runtime（`ctx.runtimes.register`）**：注册新的 `agent.kind`。
4. **自定义 MCP Tools（`ctx.mcp.registerTool`）**：
   - 使用 Zod 声明入参 Schema 与 handler，汇聚到统一的 `mcp-bridge` 服务；
   - **默认全开**：新插件注册的 MCP 工具默认对所有 Agent 可用，开箱即用；
   - **保留细粒度自定义开关**：支持在 Project 或 Agent 级别按插件/工具名配置禁用列表或白名单覆盖。
5. **自定义通知 Provider & 定时任务执行器**：按三角色接缝模式自由追加。

---

## 5. 全新 v2 数据库 Schema 设计（SQLite + Drizzle）

完全按 v2 最佳模型设计，不背 v1 历史包袱（去掉 `bot_users` 等冗余中间表；统一带业务前缀的 ID，如 `usr_`、`org_`、`prj_`、`chn_`、`thr_`、`msg_`、`agt_`、`wks_`；时间戳统一 UTC 毫秒整数；JSON 字段统一 `_json` 后缀并配 Zod 解析）。

### 5.1 核心领域表（`@agentx/kernel`）

| 表名 | 关键字段与设计说明 |
| :--- | :--- |
| `users` | `id`, `username`, `display_name`, `password_hash`, `password_updated_at`, `created_at`, `updated_at` |
| `api_sessions` | `token_hash`, `user_id`, `expires_at`, `created_at` |
| `user_preferences` | `user_id`, `preferences_json`, `updated_at` |
| `organizations` | `id`, `name`, `created_at`, `updated_at` |
| `org_members` | `(org_id, user_id)`, `role` (`owner \| admin \| member`), `created_at` |
| `workspaces` | `id`, `org_id`, `type`, `name`, `path`, `config_json`, `created_by`, `created_at`, `updated_at` |
| `projects` | `id`, `org_id`, `name`, `workspace_id`, `created_by`, `created_at`, `updated_at` |
| `channels` | `id`, `org_id`, `project_id`, `type` (`text \| forum`), `name`, `settings_json`（含 `team_max_batches`/`team_max_runs`）, `archived_at`, `created_at`, `updated_at` |
| `threads` | `id`, `org_id`, `project_id`, `channel_id`, `title`, `created_by`, `archived_at`, `created_at`, `updated_at` |
| `conversation_members` | `(conversation_type, conversation_id, agent_id)`, `run_workspace_id`, `created_at`, `updated_at`（统一频道与论坛帖子成员；帖子无行时继承频道成员） |
| `messages` | `id`, `org_id`, `conversation_type`, `conversation_id`, `sender_type` (`user \| agent \| system`), `sender_id`（Agent 消息直接存 `agent.id`，告别 `bot_users`）, `kind`, `body`, `content_json`, `metadata_json`, `reply_to_id`, `created_at`, `updated_at` |
| `attachments` | `id`, `message_id`, `org_id`, `filename`, `content_type`, `kind`, `size_bytes`, `storage_path`, `created_at` |
| `agents` | `id`, `org_id`, `kind`, `name`, `handle`, `description`, `model`, `effort`, `system_prompt`, `system_prompt_mode` (`append \| replace`), `config_workspace_id`, `default_workspace_id`, `flags_json` (`enabled/fast/yolo`), `env_json`, `mcp_config_json`（自定义 MCP 工具开关）, `runtime_config_json`, `created_at`, `updated_at` |
| `agent_sessions` | `(agent_id, conversation_type, conversation_id)`, `provider_session_id`, `status`, `context_started_at`, `context_usage_json`, `updated_at` |

### 5.2 插件引擎原生表（`@agentx/kernel`）

| 表名 | 关键字段与用途 |
| :--- | :--- |
| `plugins` | `id`, `version`, `source` (`builtin \| local \| npm \| git`), `mode` (`in-process \| out-of-process`), `enabled`, `manifest_json`, `installed_at`, `updated_at` |
| `plugin_configs` | `(plugin_id, scope_type [global\|org\|project\|channel], scope_id)` → `config_json`, `secrets_json`, `updated_at` |
| `plugin_kv` | `(plugin_id, scope_key, key)` → `value_json`, `expires_at`, `updated_at` |

### 5.3 官方业务插件专属表（独立迁移、命名空间隔离）
- `plugins/roadmap`: `p_roadmap_stages`, `p_roadmap_tasks`
- `plugins/scheduled-tasks`: `p_scheduler_tasks`, `p_scheduler_runs`
- `plugins/metrics`: `p_metrics_runs`
- `plugins/notifications`: `p_notifications_channels`

> v1 历史库向本 Schema 的一次性导入映射细节见 [RFC-002-v1-migration.md](./RFC-002-v1-migration.md)。

---

## 6. Agent 编排内核与 5 大 Runtime 插件

### 6.1 核心编排能力（`service-orchestrator`）
保留并升级 v1 的全部核心交互体验：
1. **消息队列与转向（Queue & Steer）**
2. **多 Agent 团队协作（Team Coordination）**（Leader/Worker 轮次、预算控制、`@handle` 交接）
3. **交互式提问（`InputRequest`）**（支持 `inputRequest.beforeAsk` Hook 干预或代答）
4. **目标与步骤进度（Goal & Plan Progress）**（实时快照 + 晚加入重放 + 落库）
5. **后台自唤醒回合（Background Turns）与后台任务（Background Tasks）**
6. **配置签名自动重建**：`system_prompt` / `system_prompt_mode` / `env` 变更时在空闲或排空后重建持久化子进程并无缝恢复会话。

### 6.2 通用持久化进程池（`@agentx/plugin-sdk/process`）
基于 `Bun.spawn` 实现统一进程池供所有 CLI Runtime 复用：独立进程组清理（防止孤儿进程）、Turn 互斥锁（`acquireTurn` / `claimTurn` / `releaseTurn`）、空闲超时回收、签名变更重建、与插件 `DRAINING` 状态联动。

### 6.3 5 个持久化 Runtime 插件（砍掉旧版 ephemeral 模式）

| 插件包 | `agent.kind` | 协议与迁移要点 |
| :--- | :--- | :--- |
| `plugins/runtime-fake` | `fake` | 回显、流式分片、模拟 `InputRequest` / `Goal` / `Plan`，全链路单测与 E2E 基线 |
| `plugins/runtime-claude` | `claude` | 持久化 `claude` stream-json stdio、`control_response` 授权、后台任务与自唤醒、Stop hook `/goal` 与 Todo/Task 进度 |
| `plugins/runtime-codex` | `codex` | 持久化 `codex app-server` JSON-RPC 2.0 stdio、`requestUserInput`、`thread/goal` & `turn/plan`、`-c model_instructions_file` |
| `plugins/runtime-pi` | `pi` | 持久化 `pi --mode rpc` JSONL stdio、`agent_settled` 判定、内置桥接扩展 `agentx.ts`、`subagent` 进度分组 |
| `plugins/runtime-agy` | `agy` | 持久化 `agy acp` JSON-RPC 2.0 stdio、`session/resume`、`session/request_permission`、`brainMonitor` 监听 `transcript_full.jsonl` 实现后台任务与自唤醒、配额探测 |

> v1 历史库中的 `claude-persistent` / `codex-persistent` / `claude` / `codex` 在导入时统一归并映射到 v2 的 `claude` / `codex`。

---

## 7. 前端架构重构与动态 UI Slot 体系（`@agentx/web-core`）

### 7.1 彻底根治 v1 前端巨石组件
- **服务端状态**：TanStack Query + 内核 Hono RPC（插件前端各自使用本插件的 Hono RPC）；
- **客户端状态**：拆分为 5 个精简 **Zustand** Store（每个 ≤ 150 行）：`useAuthStore`、`useNavStore`、`useStreamStore`、`useLayoutStore`、`useSlotStore`；
- **UI 资产复用**：直接从 `legacy/web/src/components/` 迁移并清理高价值基础组件（Radix `ui/*`、`MarkdownRenderer`、`ProcessTimeline`、`RunProgress`、`QuestionPrompt`、`WorkspaceFileBrowser`、`TerminalPane`）。

### 7.2 8 大动态 UI Slot（同步遵循 Effect 卸载模型）
1. `nav.projectViews`（项目左侧主导航视图）
2. `conversation.headerActions`（对话顶部工具栏按钮）
3. `conversation.rightPanels`（对话右侧抽屉面板）
4. `composer.actions`（输入框动作按钮）
5. `composer.banners`（输入框上方状态条，如 BackgroundTasks / 队列）
6. `message.renderers`（按 `message.kind` 匹配自定义消息卡片）
7. `markdown.codeBlocks`（按语言匹配自定义代码块，如 `d2`、`mermaid`）
8. `settings.sections`（支持直接基于插件 Zod/JSON Schema 自动生成设置表单，纯后端插件零前端代码即可配置）

### 7.3 前端模块加载
- **内置插件**：构建时按 lazy chunk 静态打包，按需加载；
- **外部安装插件**：由 `/api/plugins/:id/web/entry.js` 托管，前端动态 `import()` 加载并通过 `window.__AGENTX_SHARED__` 共享宿主 React / TanStack Query / UI Primitives。

---

## 8. 单二进制分发与插件安装体系

v2 支持三类插件来源无缝共存：
1. **内置插件（Bundled Builtins）**：在 `packages/cli/src/builtins.ts` 显式导入，随前端静态产物通过 `bun build --compile` 一起打进单文件可执行程序（单文件免依赖分发，开箱即用）。
2. **本地目录插件（Local Directory）**：启动时自动扫描 `$AGENTX_DATA_DIR/plugins/<name>`；Bun 单二进制内含完整 TS/JS 运行时，可直接 `import(pathToFileURL(entry).href)` 动态加载磁盘上的外部 `.ts` / `.js` 插件。
3. **远程安装插件（npm / Git URL）**：提供 `agentx plugin install <npm-pkg | git-url | local-path>`、`remove`、`list` 及 Web 管理面板，自动安装依赖并校验 Manifest。

---

## 9. AI-Native 工程护栏（Guardrails）

同步写入新版 `AGENTS.md` 并由 CI 强制执行：
1. **文件体量红线**：单文件建议 ≤ 300 行，**硬上限 450 行**（不含测试），超过必须拆分。
2. **契约先行**：改内核接口先改 `@agentx/protocol`；改插件接口只改本插件内 `schema.ts`。
3. **统一验收命令 `bun run check`**：`typecheck` + `biome check` + `bun test`（全绿才可提交）。
4. **插件测试脚手架（`@agentx/plugin-sdk/testing`）**：提供 `createTestHost()` 内存沙箱（`:memory:` SQLite + Fake Runtime），让每个插件都能在百毫秒内完成“加载 → 业务调用 → Draining → LIFO 卸载回滚”独立闭环测试。

---

## 10. 风险前置的分阶段实施路线（M0 ~ M4）

反过来先验证最可能踩坑的底层技术假设，再铺开业务：

| 阶段 | 核心目标 | 关键交付物与验收标准 |
| :--- | :--- | :--- |
| **M0: 归档 + 高风险 Spike + 引擎骨架** | **先证伪高风险假设**，再建 Monorepo 与精简插件引擎 | 1) 将 v1 代码归档至只读 `legacy/`；2) **技术验证 Spike**（单二进制编译 + 运行时动态加载外部 `.ts` 插件 + Bun 原生 PTY 读写/resize + 子进程组清理 + 1 条真实 CLI 协议冒烟）；3) `@agentx/core`（5 态状态机 + LIFO 回滚 + Service/inject + Hooks + Draining）、`@agentx/protocol`、`@agentx/plugin-sdk`（含 `createTestHost`）及新版 `AGENTS.md` |
| **M1: 完整聊天闭环 + 核心导入验证** | 跑通端到端真实可用最小系统 | `@agentx/kernel`（Auth、SQLite v2 Schema、Chat、Orchestrator、Dynamic Plugin Router、Hono RPC + Bun WS）+ `runtime-fake` + 首批 1 个真实持久化 Runtime（如 `claude` 或 `agy`）+ `@agentx/web-core`（Zustand + UI Slot + 核心聊天/InputRequest UI）+ 1 个全栈示例插件（独立 Hono RPC + UI Slot）+ **核心表 `agentx migrate-v1` 导入冒烟验证** |
| **M2: 全量 5 大 Runtime + 工作区与终端** | 达到个人日常主力可用 | 完成全部 5 个持久化 Runtime 插件（`fake` / `claude` / `codex` / `pi` / `agy`，含 Team / 队列 / Steer / Goal&Plan / Background Turns & Tasks）+ `workspace-files`（含 Git）+ `terminal`（Bun 原生 PTY） |
| **M3: 业务插件生态 + 跨语言桥接 + 完整迁移** | 全功能超越 v1 | 迁移 `scheduled-tasks`、`roadmap`、`metrics`、`notifications`、`diagrams`、`mcp-bridge`（默认全开 + 自定义开关）；进程外 JSON-RPC 2.0 桥接与 Python 示例插件；本地/npm/Git 插件安装与管理面板；完整 `agentx migrate-v1` 与 Playwright E2E 回归（验证稳定后按需移除 `legacy/`） |
| **M4: 进阶增强（按实际需求）** | 锦上添花 | 按需补齐更细粒度的作用域分叉、高级热重载体验、更多社区集成插件 |

---

## 11. 已拍板的关键架构决策记录（ADR 摘要）

| 决策项 | 最终结论 |
| :--- | :--- |
| **运行时与技术栈** | 全栈 TypeScript + Bun 1.3.8+ + Hono + Drizzle (`bun:sqlite`) + Zod + React 19 + Zustand |
| **插件引擎** | 自研精简 Cordis-style 引擎（5 态状态机 + LIFO 容错回滚 + `DRAINING` 排空 + 显式 `inject`），首版不做隐式响应式级联重建 |
| **路由与类型契约** | 内核走主 Hono RPC；插件挂在固定动态分发器 `/api/plugins/:id/*` 且插件内部独立使用 Hono RPC |
| **安全与 MCP 策略** | 个人完全信任模式（权限作为 AI 防越界护栏）；MCP 工具默认全开，保留项目/Agent 级自定义开关 |
| **Runtime 范围** | 砍掉 `ephemeral` 模式，全量迁移 5 个持久化 Runtime（`fake` / `claude` / `codex` / `pi` / `agy`） |
| **旧代码与旧数据** | v1 代码归档至只读 `legacy/`；v2 Schema 全新设计不背历史技术债，另提供 `agentx migrate-v1` 尽力导入历史数据验证 |
| **插件来源与排期** | 内置 + 本地目录 + npm/Git；M0 前置高风险技术 Spike，M3 落地跨语言 JSON-RPC 桥接 |
