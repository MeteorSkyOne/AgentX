# RFC-003: AgentX v2 前端全量对标 v1 迁移架构与实施规范

- **状态**: Proposed (待审定后按阶段实施)
- **分支**: `v2/ts-rewrite`
- **日期**: 2026-12-14
- **关联文档**:
  - [RFC-001: AgentX v2 全栈 TypeScript 微内核与时空可组合插件架构](./RFC-001-v2-architecture.md)
  - [RFC-002: v1 历史数据导入映射规范](./RFC-002-v1-migration.md)
- **目标读者**: 项目负责人、后续参与前端迁移与维护的 AI Agent

---

## 1. 背景、现状盘点与迁移目标

### 1.1 当前现状（截至 2026-12-14）
AgentX v2 已完成后端微内核、5 大持久化 Runtime、全部业务插件服务端与 `agentx migrate-v1` 历史数据迁移工具，同时前端已搭好**功能原型级底座**：
- **`packages/web-core`（约 4,667 行）**：已完成内核端到端 Hono RPC 客户端（`createApiClient`）、Zustand 5 大 Store（`authStore` / `navStore` / `layoutStore` / `slotStore` / `streamStore`）、WebSocket 断线重连水合、紧凑 30 条分页 + 向上滚动锚点保持、8 大 UI Slot 引擎、外部插件 ESM 动态加载器（`window.__AGENTX_SHARED__`）以及 JSON Schema 动态插件配置表单。
- **`plugins/*/src/web`（约 10,171 行）**：9 个内置插件（`roadmap`、`scheduled-tasks`、`metrics`、`notifications`、`diagrams`、`mcp-bridge`、`workspace-files`、`terminal`、`example-notes`）已各自实现独立 Hono RPC 客户端、写队列与基础页面，并在 `packages/cli/web/main.tsx` 完成装配、由 `scripts/build-bin.ts` 打入单二进制、受 `scripts/e2e-browser.py`（4,765 行 Playwright E2E）守护。

但与 `legacy/web`（约 28,229 行非测试源码）相比，当前 v2 前端仍是**纯 inline `style` 的验证壳**：
1. **无设计系统与基础 UI 组件库**：无 Tailwind CSS、无 Radix UI、无 Lucide 图标、无明暗主题切换。
2. **无生产级壳层与响应式布局**：缺少 Desktop 三栏可拖拽布局、Mobile 移动端壳、右侧抽屉面板、底部可拖拽 Terminal Dock、快捷文件浮层与全局搜索（Cmd+K）。
3. **聊天与论坛体验大幅缺失**：无 Markdown / GFM / KaTeX / 代码高亮渲染；`streamStore` 已接收的 `process`、`goal`、`plan` 尚未可视化；无多行 Composer 自动补全（`@handle` / `/cmd` / skill）、附件上传与预览、Forum 卡片视图、帖子导出与消息编辑/删除/重试。
4. **重型开发插件仍为占位实现**：`workspace-files` 仅平铺列表 + `<textarea>`（缺少递归树、多 Tab、Monaco、Git Diff、右键操作）；`terminal` 仅 `<pre>` 去 ANSI + `<input>`（缺少 xterm.js、FitAddon、实时键盘流与底部 Dock）。
5. **内核后端存在少量面向完整前端体验的 HTTP 缺口**：如实体编辑/删除、附件上传/下载、用户偏好、Provider 配额、会话上下文/Skills、消息编辑/删除与系统运维设置等。

### 1.2 核心目标
1. **100% 功能对标 v1**：v1 面向用户的全部视觉风格、交互体验与功能模块均完整迁入 v2，无功能降级。
2. **架构升级而非复制粘贴**：彻底废弃 v1 的千行巨石组件（`App.tsx`、`Shell.tsx` 百个 props 透传），全部基于 v2 的 **Zustand + TanStack Query + 两层 Hono RPC + UI Slot** 重构。
3. **全本地打包 + 重型依赖懒加载分包**：彻底移除 v1 对 `esm.sh` / `jsdelivr` 等公网 CDN 的运行时依赖，单二进制离线开箱即用；对 Monaco、xterm.js、Mermaid、Prism 实施代码分割与按需懒加载。
4. **严格遵守 v2 工程护栏**：全部非测试源文件 ≤ 450 行（建议 ≤ 300 行）、严格单向 DAG、`packages/web-core` 零静态 import 业务插件、持续通过 `bun run check` + `bun run build:bin` + `bun run e2e:browser`。

---

## 2. 设计系统、共享 UI 原语与全本地打包策略

### 2.1 视觉设计体系（完整承接 v1）
完整迁移 `legacy/web/src/index.css` 与 `legacy/web/index.html` 的视觉资产：
- **色彩与风格**：保留 v1 的 OKLCH 暖纸亮色（`--background: oklch(0.958 0.02 78)`）与深靛暗色（`--background: oklch(0.23 0.03 277)`），以及标志性的 `--shadow-chunk-xs/sm/lg/xl` 粗野描边阴影与 `--codex-color` / `--claude-color` 语义色。
- **防闪烁主题初始化**：在 `packages/cli/web/index.html` 注入同步 `<script>`，启动首帧即按 `localStorage.getItem("agentx.theme")`（默认 `"dark"`）同步 `document.documentElement.classList.toggle("dark")` 与 `colorScheme`；`useLayoutStore` 启动时读取该值并在切换主题时同步写回 DOM 与 `localStorage`。
- **静态图标资产**：将 `legacy/web/public/` 下的 `favicon.ico`、`apple-touch-icon.png`、`icon.png` 迁入 `packages/cli/web/public/`。
- **字体离线化**：移除对 Google Fonts 的硬性阻塞依赖，采用本地 `@fontsource/baloo-2`、`@fontsource/nunito`（或精简字重子集）与系统字体栈回退；KaTeX 样式直接从本地 `katex/dist/katex.min.css` 引入，彻底摆脱 `cdn.jsdelivr.net`。

