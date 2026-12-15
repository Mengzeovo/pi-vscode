# 更新记录

## 0.2.9 — 2026-12-15

- 修复首条消息调用技能或附带上下文时会话标题显示原始 `<skill name="..." location="...">` / `<vscode-context>` XML 标签的问题（`sessionTitle.ts`、`sessionList.ts`、`sessionCatalog.ts`、`commands.ts`、`extension.ts`、`contentProvider.ts`、`forkService.ts`）：
  - 默认标题提取逻辑自动剥离 `<skill ...>...</skill>` 与 `<vscode-context>...</vscode-context>` 包装块，并将未展开的 `/skill:<name>` 规范化为 `/<name>`；有附加问题时显示 `/<skill名> <问题首行>`，仅调用技能时显示 `/<skill名>`，对历史已有会话（含分叉与终端会话）即时生效。
- 新增会话标题自动生成与手动重新生成能力（`sessionTitle.ts`、`backend/protocol.ts`、`backend/registry.ts`、`sharedBackend.ts`、`piSession.ts`、`hub.ts`、`participant.ts`、`commands.ts`）：
  - 新建未命名会话在首轮对话正常完成后，后台经 Pi `modelRuntime.completeSimple` 发起独立单轮总结请求（不阻塞会话、不触发 `[运行中]` 状态、不污染对话上下文与缓存），清洗后自动持久化为 `.jsonl` 的 `session_info` 并在 VS Code 下拉列表与标题栏即时同步；若用户已手动命名或在生成期间重命名，则自动放弃覆写。
  - 新增配置项 `piHarness.autoGenerateTitle`（默认开启）与 `piHarness.autoTitleModel`（可选指定 `provider/modelId` 或模型 ID，留空复用当前会话模型，不可用时自动回退）。
  - 新增命令 **Pi: 生成会话标题**（`piHarness.generateTitle`，同步加入会话列表右键菜单），支持对任意已有会话手动（重新）生成标题；同时监听 Pi 的 `session_info_changed` 事件实时同步会话名称变化。
  - 新增 `test/runtime/sessionTitle.test.ts` 单元测试及 `test/ui-suite/05-auto-title.test.ts` 真实 VS Code UI 端到端回归测试。

## 0.2.8 — 2026-12-15

- 修复已完成 Pi 会话在 Chat 标题栏“按名称搜索代理会话”下拉列表中残留 `[运行中]` 前缀及悬停 `状态：运行中` 的问题（`sessionIndicator.ts`、`sessionList.ts`、`commands.ts`）：
  - 根因：VS Code `MainThreadChatSessionItemController.addOrUpdateItem` 在写入新条目之前先调用 `setSessionTitle` 触发同步重入的 `tryUpdateItemForModel`；同时非空字符串 `description` 会被转换为 `MarkdownString` 且 `MainThreadChatSessionItem.isEqual` 对 `description` 使用引用相等（`===`），导致重入调用始终判定旧项不相等并在 `await` 后将 `_items` 覆写回带 `[运行中]` 的旧状态。
  - 将 `ChatSessionItem.description` 保持为 `undefined`（细化状态保留在 `detail`、`tooltip` 与底部状态栏中），改用新建条目后经 `controller.items.add` 单次原子提交，并在 `label` 变化后追加延时确认重发（150ms / 600ms / 1800ms）以兜底与模型状态切换并发的重入竞争；`piHarness.refreshSessions` 支持强制重发。
  - 更新 `sessionIndicator.test.ts` 单元测试并新增 `test/ui-suite/04-session-status.test.ts` 端到端 UI 回归测试，覆盖新会话完成及后续多轮含文件修改结束后下拉列表与顶部标题栏状态收敛。

## 0.2.7 — 2026-12-10

