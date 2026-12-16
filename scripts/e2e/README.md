# AgentX 浏览器端到端测试

从仓库根目录运行。需要 Linux、Bun、Python 3.12 或更新版本、Git 和 Bash。首次使用或更新业务代码后，构建包含前端资源的单文件程序。

```bash
bun install --frozen-lockfile
bun run build:bin
python3 -m pip install -r scripts/e2e/requirements.txt
python3 -m playwright install --with-deps chromium webkit
bun run e2e
```

本地只跑 Chromium 时可省去 WebKit 安装。仅改 Python 场景时可以复用已有的 `dist/agentx`。每次运行前请确认它包含要测的改动。

## 选择场景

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

`bun run e2e` 默认在同一个并发池中执行桌面和移动 Chromium。单机并发数取可用逻辑 CPU 数的一半，最少 1 个，最多 12 个。WebKit 默认为最多 2 个并发。用 `AGENTX_E2E_JOBS` 或 `-j` 指定上限，命令行优先。内存受限时从 2 开始。用 `-j 1` 对照串行耗时。默认单场景超时 120 秒。

`--case` 接受完整场景名和模块名，支持通配符。重复指定取并集，任一模式无匹配即报错。先筛选再分片。耗时较长的场景优先分配，分片编号从 1 开始。CI 构建一次单文件程序，桌面和移动各跑两个 Chromium 分片，移动 WebKit 单独运行。目录测试检查分片无重复、无遗漏。

每次运行在 `.agentx-e2e/run-*/` 下写入 `report.json` 和各场景的 `output.log`。页面抛错后尽可能保存 `failure.png`。超时或失败返回非零退出码，输出末尾给出重跑失败场景的命令。CI 失败时上传该分片的测试输出，保留 7 天。

## 覆盖范围

每个场景是可独立启动和复现的一组操作与断言。`catalog.py` 是两端共享的执行清单。下表列出主要功能和定位失败时可用的模块名。

| 功能 | 两端共用 | 端特有或补充 |
| --- | --- | --- |
| 初始设置、登录、组织隔离、偏好 | switch_account、settings、preferences | 桌面 signin，移动 onboarding |
| 项目、频道、成员、代理管理 | management、agents、forum_members | 移动 drawer、sheets |
| 聊天、富文本、附件、输入法、草稿、编辑和引用 | chat、input_methods、delivery、drafts、mentions、quotes | 移动 messaging、timeline |
| 取消、断线恢复、并发快照、历史翻页 | dual_cancel、reconnect、reconnect_race、pagination | |
| 队列、插入当前轮、失败重试、后台任务、协作与交互授权 | queue_edit、queue_stop、steering、failure_retry、background、team、pi_selection、agy_permissions | |
| 论坛、搜索、导出、归档 | forum、forum_members | 移动 thread |
| 工作区文件、下载、移动、删除、编码、搜索、Git | workspace | 桌面 files，移动 editor、git_changes |
| 终端中断、多标签、退出、回放 | terminal_tabs | 桌面 terminal，移动 dock |
| 计划、任务、指标、笔记 | roadmap、scheduler、prompt_schedule、agent_schedule、metrics、notes | |
| 图表、分页、冲突、保存、重试、筛选、渲染 | diagrams、diagram_pages、diagram_conflict、diagram_saves、diagram_retry、diagram_filters、diagram_render | |
| 通知、MCP、插件配置、系统运维、v1 导入 | notifications、mcp、settings、migration | 桌面 extensions，移动 plugin_lifecycle |
| 视口、溢出和模式切换 | | 桌面 responsive，移动 narrow、layouts、resize |

## 隔离与边界

每组使用独立的进程、回环随机端口、临时数据目录、SQLite 库、工作区和浏览器会话。浏览器只允许本地请求。登录和创建数据可由夹具准备，待验证的交互通过页面执行。部分场景还会核对数据库、HTTP、下载内容或磁盘字节。终端使用真实 PTY。请勿把真实密钥或生产数据加入夹具。

Claude、Codex、Pi、Agy 使用本地协议替身，通过应用的运行时插件和进程通信验证交互，不调用付费模型。移动 Chromium 使用触摸模拟，主视口为 390×844，另含 360×740 窄屏。WebKit 仅跑标记为 `webkit=True` 的场景。真机系统键盘、系统权限弹窗、推送服务、外部模型返回质量和每一种浏览器版本仍需另外验证。

新增场景时，在本目录添加定义 `run(s)` 的 Python 文件，并在 `catalog.py` 登记。默认两端执行。只有需要特定设备入口时才限制设备。共享夹具在 `fixture.py`，导航与操作在 `ui.py` 和 `actions.py`。等待用户能观察到的结果或后端响应，避免依赖其他场景留下的数据。