### 2.2 共享 UI 原语层（`@agentx/web-core/ui`）
为避免 9 个内置插件各自重复编写样式或拷贝 Radix 组件，在 `packages/web-core` 内建立统一的 UI 原语子出口 `@agentx/web-core/ui`：
- **导出内容**：
  - 全部 17 个 Radix + CVA 基础组件（`Avatar`、`Badge`、`Button`、`Checkbox`、`Collapsible`、`ContextMenu`、`Dialog`、`Input`、`Label`、`Resizable`、`ScrollArea`、`Select`、`Separator`、`Slider`、`Switch`、`Tabs`、`Textarea`、`Tooltip`）；
  - 通用工具与视觉组件：`cn()`、`AgentAvatar`、`agentKindColor()`、`ThemeProvider` / `useTheme()`、`EmptyState`、`ErrorBanner`。
- **外部插件共享**：通过 `window.__AGENTX_SHARED__.ui` 暴露核心 UI Primitives 与 `lucide-react` 常用图标，确保本地/npm/Git 安装的外部插件也能无缝融入统一主题。
- **Tailwind 扫描配置**：在 `packages/web-core/src/styles/index.css` 中使用 `@source` 声明同时扫描 `packages/web-core/src` 与 `plugins/*/src/web`，保证所有插件的 Tailwind 工具类由 Vite 一次性编入主 CSS，零重复样式产物。

### 2.3 全本地打包与懒加载分包方案
彻底废除 `legacy/web/vite.config.ts` 的 `cdnImportMapPlugin`（`esm.sh` importmap），改用 **Vite 全本地打包 + 动态懒加载分包**：

| 模块 | 加载策略 | 触发时机 | 备注 |
| :--- | :--- | :--- | :--- |
| **Core Shell + Chat** | 主包（首屏） | 进入页面 | 含 React 19、Zustand、TanStack Query、Radix UI、Lucide、Markdown 基础 |
| **Prism 语法高亮** | 动态按需 chunk (`prism-light` + 语言按需注册) | 渲染非纯文本代码块时 | 仅注册常用语言，避免打包全量 Prism |
| **KaTeX 数学公式** | 独立 CSS + 字体 chunk | 首次出现公式或按需加载 | `katex/dist/katex.min.css` 本地打包，字体随 `.woff2` 嵌入 |
| **Monaco Editor** | `React.lazy()` + 独立 `monaco` chunk + Vite Worker | 打开 Files 视图/浮层编辑文件时 | 禁用 CDN loader，通过 `monaco-editor` + `@monaco-editor/react` `loader.config({ monaco })` 走全本地实例 |
| **xterm.js** | `React.lazy()` + 独立 `xterm` chunk | 打开 Terminal Dock 或 Terminal 视图时 | 打包 `@xterm/xterm` CSS 与 `@xterm/addon-fit` |
| **Mermaid** | 独立 `mermaid` chunk（或保留后端渲染 + 浏览器端按需渲染） | 渲染 Mermaid 图表 / 打开 Diagrams Studio 时 | 与 `plugins/diagrams` 现有 SVG 渲染引擎协调，复杂图表支持客户端 Mermaid 完整语法兜底 |
| **各业务插件视图** | `React.lazy()` 按视图分包 | 点击对应导航/面板/浮层时 | `packages/cli/web/main.tsx` 仅同步注册轻量的 Slot 元数据，视图组件本体懒加载 |

- **静态资源嵌入**由 `scripts/build-bin.ts` 逐文件比较原始字节与 Gzip Level 9 结果，在路径、长度和压缩标志索引后依次写入较小的一份。Bun 编译插件在内存中将 `embedded-web.json` 替换为指向内嵌资源的文件路径。源码中的空字符串让开发环境继续从磁盘读取资源。
- **字体格式**要求浏览器支持 WOFF2。构建时仅去除 Nunito、Baloo 2 和 KaTeX 同路径同名字体的 WOFF、TTF 回退，保留全部字重、字符集和独立的 Codicon TTF。
- **前端分包**使用 Vite 8 和 Rolldown 的 `output.codeSplitting`。共用的预加载代码放在 `vendor-react` 中，让 Mermaid、Monaco 等模块按需加载。生产构建关闭 sourcemap，内嵌 Monaco 编辑器和 TS/JS、JSON、CSS、HTML 及默认 Worker，支持离线使用。

---

## 3. UI Slot 体系扩展与解耦机制

### 3.1 扩展 UI Slot 清单（8 → 11 个）
`packages/web-core` 绝不允许静态 `import` 任何业务插件。为完整复刻 v1 的交互布局，在 `@agentx/protocol` 的 `UiSlotIdSchema` 中保留原有 8 个 Slot，并新增 3 个壳层 Slot：