- 新增会话运行状态指示（`sessionIndicator.ts`、`sessionList.ts`）：
  - 在 `ChatSessionItem.label` 前显示纯文本状态前缀（`[运行中] `、`[等待输入] `、`[失败] `，已完成/空闲保持原标题），使 Chat 标题栏代理会话下拉选择器直接可见每个会话的当前状态。
  - 同步完善 `status`（`InProgress` / `NeedsInput` / `Failed` / `Completed`）、`description`（细化到 `运行中`、`等待输入`、`正在重载`、`正在压缩`、`正在加载`、`重载失败`、`等待恢复`、`失败`）、`tooltip`（附带清洗截断后的错误详情）与 `timing`（运行期间记录 `lastRequestStarted` 且不写入 `lastRequestEnded`），并修复新建 `pending` 会话刷新时状态被重置为已完成的问题。
  - `PiSession`、`ExtensionUiBridge` 与 `PiHub` 实时追踪请求生命周期、交互等待（`questionCarousel` 及扩展 UI 对话框）、`/reload`、`/compact` 与错误信息，通过 `onDidChangeState` 零延迟同步更新条目，并对 2 秒后台心跳快照做变更比对减少冗余刷新。
  - `renameSession`、`deleteSession` 与 `continueInTerminal` 命令剥离状态前缀以使用干净标题，`reloadSession` 自动清除旧错误状态。
- 底部状态栏 **Pi** 按钮（`StatusController`、`statusSummary.ts`）动态汇总活跃会话数与状态，分别以旋转/警告/错误图标与对应警告/错误背景色提示运行中、等待输入、异常及正在清理状态，全部空闲时恢复简洁 `Pi`；`BackendRegistry.create()` 创建后立即发布一次进程快照。
- 新增 `sessionIndicator.test.ts` 单元测试覆盖状态呈现、前缀剥离、`timingEqual` 与状态栏摘要逻辑。

## 0.2.6 — 2026-12-07

- 支持在 Pi 会话运行期间并行分叉（点击“从此处派生”或执行 `/fork`）：
  - 原会话继续运行不被中止，分叉出的新会话可立即在同一共享后台中并行执行。
  - 新增纯只读快照分叉（`branchedSnapshot.ts`）：原会话运行中时直接只读解析 `.jsonl` 并在内存中生成分叉树，以独占方式（`wx`）写入新会话文件，不修改正在追加的原文件；无参 `/fork` 自动截断在当前未完成轮次之前，避免带入悬空 `toolCall`。
  - 在 `PiSession` 中保留运行中轮次的内存请求记录与起始条目 ID，点击正在运行的请求也能准确还原原输入与附件，且不会将其误判为终端轮次。
  - 运行中分叉只分叉对话历史、不恢复工作区文件，避免与并行运行的原会话发生文件竞争。
- 修复点击“从此处派生”失败时被 VS Code 检查点工具条静默吞错、表现为“点了没反应”的问题：`ForkService.fork()` 捕获非取消异常后统一写入 `Pi Harness` 输出日志并弹出错误通知，用户主动取消确认框仍保持静默。
- 新增只读快照分叉单元测试、分叉失败通知 UI 回归测试及运行中并行分叉端到端 UI 测试。

## 0.2.5 — 2026-11-25

- 消除 `compat/pi-token-usage` 启动期的全盘历史 `.jsonl` 同步扫描与瞬时内存尖峰：在 `catalogOnly` 目录轻模式下跳过激活；将 `session_start`、`turn_end` 与 `/usage footer` 页脚刷新的扫描窗口限定为当日修改的会话文件；`/usage` 各类统计命令仍保持全量历史扫描与准确汇总。
- 补全共享后台与进程管理辅助程序的异常退出诊断：
  - `SharedBackendClient` 不再因 Windows 下先触发 `disconnect` 而吞掉 `child.once("exit")` 的退出码与信号，记录近期 `stderrTail`，并在意外断开后短暂等待（最多 250ms）后端完成退出再执行 Job 清理，避免 `TerminateJobObject(..., 1)` 覆盖原生崩溃码（如 `0xC0000005` / `0xC0000409`）。
  - 正常 `BackendShutdown` 干净以退出码 `0` 结束，不再触发误报的断开/退出日志。
  - `backend/index.ts` 增加 `uncaughtExceptionMonitor`、非零/意外 `exit`（含 RSS/Heap 用量）与意外 `disconnect` 的同步 `stderr` 留证。
  - `guardian` 新增 `ProcessHandle.exitCode`（`GetExitCodeProcess`），在监测到后端退出或清理前同步输出带十六进制格式的 Win32 退出码，并修复辅助程序自身退出事件日志不被 `disconnect` 吞掉。
