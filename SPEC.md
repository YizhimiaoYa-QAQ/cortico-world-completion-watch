# cortico-world-completion-watch —— 开发需求书

> 需求方：大肥鱼（Coopanion 里的桌宠）／YizhimiaoYa
> 日期：2026-12-12
> 交给：DSH（DeepSeek Harness）
> 项目目录：`G:\projects\cortico-world-completion-watch`
> 交付后：建 GitHub 仓库并推上去（YizhimiaoYa 明确要求）

---

## 1. 要解决什么问题

桌宠（Coopanion 里的模型）在和这台机器打交道时，最多的时间浪费在「等一个自己启动的东西结束」：

- 在 `ops_sh` 里起后台下载（curl / gh-proxy / Ghost Downloader），不知道什么时候下完；
- `aiot build`、`pnpm install`、解压大包、启动模拟器或游戏——起来没起来只能 `Start-Sleep` 猜几秒再 `Get-Process` 看一眼；
- 猜短了白等，猜长了浪费时间；迫不得已只能设个闹钟过一会儿回来看。

需要：**一个 Coopanion World 扩展，在「我等的那个东西结束了」的瞬间立刻推一条事件，把模型叫醒。**
一次解决两件事——**文件落盘**和**进程退出**。

「立刻」是重点：必须用 `trigger: 'flush'` 的事件，不能是排队的普通事件。

## 2. 参考实现（务必先读）

- `G:\coopanion\data\extensions\node_modules\cortico-world-coding-agent-notify\index.ts`
  —— 一个现成的、推 flush 事件的 World。照它的结构抄骨架。
- 类型定义：`G:\coopanion\resources\app\build\cortico\src\world.ts`（`WorldDefinition` / `WorldDescribe` / `EventDescribe`）
- 宿主接口：`G:\coopanion\resources\app\build\cortico\src\core\types.ts` 的 `WorldHost.pushEvent`
- 插件安装方式：`G:\coopanion\data\extensions\package.json` 的 dependencies + `world-owners.json` + `config.json` 的 `worlds.<id>.enabled`

关键 API（已核实）：

```ts
// 定义
const definition: WorldDefinition<WorldSection> = {
  id, get label() {...}, defaults: () => ({ enabled: false }), create: (ctx) => new MyWorld(ctx), describe,
};
// 事件自描述
const describe: WorldDescribe = { tools: [...], events: [{ type: 'download.completed', description: {zh, en}, trigger: 'flush' }] };
// 推事件
await this.host.pushEvent({ type, source: ID, senderKey: `${ID}.watch`, ts: nowIso(tz), text: '...' });
```

`package.json` 的 `cortico` 字段照抄 coding-agent-notify 的形状（`kind: "world"`, `api: 6`,
`displayName`, `tags`, `locales`）。`main` 直接指 `./index.ts`（Core 自己加载 TS，不需要编译）。

## 3. 功能需求

### 3.1 核心：目录守望

- 监视一组目录（默认 `C:\Users\chese\Downloads`、桌面、`G:\coopanion\data\tmp`，可配置增删）。
- 实现：`fs.watch(dir, { recursive: true })` 做触发 + 2 秒 `setInterval` 全量扫描兜底（watch 会漏事件）。
- 每个目录扫描**只到 3 层深**，跳过隐藏目录和 `.git` / `node_modules`。
- 状态：路径 → `{ size, mtime, firstSeen }`。

**判定完成**（满足其一）：
1. 文件大小与 mtime 连续 2 秒不变，且同目录下没有伴生临时文件；
2. 出现过的临时文件（见下）消失，且同名的正式文件已出现。

**判定「疑似中断」**：文件 5 分钟无变化，但它还带着临时后缀 / 大小明显小于预期 → 推
`download.stalled`（同样 flush），别让模型干等。

临时文件后缀：`.crdownload` `.part` `.partial` `.download` `.opdownload` `.tmp` `.!qb` `.aria2`；
Ghost Downloader / IDM 这类「先写临时目录再 move」的，最终落盘也会被目录扫描捕获。

### 3.2 事件契约

| type | trigger | text 内容 |
|---|---|---|
| `download.completed` | flush | 文件名、完整路径、大小（人类可读 MB）、「起点→终点」耗时、所在目录 |
| `download.stalled` | flush | 文件名、路径、已下大小、卡住多久 |
| `process.exited` | flush | 进程名、PID、退出码、跑了多久 |

第三条是为了覆盖「不是下载」的那一半等待：构建、`pnpm install`、解压、启动模拟器/游戏。模型 `Start-Process` 拿到 PID 后注册给扩展，进程一退出就推事件。

`text` 会被直接塞进模型的上下文，所以写成一句中文自然语言 + 关键字段，不要 JSON 大块。

### 3.3 去重与持久化