| Slot ID | 状态 | 挂载位置 | 典型使用者 |
| :--- | :---: | :--- | :--- |
| `nav.projectViews` | 既有 | 左侧项目导航（Chat 之外的主视图） | `roadmap`、`scheduled-tasks`、`metrics`、`diagrams`、`workspace-files`、`terminal`、`mcp-bridge`、`notifications`、`example-notes` |
| `conversation.headerActions` | 既有 | 对话顶部工具栏右侧按钮 | `workspace-files`（切换文件浮层）、`terminal`（切换底部终端 Dock）、`metrics`（查看会话指标） |
| `conversation.rightPanels` | 既有 | 对话右侧可折叠/拖拽抽屉 | 内置 `MembersPanel` / `AgentDetailsPanel`，以及外部插件自定义上下文面板 |
| `composer.actions` | 既有 | 输入框工具栏扩展按钮 | 外部插件快捷插入动作 |
| `composer.banners` | 既有 | 输入框上方状态条 | `BackgroundTasks`、队列/运行状态条 |
| `message.renderers` | 既有 | 按 `message.kind` 自定义消息渲染 | 扩展消息卡片插件 |
| `markdown.codeBlocks` | 既有 | Markdown 代码块按语言接管渲染 | `diagrams`（`mermaid`、`mmd`、`d2`） |
| `settings.sections` | 既有 | Account & Settings 弹窗/设置页分组 | `notifications`、`mcp-bridge`、`system-ops`、外部插件配置节 |
| **`shell.bottomDocks`** | **新增** | 主工作区底部可拖拽高度 Dock 面板 | `terminal`（复刻 v1 对话下方 `TerminalDock`） |
| **`shell.overlays`** | **新增** | 主工作区全屏/覆盖浮层 | `workspace-files`（复刻 v1 `ProjectFilesOverlay`） |
| **`shell.commandPalette`** | **新增** | `Cmd/Ctrl+K` 全局搜索弹窗数据源 | `workspace-files`（工作区文件/全文搜索）与内核（项目/频道/帖子/Agent 跳转） |

### 3.2 `UiSlotEntry` 元数据增强与跨插件 UI 事件总线
- 在 `slotStore.ts` 中为 `UiSlotEntry` 增加可选元数据：`icon?: string | ComponentType`、`group?: "primary" | "tools" | "settings"`、`shortcut?: string`、`badge?: () => number | string | null`。
- 在 `webEventHub.ts` 中新增轻量级前端 UI Action Bus（例如 `ui.openWorkspacePath`、`ui.toggleBottomDock`、`ui.toggleOverlay`）：
  - 当用户在聊天 `MarkdownRenderer` 或 `ProcessTimeline` 中点击工作区相对路径（如 `packages/kernel/src/http.ts:42`）时，`web-core` 发出 `ui.openWorkspacePath({ projectId, path, line, column })`；
  - `workspace-files` 插件监听该事件，自动拉起 `shell.overlays` 文件浮层并用 Monaco 跳转到对应文件及行列号，全程保持 **零静态依赖**。

### 3.3 Zustand Store 规划（单文件 ≤ 300 行）
沿用并适度补全现有 Store，彻底消灭 `Shell.tsx` 的 props 钻取：
- `authStore`：登录态、当前用户、当前组织。
- `navStore`：当前 `projectId`、`channelId`、`threadId`、`activeViewId` + 持久化上次选中的项目/频道。
- `layoutStore`：明暗 `theme`（双向同步 DOM & `localStorage`）、`rightPanelId`（`"members" | "agent" | slotId | null`）、`focusedAgentId`、`activeBottomDockId`、`bottomDockHeightPct`、`activeOverlayId`、`commandPaletteOpen`、`mobileNavOpen`、`settingsDialogOpen`。
- `streamStore` + `streamMerge`：流式文本、thinking、`process`、`goal`、`plan`、待答 `InputRequest`、队列、后台任务。
- `slotStore`：11 个 UI Slot 注册表 + 禁用插件过滤。
- `preferencesStore`（或 TanStack Query 缓存）：用户偏好（`showTTFT` / `showTPS` / `hideAvatars`）与连接状态（`connected` / `reconnecting` / `offline`）。

---

## 4. v1 → v2 全量功能对标矩阵

### 4.1 认证、会话与版本同步
| v1 功能 | v1 源文件 | v2 归属 | 迁移要点 |
| :--- | :--- | :--- | :--- |
| 登录 & 首次初始化页 | `LoginView.tsx`、`LoadingSessionView.tsx` | `web-core` (`AuthGate.tsx`) | 迁入 v1 视觉卡片、加载态、错误提示与表单校验 |
| 服务端版本变更自动刷新 | `useReloadOnServerVersionChange.ts` | `web-core` (`AppShell.tsx`) | 轮询或 WS 握手读取 `/healthz` 的构建版本号，变更时带 `_agentx_version` 刷新页面 |
| WebSocket 连接状态指示 | `useConversationSocket.ts` | `web-core` (`AppShell.tsx` + `layoutStore`) | 暴露 `connected / reconnecting / disconnected` 状态徽章，保留 v2 断线重连水合机制 |

