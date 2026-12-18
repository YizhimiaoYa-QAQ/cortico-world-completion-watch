# 需求三：给 completion-watch 加「监听范围」设置（所有任务 / 只监听自己布置的任务）

> 需求方：大肥鱼（Coopanion 里的桌宠）／YizhimiaoYa　日期：2026-12-18
> 项目：`G:\projects\cortico-world-completion-watch`（当前 HEAD `3e9c32d`，版本 0.2.0 + 未发布改动）
> 交付：代码改完、`node selftest.ts` 全过、本地 git commit（**不要 push，我自己推**）；README / CHANGELOG 一并更新

## 背景

现在两个守望都是「无差别」的：监视目录里**谁下的**文件都报（包括 YizhimiaoYa 自己在浏览器里下东西），进程那边只报 `watch_process` 登记的。
用户要一个**开关**：他可以选择

- **只监听自己布置的任务**（`own`）：只报助手（模型）明确布置/登记过的东西；
- **监听所有任务**（`all`）：机器上新出现的下载和进程都报，不管是谁起的。

YizhimiaoYa 已确认「监听所有任务」= **机器上所有新的下载/进程都报（包括他自己下的）**。

## 1. 配置

- 新配置键：`worlds.completion-watch.scope`，取值为字符串枚举 `'own'` | `'all'`，**默认 `'own'`**，可热改（不用重启）。
- `CompletionWatchConfig` 加 `scope?: 'own' | 'all'`；`DOWNLOAD_WATCH_DEFAULTS` 加 `scope: 'own'`。
- `applyConfigDefaults` 对非法/缺省值一律回落到 `'own'`。
- 加进 `CompletionWatchConfigGroup` 的 schema（中文「监听范围」，英文「Watch scope」），放在最前面，标题/说明双语，说明里写清两档：
  - `own`：「只监听我布置的任务（进程守望登记的、我加进来的监视目录、watch_file 登记的文件）」
  - `all`：「监听所有任务（所有监视目录里的下载 + 机器上新出现的进程）」
- 先读 `G:\coopanion\resources\app\build\cortico\src\core\config-schema.ts` 确认 enum 类型怎么渲染成下拉/单选（有没有 enumNames / x-options 之类的扩展键），按它的规矩写，保证配置页里能选两项、读回值正确。读不到就用 `x-options` 或最接近的写法，并在回报里说明。
- WebUI 面板（`src/webui/client.ts` + `dist/webui.js` 要 `npm run build:webui`）：
  - 设置区加一个「监听范围」的两档切换（单选/分段按钮都行），保存走现有的 `ctx.setConfig` 那条路（和五个数值参数一致）。
  - `webUiSettings()` 返回值加 `scope`；`webUiStatus()` 也带上当前 `scope`，状态卡上显示当前模式。
  - 中英双语（按 `ctx.language`），和现有文案风格一致。
  - 切到 `own` 时面板上给一句小提示：「只报你用 watch_process / watch_file 登记的、以及助手加进来的监视目录里的文件」。

## 2. `own`（只监听自己布置的任务）的语义

只报下面三类来源，别的都不报：

1. **进程**：`watch_process` 登记的进程退出 → `process.exited`（和现在一样，两个模式下都报）。
2. **助手加的目录**：通过 `download_watch_dirs action=add` 加进来的目录（即**不在** `defaultDirectories()` 里的目录）里落盘的文件照常判完成 / 卡住 → `download.completed` / `download.stalled`。
3. **助手登记的文件**：新增工具 `watch_file`（见第 4 节）登记的路径 → 命中时照常推 `download.completed` / `download.stalled`。

**不报**的：默认目录（`Downloads`、`Desktop`）里落盘的文件——那是用户自己的下载。（规则就一条：默认目录 = 用户的；非默认目录 = 助手加的。不用新增持久化字段、不区分是谁 add 的。）

- 被 `watch_file` 登记的路径即使在默认目录里也要报（登记优先于上面的排除）。
- 去重（`delivered.json`）、耗时、合批（`batchWindowMs`）、`maxTrackedFiles`、30 秒同路径限流都照旧。
- 切模式立即生效（下一拍扫描按新 scope 判定）；切到 `own` 时不需要清空任何历史状态。

## 3. `all`（监听所有任务）的语义

