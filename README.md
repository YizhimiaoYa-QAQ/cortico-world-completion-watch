# Completion Watch（完成提醒）

[![npm](https://img.shields.io/npm/v/cortico-world-completion-watch)](https://www.npmjs.com/package/cortico-world-completion-watch)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

一个 [Coopanion](https://github.com/Pal-AI-Lab/Coopanion) World 扩展。

它解决的问题很具体：模型发起下载或长任务之后，只能靠 `Start-Sleep` 猜时间、反复醒来查看结果，既浪费名额又浪费时间。
Completion Watch 在「被等的那件事结束」的瞬间推送一条 `trigger: 'flush'` 事件，直接叫醒模型。

覆盖两类场景：

- **文件落盘**：监视下载目录。文件大小和修改时间连续稳定（默认 2 秒）后推送 `download.completed`；临时文件改名成正式文件时立即判定；临时文件长时间无变化时推送 `download.stalled`。
- **进程退出**：登记一个 PID 后，进程退出时立即推送 `process.exited`，并附带退出码与运行时长。

所有事件均为 `flush` 触发，不排队、不等待下一拍。

如果这个扩展帮到了你，欢迎点个 Star ₍ᐢ.ˬ.ᐢ₎♡

---

## 目录

- [事件](#事件)
- [安装](#安装)
- [快速开始](#快速开始)
- [配置项](#配置项)
- [WebUI 设置面板](#webui-设置面板)
- [工具](#工具)
- [HTTP 上报接口](#http-上报接口)
- [判定与去重](#判定与去重)
- [排错](#排错)
- [开发与测试](#开发与测试)
- [设计约束与已知限制](#设计约束与已知限制)
- [许可](#许可)

---

## 事件

| type | trigger | 触发时机 | 正文内容 |
| --- | --- | --- | --- |
| `download.completed` | `flush` | 文件稳定 2 秒；或临时文件消失且正式文件出现 | 文件名、完整路径、大小、耗时、所在目录 |
| `download.stalled` | `flush` | 临时文件 5 分钟无变化 | 文件名、路径、已下载大小、停滞时长 |
| `process.exited` | `flush` | 已登记的进程退出 | 进程名、PID、退出码、从登记到退出的时长 |

同一个扫描周期（约 2 秒）内完成多个文件时，会合并成一条事件；单条正文上限 2000 字符，超出时只列出前 20 个并注明「等 N 个」。

运行期文件保存在 `<dataDir>/completion-watch/` 下：

| 文件 | 用途 |
| --- | --- |
| `settings.json` | 已持久化的参数与监视目录 |
| `delivered.json` | 去重记录（`路径|大小|mtime`） |
| `endpoint.json` | 本机 HTTP 上报接口的 `{ url, token }`，`stop()` 时删除 |

---

## 安装

### 从扩展市场安装（推荐）

在 Coopanion 的扩展页安装：

```text
cortico-world-completion-watch
```

或在数据目录的 `extensions` 下用 pnpm 安装：

```powershell
pnpm add cortico-world-completion-watch@0.2.0
```

### 手动登记

如果扩展页没有自动登记世界归属，需要确认两处配置：

1. `extensions/world-owners.json` 中增加：

   ```json
   "completion-watch": "cortico-world-completion-watch"
   ```

2. `home/companion/config.json` 的 `worlds` 中增加：

   ```json
   "completion-watch": {
     "enabled": true
   }
   ```

3. 重启 Coopanion（Core）后生效。

### 卸载

三处需一并清理，缺任何一处都会留下残余：扩展依赖、`world-owners.json` 中的 `completion-watch` 条目、`config.json` 中的 `worlds.completion-watch`。清理后重启。

---

## 快速开始

安装并启用后，可以直接用自然语言驱动：

```text
列出当前的监视目录
```

```text
用 watch_process 登记 PID 12345，标签「build」
```

监视目录的增删立即生效，无需重启。

---

## 配置项

配置键位于 `worlds.completion-watch` 下。旧配置缺少这些键时按默认值运行，可在 World 页的设置面板中修改并热更新。

| 键 | 默认值 | 单位 | 说明 |
| --- | --- | --- | --- |
| `stableMs` | `2000` | 毫秒 | 文件大小与 mtime 保持不变的时长，达到后判定为完成 |
| `scanIntervalMs` | `2000` | 毫秒 | 全量扫描周期 |
| `batchWindowMs` | `300` | 毫秒 | 同批完成事件的合并窗口 |
| `stalledAfterMs` | `300000` | 毫秒 | 临时文件多久无变化后报告停滞 |
| `maxTrackedFiles` | `500` | 条 | `delivered.json` 去重表上限，超出时淘汰最旧记录 |

---

## WebUI 设置面板

World 页的「完成提醒」提供设置面板（`webUi()` 声明，产物为 `dist/webui.js` 与 `dist/webui.css`）：

- **守望状态**：监视目录数、正在跟踪的文件数、最近一次事件时间、监视中的进程数。
- **判定参数**：上表 5 个参数的编辑与保存；保存走框架配置面（校验、热更新、持久化），下一拍生效，无需重启。
- **监视目录**：列表展示、二次确认删除、「添加目录」调用本机目录选择器。新增目录先建立基线，不会把已有文件误报为新下载。
- **最近事件**：最近 50 条完成 / 停滞 / 进程退出记录，每 5 秒自动刷新，面板卸载后自动停止。

---

## 工具

### `download_watch_dirs`

列出、添加或移除监视目录。

```json
{"action": "list"}
{"action": "add", "path": "D:\\Downloads"}
{"action": "remove", "path": "D:\\Downloads"}
```

- 修改立即生效，无需重启，并写入 `settings.json`。
- 默认目录：当前用户的 `Downloads` 与 `Desktop`（不存在的目录自动跳过）。
- 每个目录最多扫描 3 层；跳过隐藏目录、`.git` 与 `node_modules`。

### `download_watch_status`

列出当前正在下载、或刚写入但尚未判定完成的文件，包含路径、大小与已持续时长。无参数。

### `watch_process`

登记一个进程，退出时接收 `process.exited` 事件。

```json
{"pid": 12345, "label": "pnpm install"}
{"pid": 12345, "label": "build", "matchName": "node.exe"}
```

- 每 2 秒轮询一次，进程退出后立即推送事件。
- 若进程在登记前已退出，会立即推送一条事件，并标记 `meta.alreadyExited = true`（退出码通常未知）。
- `matchName`：当 `pid` 是 `cmd.exe`、`powershell.exe` 一类的包装进程时，按名称在其后代中查找实际工作进程并改为监视它，支持 `*` 通配。
- 进程监视状态保存在内存中，Core 重启后清空。

### `watch_process_status`

列出当前正在监视的进程：PID、标签、已等待时长，以及是否正在按名称查找子进程。

---

## HTTP 上报接口

World 启动时会在 `127.0.0.1` 上监听一个由系统分配端口的服务，并将 `{ url, token }` 写入 `<dataDir>/completion-watch/endpoint.json`。
调用方完成下载后可直接上报，比依赖目录扫描更及时、更准确。

```powershell
$ep = Get-Content '<dataDir>\completion-watch\endpoint.json' -Raw | ConvertFrom-Json
$file = 'C:\Users\me\Downloads\model.gguf'
$body = @{
  path      = $file
  size      = (Get-Item $file).Length
  startedAt = (Get-Date).AddMinutes(-3).ToString('o')
  source    = 'curl'
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri $ep.url -Headers @{ Authorization = "Bearer $($ep.token)" } `
  -ContentType 'application/json' -Body $body
```

- 仅监听 `127.0.0.1`；端口由系统分配。
- 鉴权使用 `Authorization: Bearer <token>`；token 为 32 字节随机值，采用常量时间比较。
- 请求体上限 64 KB；`path` 必须是存在的绝对路径。
- `startedAt` 可省略；省略时耗时以上报时刻为起点。
- 同一 `路径|大小|mtime` 不重复上报；同一路径 30 秒内最多一条。
- `stop()` 会关闭监听并删除 `endpoint.json`。

---

## 判定与去重

- **稳定判定**：`size` 与 `mtime` 连续 `stableMs` 不变，且同目录不存在伴生临时文件。
- **改名判定**：出现过的临时文件消失，且同名正式文件出现或刚刚发生变化，立即判定为完成。
- **临时文件后缀**：`.crdownload`、`.part`、`.partial`、`.download`、`.opdownload`、`.tmp`、`.!qb`、`.aria2`。
- **伴生临时文件**：同目录下以正式文件名开头、或去掉临时后缀后同名的文件。例如存在 `movie.zip.crdownload` 时，`movie.zip` 不会被提前判定为完成。
- **扫描方式**：`fs.watch(dir, { recursive: true })` 触发加每 2 秒的全量扫描兜底；扫描只读取 `size` 与 `mtime`，不读取文件内容。
- **去重**：已上报的完成项按 `路径|大小|mtime` 写入 `delivered.json`，重启后不重报；最多保留 500 条，超出时淘汰最旧记录；同一路径 30 秒内最多一条。扫描与 HTTP 上报并发时通过同步占位保证只推送一次。
- **重试**：`download.stalled` 与 `process.exited` 推送失败时不会丢失，下一拍重试；`delivered.json` 仅在推送成功后写入记录。
- **启动基线**：启动时已存在于监视目录中的文件只建立基线、不补报，避免刷屏；启动之后新出现或发生变化的文件才会触发事件。

---

## 排错

### 没有收到 `download.completed`

1. 用 `download_watch_dirs` 的 `list` 确认目录在列表中。
2. 确认文件不在隐藏目录、`.git`、`node_modules` 中，且不超过 3 层深度。
3. 确认文件没有在 5 分钟内一直带有临时后缀，可查看 `download_watch_status`。
4. 查看 Core 日志中是否有目录扫描相关的 warning。
5. 确认 World 已启用（`enabled: true`），且 `world-owners.json` 与依赖均已配置。
6. 若 `delivered.json` 中已有相同 `路径|大小|mtime` 的记录，不会重复上报。

### 事件到达但没有唤醒模型

确认事件为 `trigger: 'flush'`（本扩展全部如此）。如果模型当时正在执行不可打断的工具，`flush` 会等该工具返回后再处理，这是 Core 的调度规则。

### `process.exited` 的退出码为「未知」

以下情况无法获取退出码：

- 进程在登记前已退出（参见 `meta.alreadyExited`）。
- 当前用户没有该进程句柄的读取权限（例如目标进程以管理员身份运行）。
- 非 Windows 平台没有退出码助手，只能报告进程已消失。

建议在 `Start-Process` 之后立即登记，并让 Coopanion 与子进程以同一用户运行。

### HTTP 401

`endpoint.json` 中的 token 与请求头不一致，或 Core 重启后 endpoint 已更换。请重新读取 `endpoint.json`。

### HTTP 413

请求体超过 64 KB。仅传递 `path`、`size`、`startedAt`、`source` 四个字段。

### 资源泄漏

`stop()` 会清理扫描定时器、进程轮询、`fs.watch`、PowerShell 助手、HTTP 服务与 `endpoint.json`。自测中包含专门的用例验证 `stop()` 后写文件不再产生事件。

---

## 开发与测试

```powershell
npm install
npm run build:webui   # 构建 WebUI 产物 dist/webui.js / dist/webui.css
node selftest.ts      # 运行自测，或使用 npm test
```

自测覆盖：稳定判定与改名判定、去重与淘汰、停滞上报与重试、目录增删持久化、HTTP 鉴权与并发去重、进程退出与 `matchName`、`stop()` 资源清理，以及 WebUI 的声明与调用形状。

> 若在受限沙箱中运行测试，`node --test` 可能因测试运行器通过管道启动子进程而失败，此时直接运行 `node selftest.ts`。普通终端环境下两种方式均可。

---

## 设计约束与已知限制

- 本扩展不是下载器，也不接管 curl、浏览器或 Ghost Downloader 等下载工具。
- 不提供断点续传与哈希校验。
- `download.stalled` 仅识别「带临时后缀的文件长时间无变化」；在没有预期大小的前提下，无法判断直接写入正式文件的下载是否异常。
- 进程树跟踪基于「父 PID 查找后代 + 名称匹配」，不使用 Job Object；包装进程若在子进程出现前退出，可能来不及接管。
- `fs.watch` 的 `recursive` 选项在部分平台不受支持，只能依赖定时扫描；非 Windows 平台不提供退出码助手。
- 合并窗口为一个扫描周期加 300 毫秒；若两个文件恰好跨两个扫描周期完成，会形成两条事件。

---

## 许可

[MIT](./LICENSE)