- 新增 `D1`/`D2` 运行时回归测试，覆盖 `ProcessHandle.exitCode`、原生异常退出码留证、正常关闭与 `pi-token-usage` 轻模式/当日窗口/全量统计闭环。

## 0.2.4 — 2026-11-25

- 修复共享后台中 `compat/pi-lens` 沙箱闭包永久泄漏问题：托管并清理 `node:perf_hooks`（`PerformanceObserver`、`monitorEventLoopDelay`）与 `node:async_hooks`（`createHook`、`AsyncLocalStorage`），在 `session_shutdown` 与激活失败路径统一回收全部沙箱资源，并显式释放 `wordIndex`、`callGraph`、`reviewGraph` 及 tree-sitter WASM 缓存。
- 为目录查询会话引入 `catalogOnly` 轻模式跳过 `pi-lens` 重型运行时初始化（仍保留 skills 发现），并在 `BackendRegistry.catalog()` 中规范化路径键、在非 `refresh` 场景复用同目录健康常驻会话（工作区默认模型/思考级别独立于会话临时切换）。
- 从 `BackendSessionSnapshot` 移除全量 `messages` 与 `Resident.partial`，并停止在高频 `message_update` 流式增量事件中广播全量会话快照。
- 移除 `compat/pi-lens/dist/runtime.cjs` 内联 SourceMap，产物体积由 `18.08 MiB` 缩减至 `5.76 MiB`。
- 新增内存回收、目录轻模式与快照瘦身运行时回归测试（工单 `PIH-MEM-001`）。

## 0.2.3 — 2026-11-22

- 留空 `piHarness.piPackagePath` 时优先定位 Pi 托管安装（依次检查 `PI_MANAGED_INSTALL_ROOT`、`PI_CODING_AGENT_DIR` 与默认 `~/.pi/agent/install` 下的 `managed-install.json` 和 `current-version`），未找到时回退到 `npm root -g`。
- 通过“在终端中继续此会话”交接托管安装的 Pi 时传递 `PI_MANAGED_INSTALL_ROOT`。
- 补充 Pi 包定位逻辑单元测试，并适配本机托管安装环境的运行环境检查。

## 0.2.2 — 2026-11-11

- 直接加载全局安装或 `piHarness.piPackagePath` 指定的 Pi，不限制 Pi 版本号。
- MCP 工具命名接口支持从 Pi 内部模块或 Pi 自带的独立 MCP 包加载。
- 新增真实安装的 Pi 加载测试，检查全局定位、指定目录以及开发依赖中的 Pi 模块。

## 0.2.1 — 2026-11-06

- 模型选择器按照 Pi 已保存的 `enabledModels` 筛选，支持模型名称、通配符和思考级别后缀。
- 项目设置优先于全局设置；多个工作区目录的筛选结果合并显示并去除重复项。
- 新会话和模型轮换使用相同的 scoped 范围，默认模型从有效范围中选择。
- 已配置范围没有匹配到可用模型时显示明确错误；刷新失败时更新模型选择器，清除旧选项。
- 新增七项真实集成测试，覆盖范围解析、默认模型、刷新、无匹配、多目录和实际 Chat 请求；本次共通过十一项相关集成与回归测试。
- 0.2.1 VSIX 在 VS Code Stable 1.145.1 中完成安装验证，七项 scoped-models 集成测试全部通过。

在 Pi 的 `/scoped-models` 中保存选择后，执行 **Pi: 刷新 Pi 模型列表**。未配置范围或范围为空时，显示全部可用模型。