### 4.2 桌面端与移动端壳层
| v1 功能 | v1 源文件 | v2 归属 | 迁移要点 |
| :--- | :--- | :--- | :--- |
| Desktop 三栏可拖拽壳 | `DesktopShell.tsx` (811 行) | `web-core/components/shell/`（拆 4 个文件） | 左侧项目 Rail（头像/首字母/新建/编辑）+ 项目侧栏（频道列表 + 插件视图入口 + Agents 列表）+ 中央主区 + 右侧可拖拽抽屉 + 底部可拖拽 Dock |
| Mobile 响应式壳 | `MobileShell.tsx` (849 行) | `web-core/components/shell/`（拆 3 个文件） | 窄屏顶部 Header + 侧滑抽屉导航 + 移动端 Members/Agent/Files/Terminal 全屏 Sheet 切换 |
| 项目/频道/帖子/Agent 弹窗 | `ShellDialogs.tsx` (1003 行) | `web-core/components/dialogs/`（按实体拆 4 个文件） | 拆分 `ProjectDialog`、`ChannelDialog`（含 Team 预算 `teamMaxBatches`/`teamMaxRuns`）、`ThreadDialog`、`AgentDialog`（含全部字段与头像设置） |
| 全局快捷搜索（Cmd+K） | `ProjectSearchDialog.tsx` | `web-core/components/shell/CommandPalette.tsx` | 聚合项目/频道/帖子/Agent 导航 + `shell.commandPalette` 插件搜索结果（如工作区文件/全文搜索） |
| 频道列表与操作 | `ChannelList.tsx` | `web-core/components/shell/ChannelList.tsx` | 区分 `# text` 与 `Forum` 频道图标、选中态、编辑/删除右键或行内操作 |

### 4.3 核心聊天、流式过程与论坛
| v1 功能 | v1 源文件 | v2 归属 | 迁移要点 |
| :--- | :--- | :--- | :--- |
| Markdown 富文本渲染 | `MarkdownRenderer.tsx`、`remarkLatexMath.ts`、`message-pane/markdown.tsx` | `web-core/components/markdown/` | `react-markdown` + `remark-gfm` + `remark-math` + `remarkLatexMath` + `rehype-katex` + 工作区路径识别点击跳转；代码块优先命中 `markdown.codeBlocks` Slot，未命中交由 `CodeBlock` |
| 代码块高亮与复制 | `CodeBlock.tsx` | `web-core/components/markdown/CodeBlock.tsx` | `react-syntax-highlighter` (`prism-light`) 懒加载语言 + 明暗主题联动 + 一键复制反馈 |
| 工具调用过程时间线 | `ProcessTimeline.tsx` (1143 行) | `web-core/components/chat/process/`（拆 4 个文件） | 拆分为类型/分组逻辑（`subagentGrouping.ts`）、单条目视图、Subagent 嵌套卡片（含停止 Subagent 按钮）、时间线容器；支持历史消息大详情按需展开 |
| Goal & Plan 进度卡 | `RunProgress.tsx` | `web-core/components/chat/RunProgress.tsx` | 直接消费 `streamStore` 中的 `run.goal` / `run.plan` 与历史消息 `metadata`，渲染目标状态、Token/时间预算与步骤清单 |
| 交互式提问卡片 | `QuestionPrompt.tsx` | `web-core/components/chat/QuestionPrompt.tsx` | 支持选项卡片（含 `description`）、自由文本自定义回答、多提问排队展示 |
| 消息指标徽章 | `messageMetrics.ts` | `web-core/components/chat/messageMetrics.ts` | 受 `user_preferences`（`showTTFT` / `showTPS`）控制，展示 TTFT、TPS、总耗时、Token 与模型名 |
| 消息列表、引用与操作 | `MessagePane.tsx`、`MessageItems.tsx`、`conversationTimeline.ts` | `web-core/components/chat/`（拆 4 个文件） | 融合 v2 紧凑 30 条分页/锚点保持；补齐消息分组、头像隐藏偏好、引用回复预览、编辑/删除/失败重试、队列卡片（Steer/Remove） |
| 附件预览与下载 | `MessageAttachments.tsx`、`AttachmentPreviews.tsx` | `web-core/components/attachments/` | 图片缩略图 + 灯箱预览、文本/代码附件预览、通用文件大小与下载按钮（走带 Bearer Token 的 Blob 拉取） |
| 富输入框与自动补全 | `Composer.tsx`、`composerAutocomplete.ts`、`useDraftAttachments.ts`、`UploadProgressBar.tsx` | `web-core/components/composer/`（拆 4 个文件） | 多行自适应、IME 组合态保护、`@handle` / `/command`（拉取 `api.commands()`）/ `$skill` 自动补全、拖拽/粘贴文件 + XHR 上传进度条、引用回复条、挂载 `composer.actions` & `composer.banners` |
| 后台任务状态条 | `BackgroundTasks.tsx` | `web-core/components/chat/BackgroundTasksBar.tsx` | 升级现有 `BackgroundTasksPanel.tsx` 到 v1 视觉与输出日志弹窗、支持一键停止与状态轮询/WS 同步 |
| Forum 论坛视图与导出 | `ThreadForum.tsx`、`PostShareActions.tsx` | `web-core/components/forum/` | 论坛帖子卡片列表、搜索过滤、首帖发帖（含正文与附件上传）、标题编辑/删除、Markdown 导出（可选含 Process） |

