# Changelog

## 0.1.0 — 2026-12-12

首个版本。

- 新增 `download-watch` World：目录守望 + 进程退出守望，全部事件 `trigger: 'flush'`。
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
