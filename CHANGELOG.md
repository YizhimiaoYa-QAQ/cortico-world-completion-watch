# Changelog

## 0.3.1 — 2026-12-20

- README 顶部加 GitHub 仓库徽章；Star 邀请补上仓库链接（npm 页面同步显示）。

## 0.3.0 — 2026-12-18

- 默认监视目录改为仅 `Downloads` 与 `Desktop`（移除原先在 Windows 上写死的本机路径，以及非 Windows 上的 `/tmp`）；`download_watch_dirs` 的工具描述同步更新。
- 新增「监听范围」配置 `worlds.completion-watch.scope`（`own` / `all`，默认 `own`，可热改）：`own` 只报 `watch_process` 登记的进程、助手添加的非默认目录里的文件以及 `watch_file` 登记的路径；`all` 报告所有监视目录里的下载，并自动发现机器上新出现的进程。配置组 schema 把该键放在最前，中英双语标题/说明。
- 新增 `watch_file(path, label?)` 工具：登记等待中的文件，走同一套稳定/卡住/改名判定与去重合批限流；默认目录里的登记路径也上报；`download_watch_status` 会列出登记路径现状；`describe.json` 同步。
- `all` 模式自动发现进程：每个扫描周期列系统进程表（Windows `Get-Process`），只追踪启动时间晚于 World 启动时间、未被登记、连续存在超过 3 秒（`AUTO_PROCESS_MIN_AGE_MS`）的新进程；退出推带「自动发现」标记的 `process.exited`；排除扩展自身/助手进程与已登记 PID；进程源可注入（`listProcesses`），自测不真实枚举系统进程；切回 `own` 停止自动发现。
- WebUI 面板：状态卡显示当前监听范围，设置区新增两档分段切换并走 `ctx.setConfig` 保存；`webUiSettings()` / `webUiStatus()` 返回 `scope`；切到 `own` 显示说明提示；中英双语；`dist/webui.js` / `dist/webui.css` 重新构建。
- 自测 28 → 35：新增 scope 配置声明/默认/非法回落、own 过滤、watch_file 完成/卡住/改名、all 默认目录上报、自动发现进程门槛与过滤、own 不自动发现、WebUI scope 热切换；老用例适配新默认 scope（扫描类用例显式使用 `scope=all`）。
- README 补充「监听范围」小节、配置表 `scope` 行与 `watch_file` 工具文档。

## 0.2.0 — 2026-12-12

新增 World 页 WebUI 设置面板。

- `webUi()` 声明：`settings` 面板、`completion-watch` 配置组，以及 `status` / `config` / `addDir` / `removeDir` / `recentEvents` invoke 方法。
- 五个判定参数改为从 `worlds.completion-watch.*` 活配置现读，默认值与老配置段兼容；扫描间隔热改后下一拍重建定时器。
- 浏览器端面板：状态卡、参数表单（`ctx.setConfig`）、目录列表（本机目录选择器 + 二次确认）、最近事件表，5 秒自动刷新，中英文按 `ctx.language`。
- 构建：`npm run build:webui` 产出 `dist/webui.js` / `dist/webui.css`，登记到 `package.json` 的 `cortico.webUiClient` / `cortico.webUiStyle`。
- 自测 23 → 28：新增声明形状、invoke、`stableMs` 热更新、配置键与 defaults 一致、产物可挂载五项。

## 0.1.0 — 2026-12-12

首个版本。

- 新增 `completion-watch` World：目录守望 + 进程退出守望，全部事件 `trigger: 'flush'`。
- 目录守望：
  - 默认监视 `Downloads`、`Desktop`、`G:\coopanion\data\tmp`，可用 `download_watch_dirs` 增删。
  - `fs.watch(recursive)` 触发 + 2 秒全量扫描兜底，最多 3 层，跳过隐藏目录、`.git`、`node_modules`。
  - 稳定 2 秒且无伴生临时文件 → `download.completed`；临时文件改名 → `download.completed`。
  - 临时文件 5 分钟无变化 → `download.stalled`。
  - 同批完成合并一条，正文上限 2000 字。
- 进程守望：`watch_process(pid, label?, matchName?)`，2 秒轮询，退出推 `process.exited`；登记前已退出立即推 `alreadyExited`；支持按名字改盯壳进程的后代。
- 去重：`data/delivered.json` 按 `路径|大小|mtime` 记录，重启不重报，最多 500 条；同一路径 30 秒最多一条。
- HTTP 上报：`127.0.0.1` 随机端口 + 随机 token，`POST /v1/report`，Bearer 常量时间校验，body 上限 64 KB，`stop()` 关闭并清理。
- 配置持久化：`data/settings.json`，改完立即生效。
- 可靠性：
  - `start` / `stop` 串行化；启动中调用 stop 不会残留端口、定时器或 endpoint；stop 后 `watch_process` 不再登记新 PID。
  - `download.completed` 用同步占位去重，扫描与 HTTP 并发时同一文件只推一条；异常路径也会释放占位。
  - `download.stalled` / `process.exited` 推送失败保留并重试，不静默丢事件。
  - 退出码助手失败（权限/句柄）时不再误报进程已退出，继续按存活轮询。
  - 进程事件补 `ProcessName`；拿不到名字时正文不重复拼 PID。
- 自测：`selftest.ts`，覆盖稳定判定、临时文件改名、去重与 500 条上限、增长边界、卡住与失败重试、目录工具、HTTP 并发去重、进程退出/matchName/助手失败、stop/start 并发、同一实例重启、describe 一致性、ISO 偏移。