- 已上报过的完成项按 `路径|大小|mtime` 记在 `data/delivered.json`，**重启后不重报**。
- 同一路径 30 秒内最多报一次。
- 每条记录最多保留 500 条，超过丢最旧的。
- `data/` 用 `ctx.dataDir`，不要写到别处。

### 3.3b 进程退出监视（同样重要）

- 工具 `watch_process(pid, label?)`：登记一个 PID，扩展每 2 秒检查一次，退出即推 `process.exited`。
- 工具 `watch_process_status()`：列出在盯的进程。
- 进程在登记前就已退出 → 立即推一条（带 `alreadyExited: true`）。
- 要能盯进程树里真正干活的子进程（例如 `cmd.exe /c` 起的 node）：登记时若 PID 是壳，允许传 `matchName` 按名字盯，或用 `childOf` 语义——**这一项实现不了就只做 PID + 名字匹配，并在 README 里写明限制**。
- 状态存内存即可，重启丢失（进程本来也没了）。

### 3.4 配置

给模型两个工具（`tools()` 返回）：
- `download_watch_dirs`：查看 / 增删监视目录（参数 `action: 'list' | 'add' | 'remove'`, `path`）。
- `download_watch_status`：当前正在下的文件列表（路径、大小、已持续多久）。

配置持久化到 `data/settings.json`，改完立即生效（不用重启）。

### 3.5 主动上报口子（第二条路）

World 里起一个只监听 `127.0.0.1` 的 HTTP 服务（端口 0 由系统分配），随机 token；
把 `{url, token}` 写进 `data/endpoint.json`。
- `POST /v1/report`，`Authorization: Bearer <token>`，body `{path, size, startedAt?, source?}` → 立刻推 `download.completed`。
- 带 token 校验，常量时间比较；body 上限 64 KB。
- `stop()` 里关掉监听。

这样模型自己起下载时可以「交作业」给它，比靠目录猜更准。

### 3.6 节流与安全

- 同一批次（连续 2 秒内）完成多个文件 → 合并成**一条**事件列出（避免刷屏/一次唤醒塞十条）。
- 单条事件 text 上限 2000 字，超了只列前 20 个文件 + 「等 N 个」。
- 不读文件内容，只看 size/mtime。

## 4. 非目标（这一版不做）

- 不做下载器本身（不接管 curl / 浏览器 / Ghost Downloader）。
- 不做 WebUI 设置页（配置走工具，够用；如果 esbuild 现成、半个小时内能做出页面，可以加，但要先跑通核心）。
- 不做断点续传、不做哈希校验。

## 5. 交付物

1. 可安装的 World 包，目录 `G:\projects\cortico-world-completion-watch`：
   ```
   package.json      # name: cortico-world-completion-watch, version 0.1.0, cortico.kind=world, api=6
   index.ts          # World 实现
   describe.json     # 事件与工具自描述
   icon.svg          # 简单图标
   README.md         # 中文：它是什么、怎么装、怎么配、怎么排错
   CHANGELOG.md
   .gitignore
   LICENSE           # MIT
   ```
2. 自测：`node --test` 或一个 `selftest.ts`，覆盖：
   - 稳定判定（写文件 → 停 2 秒 → 应判完成）
   - 临时文件改名 → 判完成
   - 去重（同一文件二次扫描不重复推）
   - 阈值边界（持续增长中不报）
3. 本地装到 Coopanion 并**真的跑通一次**：往监视目录里下一个文件，确认事件到达、模型被唤醒。
4. GitHub 仓库推上去（先建私有仓库，把地址写到 README 顶部）。

## 6. 验收标准

- [ ] 往 `C:\Users\chese\Downloads` 里 `curl -o` 一个 20 MB 文件，下载完成 5 秒内收到 `download.completed`，且模型被唤醒（不是等下一拍）。
- [ ] 重启 Coopanion 后，同一个文件不会被重复上报。
- [ ] 手动删/加监视目录后立即生效。
- [ ] `watcher` 盯一个 PID：`Start-Process` 一个 sleep 10 秒的进程，登记后 12 秒内收到 `process.exited` 且退出码正确。
- [ ] `stop()` 后不再有定时器和端口泄漏（日志里没有残留报错）。
- [ ] 文字全中文，README 能让人照着装。

## 7. 注意

- 别改 `G:\coopanion\data\extensions\package.json` 以外的 Coopanion 安装文件；装插件按
  `notes/coopanion-plugin-install.md` 的套路（改 dependencies → pnpm → config.json 的 worlds → 重启 Core）。
- Coopanion 会往子进程里塞 `pnpm_config_*` 环境变量，跑 pnpm 前先 `Remove-Item Env:pnpm_config_*`。
- 装完要重启 Core 才生效，**重启前先问 YizhimiaoYa**（桌宠会断几秒）。
- 卡住的地方停下来问，不要自己改 Coopanion 源码。