### 4.4 Agent 管理、成员绑定与设置中心
| v1 功能 | v1 源文件 | v2 归属 | 迁移要点 |
| :--- | :--- | :--- | :--- |
| Agents 侧栏列表 | `AgentsSidebar.tsx`、`agentLists.ts` | `web-core/components/agents/AgentsSidebar.tsx` | 显示在线/运行状态、Runtime 类型标识色、快速打开详情与创建入口 |
| Agent 详情与编辑面板 | `AgentDetailsPanel.tsx` (713 行)、`AgentEnvEditor.tsx`、`AgentProviderLimits.tsx` | `web-core/components/agents/`（拆 4 个文件） | 基础配置（名称/Handle/Kind/Model/Effort/Fast/Yolo/Enabled）、System Prompt 与 `append/replace` 模式、密钥脱敏环境变量编辑器、Provider 配额查询与刷新、已绑定频道列表与快捷跳转 |
| 会话成员与工作区面板 | `MembersPanel.tsx` | `web-core/components/agents/MembersPanel.tsx` | 频道/帖子成员多选绑定、每个 Agent 的 `runWorkspaceId` 覆写、展示各 Agent 当前会话 Context Usage（进度条 + Token 数 + `/clear` 重置入口） |
| 账号与系统设置中心 | `AccountSettingsDialog.tsx` (834 行)、`McpSetupSection.tsx`、`toolUpdateStatus.ts` | `web-core/components/settings/` + `settings.sections` Slot | 拆分为多 Tab/侧栏设置中心：<br>1) **账号与偏好**（显示 TTFT/TPS、隐藏头像、明暗主题、退出登录）<br>2) **插件管理**（复用升级后的 `PluginsSettingsView` + JSON Schema 表单）<br>3) **通知设置**（由 `plugins/notifications` 注入 `settings.sections`）<br>4) **MCP 接入与策略**（由 `plugins/mcp-bridge` 注入 `settings.sections`，含 `McpSetupSection` 一键配置指引）<br>5) **服务器设置 / CLI 工具更新 / 自更新**（由新内置插件 `plugins/system-ops` 注入 `settings.sections`） |

### 4.5 重型开发插件升级（`workspace-files` & `terminal`）
| 插件 | v1 参考文件 | v2 升级目标 |
| :--- | :--- | :--- |
| **`plugins/workspace-files`** | `FileTree.tsx`、`WorkspaceFileBrowser.tsx`、`WorkspaceFileEditor.tsx`、`workspace-browser/*`、`workspacePaths.ts` | 1) 拆分为 ≤300 行模块：递归可展开 `FileTree`、多标签页 `WorkspaceFileTabs`（脏标记/关闭/切换）、**Monaco Editor**（`WorkspaceFileEditor`，本地加载 + 暗黑主题同步 + 语言识别 + 复制文件路径/行号 + Ctrl/Cmd+S 保存）、右键菜单（新建文件/目录、重命名/移动、删除、下载）、全文/文件名高级搜索（大小写/正则/全词/隐藏文件）、Git Status / Commit History / 分栏或 Unified Diff 查看器；<br>2) 同时注册 `nav.projectViews`（独立视图）、`shell.overlays`（对话快捷文件浮层）、`conversation.headerActions`（顶部开关按钮）、`shell.commandPalette`（工作区搜索源）；<br>3) 监听 `ui.openWorkspacePath` 事件，实现聊天路径直达文件与行号。 |
| **`plugins/terminal`** | `TerminalDock.tsx`、`terminal/TerminalPane.tsx`、`clipboard.ts`、`theme.ts`、`paneState.ts` | 1) 接入本地打包的 **`@xterm/xterm` + `@xterm/addon-fit`**，支持完整 ANSI/256 色/TUI（vim、htop 等）、随主题切换配色、剪贴板粘贴与选中复制、ResizeObserver 自动适配行列；<br>2) 多会话 Tab 栏（新建、重命名、关闭、退出状态徽章）；<br>3) 后端保留现有 HTTP+SSE 兼容的同时，新增 **PTY WebSocket 通道**以实现零卡顿键入与流式回显；<br>4) 同时注册 `shell.bottomDocks`（复刻 v1 对话下方可拖拽 Dock）、`conversation.headerActions`（开关按钮）与 `nav.projectViews`（全屏终端页）。 |

### 4.6 官方业务插件视觉与交互统一
所有内置业务插件全面改用 `@agentx/web-core/ui` 原语，保持各自 Hono RPC 与写队列逻辑不变：
- **`plugins/roadmap`**：对齐 v1 `RoadmapPanel.tsx`（阶段卡片、状态徽章、进度条、任务勾选、新建/编辑/删除、阶段与任务上下排序/拖拽排序）。
- **`plugins/scheduled-tasks`**：对齐 v1 `TasksPanel.tsx`（任务列表、启用开关、立即执行、类型切换 `agent_prompt` / `shell_command` / `forum_post`、Cron 预设与时区、Fresh Context / Notify 开关、执行历史与输出查看）。
- **`plugins/metrics`**：对齐 v1 `MetricsPanel.tsx`（项目/频道/会话维度过滤、Provider 过滤、按 Agent 分组汇总卡、TTFT/TPS/Token/Cost 格式化明细表）。
- **`plugins/notifications`**：对齐 v1 浏览器通知权限管理 + 桌面通知触发（`browser.ts`）+ Webhook 渠道配置/密钥脱敏/测试发送 + 站内通知收件箱，同时注入 `settings.sections`。
- **`plugins/diagrams`**：对齐 v1 `D2Diagram.tsx` & `MermaidDiagram.tsx`（聊天内联代码块支持缩放/平移/全屏/切源码/下载 SVG/暗黑主题联动；保留并美化 Diagrams Studio 视图）。
- **`plugins/mcp-bridge`**：融合 v1 `McpSetupSection.tsx`（Claude/Codex/Cursor 等一键接入配置复制）与 v2 原生能力（下游 MCP Server 管理 + Project/Agent 级工具开关策略），并注入 `settings.sections`。

