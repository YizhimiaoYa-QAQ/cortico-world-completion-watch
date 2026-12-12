# 需求二：给 completion-watch 加一个设置面板（World 页 WebUI）

> 需求方：大肥鱼（YizhimiaoYa 桌面上的桌宠） 日期：2026-12-12
> 项目：`G:\projects\cortico-world-completion-watch`（现有代码已通过自测 23/23、已装进 Coopanion 并真机验收过）

## 为什么

现在这些参数（稳定判定时间、扫描间隔……）只能由模型调工具改，普通用户看不懂也不会改。
要做成「设置 → World → 完成提醒」页里能自己看的**面板**：能看状态、能改参数、能加删监视目录。

## 关键 API（已核对，按这些坐标去读源码）

- World 实例声明 WebUI：`G:\coopanion\resources\app\build\cortico\src\core\types.ts`
  - `WorldWebUiDecl`（约 874–905 行）：`label? lamps? badges? panels? invoke?(panel, method, args) stream? promptDocs? storage? links? config?: ConfigGroup[]`
  - World 接口（约 959 行）：`webUi?(language?: Language): WorldWebUiDecl`
  - `WorldPanelDecl`（约 807 行）：`{ id, title, description?, getMethods? }`，id 只允许 `[a-z0-9-]`
- 配置表单由声明生成：`src\core\config-schema.ts`（16–81 行）
  - `ConfigProperty`：`type` 支持 integer/number/boolean/string/array；`title` `description` `minimum` `maximum` `enum`；扩展键 `x-suffix`（单位）、`x-scale`（显示值 = 存储值 / scale）、`x-hot`（改完要重启）、`x-path`（本机路径选择器）、`x-options`（动态下拉）
  - `ConfigGroup`：`{ id, owner, schema: { type:'object', title, description?, properties: { '点分路径': ConfigProperty } } }`
- 客户端契约：`src\web\shared\client-panel.ts`
  - 客户端 bundle 默认导出 `{ panels: Record<panelId, { mount(ctx) }> }`（约 593–602 行）
  - `WebUiPanelContext` 提供：`invoke(type,args)`、`invokeBinary`、`notifyOnUnmount`、`pickPath`、`setConfig(groupId, values)`、`stream`、`interval`、`timeout`、`frame`、`own`、`memo`、`ui`、`language`、`root`、`pageId`、`panelId`、`scope`、`guardLeave`
- 产物登记：package.json 的 `cortico.webUiClient` / `cortico.webUiStyle`
- **现成参考**（源码齐全，最值得照）：`G:\coopanion\data\extensions\node_modules\cortico-world-context-meter\`
  - `src\definition.ts`、`src\config.ts`、`src\world.ts`、`src\webui\client.ts`、`package.json`（看 `scripts.build:webui` 与 `cortico.webUiClient`）
  - 另有 `cortico-world-auto-interact\src\`（config/definition/world）、`coopanion-world-thoughts\webui\client.js`

## 交付物

### 1. 参数从 cfg 现读（热更新）

把现在的常量改成 `this.cfg` 现读，默认值写在 `defaults()` 里并保持现有取值：

| 键 | 含义 | 默认 |
|---|---|---|
| `stableMs` | 文件大小/时间连续不变多久算完成 | 2000 |
| `scanIntervalMs` | 扫描周期 | 2000 |
| `batchWindowMs` | 同批事件合并窗口 | 300 |
| `stalledAfterMs` | 临时文件多久没变化报 `download.stalled` | 现有实现里的值 |
| `maxTrackedFiles` | 去重表上限 | 500 |

新增字段一律给默认值，保证老配置段（没有这些键）行为不变。

### 2. 服务端 `webUi(language)`

返回：

- `label`：按语言给（中文「完成提醒」）
- `panels: [{ id: 'settings', title, description }]`
- `config: [ConfigGroup]`：组 id `completion-watch`，schema.properties 覆盖上表五个键，带 title/description/minimum/maximum，毫秒项给 `x-suffix: 'ms'`
- `invoke('settings', method, args)` 至少支持：
  - `status` → `{ dirs: string[], trackedFiles: number, recentEvents: [...], watching: [{pid,label,since}] }`
  - `addDir(path)` / `removeDir(path)`（路径校验：必须存在且是目录）
  - `recentEvents(limit?)`
  - `testPing()` 可选：往面板推一条样例，用于确认链路
- 面板中目录的增删**不走 config**（数组型配置编辑体验差），走 invoke；参数走 config，这样框架的校验/热更新/持久化都能白拿。

### 3. 客户端面板 `src/webui/client.ts` + `src/webui/style.css`

- 状态卡：监视目录数、跟踪文件数、最近一次事件时间
- 参数表单：数字输入 + 单位后缀，保存时 `ctx.setConfig('completion-watch', {...})`；保存成功给一句提示，失败显示框架返回的错误
- 目录列表：每行路径 + 删除按钮（二次确认）；底部「添加目录」用 `ctx.pickPath({ kind:'directory' })`
- 最近事件表：时间、类型（完成/卡住/进程退出）、文件名或进程名、大小
- 自动刷新：`ctx.interval(..., 5000)`；卸载自动清理
- 中英文按 `ctx.language` 选文案

### 4. 构建与登记

- `package.json` 加：`"webUiClient": "dist/webui.js"`, `"webUiStyle": "dist/webui.css"`，`files` 加 `src`、`dist`
- 构建脚本：`esbuild src/webui/client.ts --bundle --format=esm --platform=browser --outdir=dist --entry-names=webui --minify`，CSS 单独产出 `dist/webui.css`
- 产物必须能在面板里真的挂上（`{panels:{settings:{mount}}}`）

### 5. 自测

- 保留原有 23 条全过
- 新增：`webUi()` 声明的形状（panels/config 合法）、`invoke` 的 status/addDir/removeDir、cfg 改了 `stableMs` 之后判定时间真的变了、config 声明与 defaults 键一致
- 用 `node selftest.ts` 跑（DSH 沙箱里 `node --test` 会 EPERM）

## 边界

- **不要**装进 Coopanion、不要重启 Core（重启由我来）。
- **不要**改 `G:\coopanion` 安装目录里的任何源码。
- 做完在本地 git 提交（不要 push，我自己推）。
- 回报里写：改了哪些文件、构建命令、自测结果、哪些验收项没法在沙箱里验。
