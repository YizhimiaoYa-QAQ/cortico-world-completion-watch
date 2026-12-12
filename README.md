# cortico-world-completion-watch（完成提醒）
喜欢麻烦点一下star₍ᐢ.ˬ.ᐢ₎♡~
> GitHub 仓库：<https://github.com/YizhimiaoYa-QAQ/cortico-world-completion-watch>（公开仓库；见文末「交付状态」）

一个 Coopanion World。它在「你等的那个东西结束」的瞬间推一条 `trigger: 'flush'` 事件，把模型叫醒，而不是让模型 `Start-Sleep` 猜时间。

一次解决两件事：

- **文件落盘**：盯下载目录，文件大小/mtime 连续 2 秒不变（可在 WebUI 面板里调），或临时文件改名成正式文件，立刻推 `download.completed`；临时文件 5 分钟没变化推 `download.stalled`。
- **进程退出**：模型把 `Start-Process` 拿到的 PID 登记进来，进程一退出立刻推 `process.exited`，带退出码和运行时长。

全部事件都是 `flush`，不排队、不等下一拍。

---

## 它推什么事件

| type | trigger | 什么时候推 | text 里有什么 |
|---|---|---|---|
| `download.completed` | `flush` | 文件稳定 2 秒；或 `.part` 等临时文件消失且正式文件出现 | 文件名、完整路径、人类可读大小、耗时、目录 |
| `download.stalled` | `flush` | 临时文件 5 分钟无变化 | 文件名、路径、已下大小、卡住多久 |
| `process.exited` | `flush` | 登记的进程退出 | 进程名、PID、退出码、从登记到退出的时长 |

同一批（同一个约 2 秒的扫描周期，外加 300ms 的合并窗口）完成多个文件时，会合并成一条事件；单条正文上限 2000 字，超出只列前 20 个，再写「等 N 个」。

所有运行文件都在 `ctx.dataDir` 下的世界子目录里：`<dataDir>\completion-watch\{settings,delivered,endpoint}.json`。本机即 `G:\coopanion\data\home\companion\data\completion-watch\`。

---

## 安装到 Coopanion

> **装完要重启 Core 才生效。重启前先问 YizhimiaoYa，桌宠会断几秒。**
> 不要改 Coopanion 安装目录里的源码，只动 `G:\coopanion\data\extensions` 下的清单和配置。

### 1. 备份清单

```powershell
$ext = 'G:\coopanion\data\extensions'
Copy-Item "$ext\package.json" "$ext\package.json.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
Copy-Item "$ext\world-owners.json" "$ext\world-owners.json.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
```

### 2. 把包加进依赖

本机开发用 `link:` 指向这个项目目录：

```powershell
# 先清掉 Coopanion 塞给子进程的 pnpm_config_*，否则 pnpm 容易读错配置
Get-ChildItem Env: | Where-Object { $_.Name -like 'pnpm_config_*' } | ForEach-Object {
  Remove-Item "Env:$($_.Name)"
}