---

## 5. 后端、Protocol 与系统插件补齐清单

为实现 100% 功能对标，需要在前端迁移早期（M-FE1）同步补齐以下契约与后端能力：

### 5.1 `@agentx/protocol` 增量契约
1. `UiSlotIdSchema` 新增 `"shell.bottomDocks"`、`"shell.overlays"`、`"shell.commandPalette"`。
2. 新增 Schema：`UserPreferencesSchema`（`showTtft`, `showTps`, `hideAvatars`）、`AgentProviderLimitsSchema`、`ConversationSkillSchema`、`ConversationContextSchema`。
3. `AgentRuntimeProvider` 新增可选方法：`getProviderLimits?(agent: Agent, options?: { force?: boolean }): Promise<AgentProviderLimits | null>`、`listSkills?(workspacePath: string): Promise<ConversationSkill[]>`。

### 5.2 `@agentx/kernel` HTTP & WS 补齐（`packages/kernel/src/http.ts`）
| 分类 | 需补齐路由 | 底层现状 |
| :--- | :--- | :--- |
| **实体编辑/删除** | `PATCH/DELETE /api/core/projects/:projectId`<br>`PATCH/DELETE /api/core/channels/:channelId`<br>`PATCH/DELETE /api/core/threads/:threadId`<br>`PATCH/DELETE /api/core/agents/:agentId` | 补齐 `ChatService` update/delete 方法（含安全级联清理、环境变量 patch 脱敏、配置签名触发持久化进程重建） |
| **成员与上下文** | `GET /api/core/threads/:threadId/members`<br>`GET /api/core/agents/:agentId/channels`<br>`GET /api/core/agents/:agentId/limits`<br>`GET /api/core/conversations/:type/:id/context`<br>`GET /api/core/conversations/:type/:id/skills` | `resolveConversationMembers` 与 `agent_sessions.context_usage_json` 已有数据基础；`limits` / `skills` 委托给对应 Runtime 插件（无实现时优雅降级返回空/unsupported） |
| **消息、附件与编排** | `PATCH/DELETE /api/core/messages/:messageId`<br>`GET /api/core/messages/:messageId/process-items/:index`<br>`POST /api/core/conversations/:type/:id/messages`（支持 `multipart/form-data` 附件上传）<br>`POST /api/core/channels/:channelId/threads`（支持带首帖 `body` + `multipart` 附件）<br>`GET /api/core/attachments/:attachmentId/content`<br>`POST /api/core/conversations/:type/:id/retry`<br>`POST /api/core/conversations/:type/:id/subagents/stop`<br>`GET /api/core/threads/:threadId/export?format=markdown&process=1` | `ChatService` 已有 `updateMessage`、`deleteMessage`、`getAttachment`；`AgentSessionHandle` 已有 `stopSubagent?`；补齐附件磁盘落盘与鉴权下载 |
| **用户偏好与版本** | `GET/PUT /api/core/me/preferences`<br>`GET /healthz` 返回构建版本（`buildVersion`） | `user_preferences` 表已建，补齐服务层读写 |
| **WS 广播** | `broadcastEvents` 补齐 `run.input_resolved` 及实体更新事件 | `events.ts` 已有 `run.input_resolved` 定义，补入 `kernel.ts` 广播列表 |

### 5.3 插件侧后端小幅补齐
1. **`plugins/terminal`**：在 `@agentx/kernel` 的 `Bun.serve` WebSocket 路由增加插件级 WS 升级委托（如 `/api/plugins/:pluginId/ws/*`），供 `plugins/terminal` 提供原生低延迟 PTY WebSocket（同时保留现有 HTTP+SSE 路由向后兼容）。
2. **`plugins/workspace-files`**：补齐单文件二进制/原始下载接口（`GET /workspaces/:workspaceId/files/content`），以及确认搜索参数支持 `caseSensitive`、`regex`、`wholeWord`、`includeHidden` 和 Git Diff `scope`/`target`/`compare`/`commit` 参数。
3. **新增官方内置插件 `plugins/system-ops`**：按 RFC-001 插件自治原则，承接 v1 的三大运维能力并注册到 `settings.sections`：
   - **Server Settings**：运行监听地址/端口、各 Runtime CLI 命令路径配置、安全重启服务；
   - **Tool Updates**：检测与更新本机 `claude` / `codex` / `pi` / `agy` CLI 工具及定时更新策略；
   - **Self Update**：检测与更新 AgentX 自身版本（支持代理/CA/Release Channel 配置）。

---

