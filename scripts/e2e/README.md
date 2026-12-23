# AgentX 浏览器端到端测试

从仓库根目录运行。需要 Linux、Bun、Python 3.12 或更新版本、Git 和 Bash。本地和 CI 使用 `.nvmrc` 指定的 Node.js 26 系列。使用 nvm 时，下面的 `nvm install` 会安装并启用该系列最新的稳定版。

## 本地完整验证

```bash
nvm install
export PLAYWRIGHT_NODEJS_PATH="$(command -v node)"
bun install --frozen-lockfile
python3 -m pip install -r scripts/e2e/requirements.txt
python3 -m playwright install --with-deps chromium webkit
bun run verify
```

`bun run verify` 同时启动带覆盖率的 `bun run check`、Python 测试和 `bun run build:bin`。构建完成后，桌面和移动 Chromium 全量场景与移动 WebKit 重点场景并行执行。每轮在 `dist/verify-*/` 重新构建前后端，保留原有的 `dist/agentx`。命令输出各阶段耗时和实际总耗时。安装依赖只需在首次使用或更新依赖时执行。

更新 Playwright 后需要一起安装匹配的浏览器。若需要隔离本机的 Python 依赖，可把上面的两条 Python 安装命令替换成以下步骤。未激活其他虚拟环境时，浏览器测试会自动使用这里的 Python。显式设置的 `PLAYWRIGHT_BROWSERS_PATH` 优先。

```bash
python3 -m venv .playwright-libs/venv
.playwright-libs/venv/bin/python3 -m pip install -r scripts/e2e/requirements.txt
PLAYWRIGHT_BROWSERS_PATH="$PWD/.playwright-libs" \
  .playwright-libs/venv/bin/python3 -m playwright install --with-deps chromium webkit
```

每个 Bun 测试批次使用独立的临时目录。CLI 集成测试仅在本轮构建成功后复用新的可执行文件。独立运行或构建尚未完成时，测试会自行构建。批次超时会直接报告失败和文件清单，不自动重跑。

Vite 构建时，同一 Monaco Worker 的多个入口共享编译结果。跨轮缓存默认保存在 `packages/cli/node_modules/.vite/agentx-monaco/`。Monaco 源码、依赖锁文件、Vite 配置或构建工具版本变化后会自动重建。日志里的 `Monaco: building` 表示编译，`cached` 表示读取磁盘缓存，`shared` 表示复用本轮结果。要测首次构建耗时，可在构建前删除这个缓存目录。

默认比较 HEAD 与当前工作区，包含暂存、未暂存及未跟踪文件。新增生产文件会自动触发功能门禁。在已有文件中开发新功能时加 `--feature`，并为每个功能文件重复指定 `--enforce`。提交后用 `--base` 指定开发前的提交。覆盖率按下方 CI 规则复用本轮 LCOV，缺少指定文件的报告会失败。

```bash
bun run verify --feature --enforce packages/web-core/src/components/AuthGate.tsx
bun run verify --base HEAD^
```

日志、LCOV 和浏览器报告在 `.agentx-e2e/verify-*/`。浏览器场景失败时，按输出的 `Retry` 命令用本轮二进制单独复现。排查后可以删除对应的 `dist/verify-*-failed` 文件。单独复现不会将失败的整轮验证标记为通过。

## 并发设置

按当前进程可用的逻辑 CPU 数计算默认并发数，至少 1 个。除单独运行 WebKit 向上取整外，其余均向下取整。

| 测试        | `bun run verify`         | 单独运行                                | 完整验证时指定并发数 |
| ----------- | ------------------------ | --------------------------------------- | -------------------- |
| Bun         | CPU 数的 1/4，最多 10 个 | `bun run test` 每个 CPU 一个，最多 8 个 | `AGENTX_TEST_JOBS`   |
| Chromium    | CPU 数的 1/3，最多 20 个 | `bun run e2e` 取 1/2，最多 20 个        | `AGENTX_E2E_JOBS`    |
| 移动 WebKit | CPU 数的 1/10，最多 4 个 | `bun run e2e:webkit` 取 1/3，最多 12 个 | `AGENTX_WEBKIT_JOBS` |

Bun 测试批次按其中最大文件的大小降序启动，让耗时较长的集成测试尽早运行。用 `bun run test --jobs 4` 可指定进程数，命令行优先于环境变量。

若存在可执行的 `.playwright-libs/run-webkit`，完整验证和单独运行 WebKit 都会使用它加载本地依赖。已激活 Python 虚拟环境或显式设置 `PLAYWRIGHT_BROWSERS_PATH` 时，使用指定环境。

## 选择场景

单独调试 Chromium 场景时可省去 WebKit 安装。首次使用或更新业务代码后先执行 `bun run build:bin`。仅改 Python 场景时可以复用已有的 `dist/agentx`。每次运行前请确认它包含要测的改动。