& 'G:\coopanion\resources\app\app\shims\corepack.cmd' pnpm -C 'G:\coopanion\data\extensions' add 'link:G:\projects\cortico-world-completion-watch'
```

装完检查依赖里出现：

```json
"cortico-world-completion-watch": "link:G:\\projects\\cortico-world-completion-watch"
```

如果走 npm 发布版，则用 `pnpm add cortico-world-completion-watch@0.1.0`。

### 3. 登记世界归属

编辑 `G:\coopanion\data\extensions\world-owners.json`，加一行（id 必须和 `index.ts` 里的 `completion-watch` 一致）：

```json
"completion-watch": "cortico-world-completion-watch"
```

### 4. 启用

编辑 `G:\coopanion\data\home\companion\config.json`，在 `worlds` 里加：

```json
"completion-watch": {
  "enabled": true
}
```

### 5. 重启 Core 并确认

重启后看日志里出现 World 启动记录，并对模型说：

```text
用 download_watch_dirs 列出当前监视目录
```

看到目录列表就说明工具挂上了。再往 `C:\Users\chese\Downloads` 里 `curl -o` 一个文件，应收到 `download.completed`。

### 卸载

三处一起清，少一处都会留残余：依赖、`world-owners.json`、`config.json` 的 `worlds.completion-watch`。然后重启。

---

## 工具

### `download_watch_dirs`

```json
{"action": "list"}
{"action": "add", "path": "D:\\Downloads"}
{"action": "remove", "path": "D:\\Downloads"}
```

- 修改立即生效，不用重启；`<dataDir>\completion-watch\settings.json` 会记住。
- 默认目录：当前用户的 `Downloads`、`Desktop`、`G:\coopanion\data\tmp`（不存在的默认目录自动跳过）。
- 每个目录只扫 3 层，跳过隐藏目录（`.` 开头、`$RECYCLE.BIN`、`System Volume Information`）、`.git`、`node_modules`。

### `download_watch_status`

列出当前正在下载/刚落盘但还没判定完成的文件：路径、大小、已持续多久。没有参数。

### `watch_process`

```json
{"pid": 12345, "label": "pnpm install"}
{"pid": 12345, "label": "build", "matchName": "node.exe"}
```

- 每 2 秒检查一次，进程退出立刻推 `process.exited`。
- 进程在登记前就已经退出：立即推一条，`meta.alreadyExited = true`，退出码通常未知。
- `matchName`：当 `pid` 只是 `cmd.exe` / `powershell.exe` 这类壳时，按名字在它的后代里找真正干活的进程，找到后改盯子进程。支持 `*` 通配。
  - 限制：只按 `ParentProcessId` 找后代，不接管 Job Object；如果壳在子进程出现前就退出，可能来不及接管。
- 进程监视状态只在内存里，重启 Core 后丢失（进程本来也没了）。

### `watch_process_status`

列出在盯的进程：PID、标签、已等待多久、是否正在按名字找子进程。

---

## WebUI 设置面板

World 页的「完成提醒」有 `settings` 面板（`webUi()` 声明 + `dist/webui.js` / `dist/webui.css`）：

- **守望状态**：监视目录数、跟踪文件数、最近一次事件时间、监视中的进程数。
- **判定参数**：稳定判定时长、扫描间隔、合批窗口、卡住判定时长、去重表上限。保存走框架配置面（校验、热更新、持久化都由框架负责），改完下一拍生效，不用重启。
- **监视目录**：列表 + 二次确认删除；「添加目录」调本机目录选择器。新增目录先建基线，不会把已有文件当新下载上报。
- **最近事件**：最近 50 条完成 / 卡住 / 进程退出，5 秒自动刷新，卸载面板自动停。

配置键都在 `worlds.completion-watch.*`，老配置段缺少这些键时按默认值运行：

| 键 | 默认 | 说明 |
|---|---|---|
| `stableMs` | 2000 | 稳定判定时长（毫秒） |
| `scanIntervalMs` | 2000 | 全量扫描周期（毫秒） |
| `batchWindowMs` | 300 | 同批完成事件的合并窗口（毫秒） |
| `stalledAfterMs` | 300000 | 临时文件多久无变化报卡住（毫秒） |
| `maxTrackedFiles` | 500 | `delivered.json` 去重表上限（条） |

浏览器端产物需要构建后才会出现在 World 页：

```powershell
npm install
npm run build:webui
```

产物是 ESM bundle，默认导出 `{ panels: { settings: { mount } } }`，由 `package.json` 的 `cortico.webUiClient` / `cortico.webUiStyle` 登记。

---

## HTTP 主动上报口子（比目录猜更准）

World 启动时会在 `127.0.0.1` 上监听一个系统分配端口，把 `{url, token}` 写进：

```text
<dataDir>\completion-watch\endpoint.json
```

模型自己起下载时，下完直接「交作业」：

```powershell
$ep = Get-Content 'G:\coopanion\data\home\companion\data\completion-watch\endpoint.json' -Raw | ConvertFrom-Json
$body = @{
  path      = 'C:\Users\chese\Downloads\model.gguf'
  size      = (Get-Item 'C:\Users\chese\Downloads\model.gguf').Length
  startedAt = (Get-Date).AddMinutes(-3).ToString('o')
  source    = 'curl'
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri $ep.url -Headers @{ Authorization = "Bearer $($ep.token)" } `
  -ContentType 'application/json' -Body $body
```

- 只监听 `127.0.0.1`，端口 0 由系统分配。
- `Authorization: Bearer <token>`，token 32 字节随机；常量时间比较。
- body 上限 64 KB；`path` 必须是存在的绝对路径。
- `startedAt` 可省，省了耗时按「上报时刻」起算。
- 同一 `路径|大小|mtime` 不重复推；同一路径 30 秒内最多一条。
- `stop()` 会关监听并删掉 `endpoint.json`。

> 本机 `ctx.dataDir` 是 `G:\coopanion\data\home\companion\data`；本 World 用它的 `completion-watch` 子目录，即 `G:\coopanion\data\home\companion\data\completion-watch\`。以 `endpoint.json` 实际位置为准。

---

## 判定与去重细节

- **稳定判定**：`size` 和 `mtime` 连续 2 秒不变，且同目录没有「伴生临时文件」。
- **改名判定**：出现过的临时文件消失，且同名正式文件出现（或刚变化）→ 立即判完成。
- **临时后缀**：`.crdownload` `.part` `.partial` `.download` `.opdownload` `.tmp` `.!qb` `.aria2`。
- **伴生临时文件**：同目录里名字以正式文件名开头、或去掉临时后缀后同名的文件。比如 `movie.zip.crdownload` 会阻止 `movie.zip` 提前判完成。
- **扫描**：`fs.watch(dir, {recursive:true})` 触发 + 每 2 秒全量扫描兜底；扫描只读 `size/mtime`，不读文件内容。
- **去重**：已上报的完成项按 `路径|大小|mtime` 记入 `<dataDir>\completion-watch\delivered.json`，重启后不重报；最多 500 条，超出丢最旧；同一路径 30 秒内最多一条。扫描和 HTTP 上报并发时用同步占位保证只推一次。
- **重试**：`download.stalled` / `process.exited` 推送失败不会直接丢，下一拍再试；`delivered.json` 只在推送成功后落账。
- **启动基线**：启动时已经在监视目录里的旧文件只建基线、不补报，避免刷屏；启动后新出现或发生变化才算。

---

## 排错

### 没收到 `download.completed`

1. `download_watch_dirs` 的 `list` 里有没有这个目录？
2. 文件是不是在隐藏目录、`.git`、`node_modules`，或超过 3 层深？
3. 文件是不是 5 分钟内一直带着临时后缀？看 `download_watch_status`。
4. 看 Core 日志里有没有 `下载守望` / `目录扫描失败` / `fs.watch` 相关 warning。
5. World 是否 `enabled: true`，`world-owners.json` 和依赖是否都改了。
6. `<dataDir>\completion-watch\delivered.json` 里已有 `路径|大小|mtime` 的旧记录时不会重报；确认不是同一个文件。

### 事件到了但模型没被叫醒

检查事件是不是 `trigger: 'flush'`（本扩展全部是）。如果模型正在执行不可打断的工具，flush 会等工具返回；这是 Core 的规则，不是扩展能绕过的。

### `process.exited` 退出码是「未知」

本机可能拿不到任意既有进程的退出码：

- 进程在登记前就退出了（看 `meta.alreadyExited`）。
- 当前用户没有打开该进程句柄的权限（例如目标进程以管理员身份运行，而 Coopanion 不是）。
- 非 Windows 平台没有退出码助手，只能报告进程消失。

想稳定拿退出码：尽量在 `Start-Process` 之后立刻登记；用同一个用户运行 Coopanion 和子进程。

### HTTP 401

`endpoint.json` 里的 token 和请求头不一致，或 Core 重启后 endpoint 已换新。重新读 `endpoint.json`。

### HTTP 413

body 超过 64 KB。只传 `path`/`size`/`startedAt`/`source` 这四个字段，不要塞日志。

### 端口/定时器泄漏

`stop()` 会清掉扫描定时器、进程轮询、fs.watch、PowerShell 助手、HTTP 服务和 `endpoint.json`。自测里有一条用例专门验证 stop 后写文件不再推事件。

---

## 自测

```powershell
# 在项目目录
node selftest.ts
# 或者
npm test
```

覆盖：

- 写文件 → 稳定 → 判完成（并断言 `trigger: 'flush'`）
- `.part` 改名成正式文件 → 判完成
- 同一文件多轮扫描不重复推；`delivered.json` 超 500 条（测试里 maxDelivered=2）淘汰最旧
- 持续增长期间不判完成，停止增长后才推
- 临时文件长时间无变化 → `download.stalled`；第一次推送失败下一拍补发
- 目录 add/list/remove 立即生效并持久化
- HTTP Bearer 校验、上报事件、并发 POST 去重、stop 后删 endpoint/关端口
- 登记前已退出 PID 的 `alreadyExited` 通知
- 进程退出事件、`matchName` 改盯子进程、推送失败补发、助手打不开句柄时不误报
- stop 后不再推事件；start/stop 并发不残留资源；同一实例 stop→start 不重报
- WebUI：声明形状、`status`/`addDir`/`removeDir`/`recentEvents`、cfg 热改 `stableMs`、配置键与 defaults 一致、`dist/webui.js` 可挂载

> 在 DSH 的 Windows 沙箱里，`node --test` 会因为测试 runner 用管道 spawn 子进程而被拒绝（EPERM），直接用 `node selftest.ts` 即可。正常终端里两种都行。

---

## 验收对照

真机验收（需要装进 Coopanion 并重启 Core；当前环境未做）：

- [ ] 文件稳定/改名 5 秒内收到 `download.completed`，且模型被唤醒（自测用 250ms 稳定阈值验证逻辑；默认 2 秒实测约 4.05 秒）
- [ ] 重启 Coopanion 后同一文件不重报（`delivered.json` + 启动基线；自测覆盖）
- [ ] 手动加/删监视目录立即生效（自测覆盖）
- [ ] WebUI 面板在 World 页挂载、参数保存后热更新、目录增删与最近事件（沙箱里只验证声明、invoke 与产物形状，真机待验）
- [ ] `watch_process` 登记 sleep 10 秒进程，12 秒内收到 `process.exited` 且退出码正确（自测验证事件到达；DSH 沙箱拿不到退出码，真机待验）
- [ ] `stop()` 后无定时器/端口残留（自测覆盖，真机日志待看）
- [x] 文字全中文，README 可照着装

自测：`node selftest.ts`，28/28 通过。真机 Coopanion 安装、20 MB `curl` 验收和 GitHub 推送还没做，原因见下。

---

## 非目标 / 已知限制

- 不做下载器，不接管 curl / 浏览器 / Ghost Downloader。
- 不做断点续传、哈希校验。
- `download.stalled` 本轮只认「临时后缀文件长时间无变化」；没有预期大小时，无法判断一个直接写正式文件的下载是否「明显小于预期」。
- 进程树只做「按父 PID 找后代 + 按名字匹配」，不做 Job Object 级跟踪；壳在子进程出现前就退出时可能来不及接管。
- 进程名优先用 `ProcessName` / CIM 名字；拿不到时用 label 或 PID，正文不会重复拼 PID。
- Windows 之外没有退出码助手；`fs.watch` 的 `recursive` 在部分平台也不支持，只能靠定时扫描。
- 合批窗口是「一个扫描周期 + 300ms」；如果两个文件恰好跨两个扫描周期完成，会分成两条事件（避免为了凑 2 秒把单文件完成延迟到 5 秒验收线之外）。

## 交付状态

- 代码、自测、文件清单已完成并从本地 git 提交，已推送到 GitHub 私有仓库 `YizhimiaoYa-QAQ/cortico-world-completion-watch`。
- 新增 WebUI 设置面板（`src/webui`、`dist/webui.{js,css}`）与 `npm run build:webui` 构建脚本。
- 未安装进 Coopanion：安装要重启 Core，需先经 YizhimiaoYa 同意；本机也没有可用的审批通道。
- 真机验收（20MB 下载 5 秒内唤醒、重启不重报、退出码、stop 无泄漏）等装好后再跑。

## 许可

MIT，见 [LICENSE](./LICENSE)。