## 6. v1 巨石文件拆分红线对照表（确保全员 ≤ 450 行）

迁移过程中，以下 v1 超限文件**严禁整文件照搬**，必须按如下方案拆分：

| v1 超限文件（行数） | v2 目标模块拆分方案（目标每文件 120~300 行） |
| :--- | :--- |
| `App.tsx` (1190) + `Shell.tsx` (1363) | 由现有 Zustand Stores + TanStack Query 替代，壳层逻辑收敛到 `AppShell.tsx`（WS/水合）+ `DesktopShell` + `MobileShell` |
| `DesktopShell.tsx` (811) | `DesktopShell.tsx` + `ProjectRail.tsx` + `ProjectSidebar.tsx` + `ConversationHeader.tsx` + `BottomDockContainer.tsx` |
| `MobileShell.tsx` (849) | `MobileShell.tsx` + `MobileHeader.tsx` + `MobileNavDrawer.tsx` + `MobileSheetHost.tsx` |
| `ShellDialogs.tsx` (1003) | `ProjectDialog.tsx` + `ChannelDialog.tsx` + `ThreadDialog.tsx` + `AgentDialog.tsx` |
| `ProcessTimeline.tsx` (1143) | `subagentGrouping.ts` + `ProcessTimeline.tsx` + `ProcessItemCard.tsx` + `SubagentGroupCard.tsx` + `ProcessPayloadViewer.tsx` |
| `Composer.tsx` (597) | `Composer.tsx` + `ComposerAutocompleteMenu.tsx` + `ComposerToolbar.tsx` + `composerAutocomplete.ts` + `useDraftAttachments.ts` |
| `MessageItems.tsx` (562) + `MessageAttachments.tsx` (561) | `MessageList.tsx` + `MessageBubble.tsx` + `MessageActions.tsx` + `AttachmentGrid.tsx` + `AttachmentLightbox.tsx` |
| `AgentDetailsPanel.tsx` (713) | `AgentDetailsPanel.tsx` + `AgentBasicForm.tsx` + `AgentPromptSection.tsx` + `AgentEnvEditor.tsx` + `AgentProviderLimits.tsx` |
| `AccountSettingsDialog.tsx` (834) | `SettingsDialog.tsx` + `PreferencesSection.tsx` + `PluginsSettingsView.tsx` + 各插件 `settings.sections`（`notifications`/`mcp-bridge`/`system-ops`） |
| `useWorkspaceFileBrowser.ts` (1183) + `WorkspaceFileTreePane.tsx` (1058) + `WorkspaceFileEditor.tsx` (763) | 拆入 `plugins/workspace-files/src/web/`：`useFileTreeState.ts`、`useOpenTabs.ts`、`useGitBrowser.ts`、`FileTreePane.tsx`、`FileTreeContextMenu.tsx`、`FileTabsBar.tsx`、`MonacoEditorPane.tsx`、`GitDiffPane.tsx`、`WorkspaceSearchPane.tsx`、`FilesOverlayHost.tsx` |
| `TasksPanel.tsx` (977) | 拆入 `plugins/scheduled-tasks/src/web/`：`ScheduledTasksView.tsx`、`ScheduleCreateForm.tsx`、`ScheduleEditDialog.tsx`、`ScheduleTaskCard.tsx`、`TaskHistoryPanel.tsx` |

---

## 7. 分阶段实施路线（M-FE0 ~ M-FE6）

每个阶段均可独立合入主分支，以 **`bun run check` + `bun run build:web` + `bun run build:bin` + `bun run e2e:browser` 全绿** 作为唯一出口门禁。