```bash
bun run e2e --list
bun run e2e:browser                  # 桌面 Chromium
bun run e2e:mobile                   # 移动 Chromium
bun run e2e:webkit -j 2              # 移动 WebKit 重点场景
bun run e2e --case 'diagram_*'       # 两端全部图表子场景
bun run e2e --case desktop.chat --case mobile.workspace
bun run e2e --jobs 6 --timeout 120
bun run e2e --device mobile --shard 1/2
python3 -B scripts/e2e/test_runner.py
```

`bun run e2e` 默认在同一个并发池中执行桌面和移动 Chromium。单独运行任一浏览器时，用 `AGENTX_E2E_JOBS` 或 `-j` 指定上限，命令行优先。内存受限时从 2 开始。用 `-j 1` 对照串行耗时。默认单场景超时 120 秒。

`--case` 接受完整场景名和模块名，支持通配符。重复指定取并集，任一模式无匹配即报错。先筛选再分片，分片编号从 1 开始。调度时按 `catalog.py` 中的 `weight` 从大到小分配任务，让耗时长的场景先跑，短场景留到最后填补空档。权重 0 的场景也会执行，所有权重采用相同的超时规则。CI 构建一次单文件程序，桌面和移动各跑两个 Chromium 分片，移动 WebKit 单独运行。目录测试检查分片无重复、无遗漏。

每次运行在 `.agentx-e2e/run-*/` 下写入 `report.json` 和各场景的 `output.log`。页面抛错后尽可能保存 `failure.png`。超时或失败返回非零退出码，输出末尾给出重跑失败场景的命令。CI 失败时上传该分片的测试输出，保留 7 天。

## 排查间歇性失败

先保留首次失败的提交号、浏览器、分片和日志。多个 Bun 批次并发出错时，测试运行器会停止分派新批次，并输出所有已启动批次的失败信息。浏览器断言失败时，`output.log` 会列出最近完成和仍未完成的请求、状态及耗时，省略查询参数、请求头和正文。CI 日志会保留长堆栈的开头和结尾。

尽量构造会触发故障的执行顺序。以下检查可以单独运行，浏览器场景需要与被测提交一致的二进制。

```bash
# 另一进程持有 SQLite 锁时打开数据库
bun test ./packages/kernel/tests/http-parity.test.ts -t 'opening a disk DB'
# 关闭输入后，在 4 KiB 管道上慢读 12 帧。检查退出码、帧 ID、内容和 stderr
bun test ./packages/cli/tests/mcp-bridge-integration.test.ts -t 'real POSIX pipe bounds'
# 在正式消息到达后暂缓 run.completed，检查流式预览是否重复
bun run e2e --case failure_retry
bun run e2e:webkit --case mobile.failure_retry
# 让更新服务离线，检查 npm 回退和错误提示
bun run e2e --case settings
```

需要比较不同调度条件时，对同一提交分别用 `--jobs 1` 和 CI 的并发数执行并保留每次结果。用例只在特定事件顺序下失败时，应把该顺序写进回归测试。单次重跑通过无法排除竞态。

## 覆盖范围

每个场景是可独立启动和复现的一组操作与断言。`catalog.py` 是两端共享的执行清单。下表列出主要功能和定位失败时可用的模块名。

| 功能                                                 | 两端共用                                                                                                 | 端特有或补充                                  |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 单文件离线资源、Gzip、缓存、字体与公式渲染           | web_assets                                                                                               |                                               |
| 初始设置、登录、组织隔离、偏好                       | switch_account、settings                                                                                 | 桌面 signin，移动 onboarding                  |
| 项目、频道、成员、代理管理                           | management、agents、forum_members                                                                        | 移动 drawer、sheets                           |
| 聊天、富文本、附件、输入法、草稿、编辑和引用         | chat、input_methods、delivery、drafts、mentions、quotes                                                  | 移动 messaging、timeline                      |
| 取消、断线恢复、并发快照、历史翻页                   | dual_cancel、reconnect、reconnect_race、pagination                                                       |                                               |
| 队列、插入当前轮、失败重试、后台任务、协作与交互授权 | queue_edit、queue_stop、steering、failure_retry、background、team、pi_selection、agy_permissions         |                                               |
| 论坛、搜索、导出、归档                               | forum、forum_members                                                                                     | 移动 thread                                   |
| 工作区文件、下载、移动、删除、编码、搜索、Git        | workspace                                                                                                | 桌面 files，移动 editor、git_changes          |
| 终端中断、多标签、退出、回放                         | terminal_tabs                                                                                            | 桌面 terminal，移动 dock                      |
| 计划、任务、指标、笔记                               | roadmap、scheduler、prompt_schedule、agent_schedule、metrics、notes                                      |                                               |
| 图表、分页、冲突、保存、重试、筛选、渲染             | diagrams、diagram_pages、diagram_conflict、diagram_saves、diagram_retry、diagram_filters、diagram_render |                                               |
| 通知、MCP、插件配置、系统运维、v1 导入               | notifications、mcp、settings、migration                                                                  | 桌面 extensions，移动 plugin_lifecycle        |
| 视口、溢出和模式切换                                 |                                                                                                          | 桌面 responsive，移动 narrow、layouts、resize |