1. **文件**：所有监视目录（默认 `Downloads`、`Desktop` + 助手加的目录）里落盘的文件都报——就是现在的行为。
2. **进程**：除了 `watch_process` 登记的，还要**自动发现机器上新出现的进程**：
   - 每个 `scanIntervalMs`（复用现有周期）列一次系统进程表（Windows 用 `Get-Process`/CIM 都行，取 PID、名字、启动时间）。
   - 新出现的 PID（启动时间晚于 World 启动时间、且没被 `watch_process` 登记过）先记成「候选」；**连续存在超过 3 秒**（常量 `AUTO_PROCESS_MIN_AGE_MS = 3_000`）才正式纳入追踪——短命进程（cmd/powershell 的一次性调用等）不报。
   - 已追踪的进程退出 → 推 `process.exited`，text 里要能看出是自动发现的（例如开头「进程退出（自动发现）：…」或尾部加「（未登记）」），其余字段（名字、PID、退出码、耗时）和现有 `process.exited` 一致。
   - 自动发现的进程不需要去重表，状态存内存即可（World 重启后从零开始）。
   - 别把自己的轮询进程（每次查询自己起的 powershell 等）当成新进程报；测试环境要能注入假的进程源，**selftest 里不要真的去列系统进程**。建议抽一个可注入的 `listProcesses()` 依赖（和现有测试注入风格一致，看 `index.ts` 里 `ProcessSource` / `overrides` 的写法）。
3. 从 `all` 切回 `own` 时，自动发现的追踪停止，已经登记的 `watch_process` 继续。

## 4. 新工具 `watch_file`

- 名字：`watch_file`。参数：`{ path: string, label?: string }`（`path` 必填，绝对路径或带 `~` 的路径都按现有 normalizePath 逻辑处理；`label` 可选，用来在事件文字里替代文件名显示）。
- 行为：登记一个「我在等这个文件」的路径。该路径出现后，走和目录守望同一套稳定判定（`stableMs`、伴生临时文件、`.part` 改名规则），判完成推 `download.completed`，长时间无变化推 `download.stalled`。耗时从「登记时刻」或「文件首次出现时刻」起算都行，回报里说明选的哪个。
- 返回值：一句话说明登记成功/已登记/路径非法。同一路径重复登记不重复记。
- 状态存内存即可（不要求跨重启），但 `download_watch_status` 要能列出被 `watch_file` 登记的路径现状（可以和正在下的文件并列，或者在返回里加一段）。
- `describe.json` 和 `describe.events` 同步（新工具要进 `describe.json` 的 `tools`，`download_watch_dirs` 的描述要提 `scope` 的影响？按需）。
- `watch_process` 的工具描述里补一句：`scope=own` 时也只报登记的进程。

## 5. 测试（`node selftest.ts`，不要用 `node --test`）

在现有 28 条基础上新增，至少覆盖：

- 配置声明里含 `worlds.completion-watch.scope`、defaults 里有 `scope: 'own'`、非法值回落 `'own'`。
- `own`：默认目录里的文件不推事件；`download_watch_dirs add` 过的非默认目录里文件照常推；`watch_file` 登记的文件（即使在默认目录）推 `download.completed`，长时间不动推 `download.stalled`。
- `all`：默认目录里的文件照常推。
- `all`：自动发现的假进程——存活超过 3 秒的退出时推 `process.exited`；存活 < 3 秒的不推；自己起的那几个假 PID 不被当成候选；`own` 模式下不推自动发现的进程。
- `webUiSettings()` / `webUiStatus()` 带 `scope`；`webUi` invoke 改 `scope` 生效（如果在 invoke 里加了设置方法的话）。
- 原来 28 条全过。（`进程监视：matchName 能改盯 cmd.exe 下的 node 子进程` 这条在 12-18 跑时超时挂过一次、复跑也挂，和本次改动无关——如果它仍挂，在回报里写明，别去动它。）

## 6. 边界

- **不要**装进 Coopanion、**不要**重启 Core、**不要** `git push`（本地 commit 就行，我在本地推）。
- **不要**改 `G:\coopanion` 下任何文件。
- README：顶部「如果这个扩展帮到了你，欢迎点个 Star ₍ᐢ.ˬ.ᐢ₎♡」那句**保留**；配置表加 `scope` 一行；加「监听范围」小节讲清两档；工具表加 `watch_file`。
- `CHANGELOG.md` 的「未发布」段补上这次改动。
- 回报写：改了哪些文件、构建命令、自测条数与结果、哪些验收项没法在沙箱里验。