| 阶段 | 核心目标 | 关键交付物 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **M-FE0: 设计系统与打包基座** | 跑通 Tailwind v4 + 主题 + UI Primitives + 全本地打包骨架 | 1) 接入 Tailwind v4、`index.css` 主题、防闪烁脚本与 `public/` 图标；<br>2) 迁入 17 个 Radix `ui/*` + `AgentAvatar` 并通过 `@agentx/web-core/ui` 与 `__AGENTX_SHARED__.ui` 共享；<br>3) `@agentx/protocol` 扩充 3 个壳层 Slot；<br>4) 升级 `AuthGate` / `LoginView`；<br>5) `build-bin.ts` 补齐字体/wasm MIME。 | 暗/亮主题切换生效；现有 E2E 全绿；单二进制离线可加载全部样式与图标。 |
| **M-FE1: 后端与 Protocol 缺口补齐** | 一次性补齐前端全量对标所需的 Kernel API、附件能力与插件通道 | 1) Project/Channel/Thread/Agent/Message `PATCH`/`DELETE`；<br>2) 附件 multipart 上传 + 鉴权下载；<br>3) `/me/preferences`、`context`、`skills`、`limits`、`retry`、`stopSubagent`、`thread export`；<br>4) Kernel 插件级 WS 升级支持 + `plugins/terminal` PTY WS；<br>5) `plugins/workspace-files` 原始内容下载与完整搜索/Git 参数；<br>6) `web-core/src/api/client.ts` 全量类型接入。 | `packages/kernel` 与相关插件单测 100% 覆盖新增端点；`bun run check` 全绿。 |
| **M-FE2: Desktop / Mobile 壳层与实体管理** | 用生产级响应式工作台替换极简侧边栏 | 1) `DesktopShell`（三栏拖拽 + 右侧抽屉 + 底部 Dock 槽位 + 浮层槽位）与 `MobileShell`；<br>2) `ChannelList`、`AgentsSidebar`、`AgentDetailsPanel`（含 Env + Limits）、`MembersPanel`（含 Context Usage）；<br>3) 4 个实体 CRUD 弹窗、`CommandPalette`（Cmd+K）、`SettingsDialog`（偏好 + 插件管理 + `settings.sections`）与版本自动刷新。 | 桌面与移动端（390px）完整可用；所有实体增删改与权限/隔离校验通过 E2E。 |
| **M-FE3: 核心聊天与论坛全量迁移** | 达到并超越 v1 核心对话体验 | 1) `MarkdownRenderer`（GFM + KaTeX + Prism 懒加载 + 路径跳转 + `markdown.codeBlocks` Slot）；<br>2) `ProcessTimeline`（Subagent 嵌套与停止）+ `RunProgress`（Goal/Plan）+ `QuestionPrompt` + `BackgroundTasksBar` + `messageMetrics`；<br>3) 富 `Composer`（`@`/`/`/`$` 补全 + 拖拽/粘贴附件 + XHR 上传进度条 + 引用回复）；<br>4) 消息编辑/删除/重试、附件灯箱/下载；<br>5) `ThreadForum` 卡片视图 + `PostShareActions` 导出。 | 完整跑通流式、工具时间线、Goal/Plan、提问、队列 Steer、附件上传下载、Forum 发帖与导出 E2E；保留最近 30 条分页零回归。 |
| **M-FE4: `workspace-files` 与 `terminal` 深度升级** | 重型开发体验全面对标 v1 | 1) `workspace-files`：递归 `FileTree` + 多 Tab + **Monaco Editor**（本地懒加载）+ 右键文件 CRUD + 高级搜索 + Git Status/History/Diff + `shell.overlays` 文件浮层 + 聊天路径点击直达；<br>2) `terminal`：**xterm.js + FitAddon**（本地懒加载）+ PTY WS + 主题/剪贴板 + `shell.bottomDocks` 底部可拖拽 Dock + 多 Tab 管理。 | Monaco 与 xterm 独立分包懒加载（首屏不加载）；文件编辑保存、Git Diff、路径跳转与交互式终端输入/resize E2E 通过。 |
| **M-FE5: 业务插件统一升级 + `system-ops` 插件** | 全量业务插件视觉统一，补齐系统运维设置 | 1) 升级 `roadmap`、`scheduled-tasks`、`metrics`、`notifications`、`diagrams`、`mcp-bridge` 全部 UI 至 `@agentx/web-core/ui`；<br>2) 新增内置 `plugins/system-ops`（Server Settings / Tool Updates / Self Update）并挂载 `settings.sections`。 | 所有业务插件 UI 风格一致、暗黑模式无异常；系统设置与通知/MCP/Diagram 全功能验证通过。 |
| **M-FE6: 全量验收、性能审计与收口** | 质量门禁收口与发布就绪 | 1) 补齐前端核心单元测试与 Playwright 视觉/交互回归用例；<br>2) 审计首屏 bundle 体积、懒加载 chunk 隔离与单二进制离线运行；<br>3) 使用 `agentx migrate-v1` 导入真实 v1 历史库做全流程体验验收（完成后按需评估归档/清理 `legacy/`）。 | `bun run check` + `bun run build:bin` + `bun run e2e:browser` 全绿；无公网 CDN 请求依赖。 |

---

## 8. 关键架构决策记录（ADR 摘要）

| 决策项 | 结论 | 理由 |
| :--- | :--- | :--- |
| **功能范围** | 100% 对标 v1，包含运维设置与重型 IDE/终端体验 | 保证 v1 用户无痛切换至 v2，避免“核心能聊但日常工具缺胳膊少腿” |
| **样式与 UI 原语共享** | Tailwind v4 + `@agentx/web-core/ui` + `window.__AGENTX_SHARED__.ui` | 内置与外部插件共享同一套主题与 Radix 原语，零重复代码 |
| **静态资源打包** | 彻底去除 `esm.sh` / `jsdelivr` CDN，全本地打包 + Monaco/xterm/Mermaid/Prism 懒加载 | 单二进制在离线/内网环境 100% 开箱即用，同时保持首屏轻快 |
| **壳层与插件解耦** | 新增 `shell.bottomDocks` / `shell.overlays` / `shell.commandPalette` 三个 Slot + UI Action Bus | 复刻 v1 的 Dock、文件浮层、路径直达与全局搜索，同时死守 `web-core` 零静态 import 插件红线 |
| **系统运维功能归属** | 独立为官方内置插件 `plugins/system-ops`，挂载 `settings.sections` | 保持 `@agentx/kernel` 专注核心通信与编排，不引入 CLI 升级/重启等运维杂项 |
| **终端传输升级** | 在兼容现有 HTTP+SSE 基础上，为 `plugins/terminal` 补齐 PTY WebSocket | xterm.js 交互式终端（TUI、方向键、快速敲击）需要全双工低延迟通道 |
| **巨石组件治理** | 严禁整文件复制 v1 超限组件，按模块拆分为 ≤ 300 行文件 | 持续满足 `bun run guardrails` 450 行硬上限与 AI 长期可维护性 |