## 隔离与边界

每个场景并行启动独立的 AgentX 服务和浏览器，两者就绪后再开始页面操作。各场景使用独立的回环随机端口、临时数据目录、SQLite 库、工作区和浏览器会话。登录和创建数据可由夹具准备，待验证的交互通过页面执行。部分场景还会核对数据库、HTTP、下载内容或磁盘字节。终端使用真实 PTY。请勿把真实密钥或生产数据加入夹具。

浏览器只允许本地请求。需要额外的浏览器会话时用 `s.new_context(...)`，以便沿用外部请求拦截规则。访问 AgentX 服务的请求由浏览器驱动直接放行，避免 Python 同步轮询接口时阻塞页面发出的请求。观察资源加载时可监听 `request` 事件。

流式回复落库后用 `expect_saved_reply(s, text)` 检查正式消息和文本唯一性。需要刷新时先确认业务操作已经完成，再调用 `s.reload()`。WebKit 会等脚本和接口请求完成，并检查后续渲染是否又触发了请求。页面异常、控制台错误和外部请求仍会令测试失败。

Claude、Codex、Pi、Agy 使用本地协议替身，通过应用的运行时插件和进程通信验证交互，不调用付费模型。移动 Chromium 使用触摸模拟，主视口为 390×844，另含 360×740 窄屏。WebKit 仅跑标记为 `webkit=True` 的场景。真机系统键盘、系统权限弹窗、推送服务、外部模型返回质量和每一种浏览器版本仍需另外验证。

新增场景时，在本目录添加定义 `run(s)` 的 Python 文件，并在 `catalog.py` 登记。默认两端执行。只有需要特定设备入口时才限制设备。共享夹具在 `fixture.py`，导航与操作在 `ui.py` 和 `actions.py`。等待用户能观察到的结果或后端响应，避免依赖其他场景留下的数据。

## CI 功能门禁

GitHub Actions 的 `Feature coverage and E2E` 汇总检查依赖单元测试、构建和所有浏览器分片。任一前置任务失败或跳过时，汇总检查失败。

CI 比较推送前后的提交，PR 则比较目标分支基线和合并结果。范围内任一提交或 PR 标题采用 `feat(scope): ...`、PR 带 `feature` 或 `feat` 标签、或新增生产 JS/TS 文件时，CI 检查本次变更的所有生产 JS/TS 文件。范围包括 `packages/*` 和 `plugins/*` 下的包根目录、`src/` 和 `web/`，排除测试、类型声明和已删除文件。在已有文件内增加功能时必须使用 `feat` 提交，CI 无法根据代码意图识别误标的修复提交。

- 采用**增量覆盖率**门禁，按文件类型区分阈值：前端 UI 组件（`.tsx`/`.jsx`）要求 **80%**，其余生产文件（后端、kernel、SDK、store、纯 TS hooks/工具等）要求 **90%**。
  - **修改已有文件**：仅校验相对基线新增或修改的可执行行（`git diff -U0` 与 LCOV `DA` 交集）达到对应阈值；纯删除或仅改注释/类型等无可执行改动时直接通过。
  - **新增文件**（或未变更的 `--enforce` 文件）：整文件的行覆盖率和函数覆盖率都必须达到对应阈值。
  - 缺少报告、新增代码所在文件未被加载均会失败。同一文件的可执行行集合一致时，命中行取并集；不同集合保留最高的实测行覆盖率，避免只导入模块的批次稀释分母。Bun 的 LCOV 只提供文件级函数计数，因此函数覆盖率仅对新增/整文件生效，采用各批次中最高的命中函数数和最高的函数总数，避免重复累加。
- 在已登记场景的新断言或更新过的断言正上方写明覆盖的源文件。使用相对于仓库根目录的完整路径，多个路径用空格隔开。只添加注释、只改断言失败文案、未执行断言或只在 WebKit 运行都不能通过。
- 共享功能默认要求桌面和移动 Chromium 均执行相应断言。两个平台可使用不同场景。仅单端可用的功能使用 `# covers[desktop]:` 或 `# covers[mobile]:`。纯 API 或 CLI 功能使用 `# covers[api]:` 或 `# covers[cli]:`，在场景内调用真实接口或可执行文件并检查结果。评审时须核对路径、端别和断言是否与功能相符。

```python
# covers: plugins/example-notes/src/web/NotesView.tsx
expect(view.get_by_text("Draft saved")).to_be_visible()
```

本地可在提交后运行以下命令复现。将 `BASE` 设为功能开发前的提交。每轮使用新目录，防止读入历史报告。加 `--feature` 可强制检查已有文件的改动。

```bash
BASE=$(git rev-parse HEAD^)
OUT=$(mktemp -d)
AGENTX_COVERAGE_DIR="$OUT/coverage" bun run check
bun run build:bin
bun run e2e --record-lines --output "$OUT/reports"
python3 -B scripts/e2e/feature_gate.py --base "$BASE" --feature \
  --coverage "$OUT/coverage" --reports "$OUT/reports"
```
