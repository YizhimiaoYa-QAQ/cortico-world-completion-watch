/**
 * 完成提醒 World。
 *
 * 两件事：
 * 1. 盯住几个目录，文件落盘稳定（或临时文件改名）后，立刻 flush 一条 download.completed；
 *    临时文件卡住 5 分钟则推 download.stalled。
 * 2. 登记一个 PID，进程退出后立刻 flush 一条 process.exited。
 *
 * 只读 size/mtime，不读文件内容。所有事件都用 trigger: 'flush'，直接把模型叫醒。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { statSync, watch, type FSWatcher } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { ConfigGroup, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import type { WorldDefinition, WorldDescribe } from 'cortico/world.ts';

const ID = 'completion-watch';
const EVENT_SOURCE = ID;

/** 临时文件后缀；带这些后缀的文件不判完成。 */
const TEMP_SUFFIXES = [
  '.crdownload', '.part', '.partial', '.download', '.opdownload', '.tmp', '.!qb', '.aria2',
] as const;

/** 除了 . 开头的目录，再跳过 Windows 常见的隐藏/系统目录。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '$recycle.bin', 'system volume information']);

const DEFAULT_STABLE_MS = 2_000;
const DEFAULT_SCAN_INTERVAL_MS = 2_000;
const DEFAULT_STALL_MS = 5 * 60_000;
const DEFAULT_DEPTH = 3;
const DEFAULT_MAX_DELIVERED = 500;
const DEFAULT_PATH_RATE_LIMIT_MS = 30_000;
const DEFAULT_MAX_TEXT_CHARS = 2_000;
const DEFAULT_BATCH_WINDOW_MS = 300;
const DEFAULT_PROCESS_POLL_MS = 2_000;
const HTTP_BODY_LIMIT = 64 * 1024;
/** WebUI 最近事件表保留多少条。 */
const RECENT_EVENT_LIMIT = 50;
/** all 模式下自动发现的进程至少要连续存在这么久才正式纳入追踪（过滤短命进程）。 */
const AUTO_PROCESS_MIN_AGE_MS = 3_000;

/** 系统进程表里的一行，供 all 模式自动发现新进程。 */
export interface SystemProcess {
  pid: number;
  name?: string;
  /** 进程启动时间（Unix 毫秒）；早于 World 启动时间或缺失的进程不算新进程。 */
  startedAt?: number;
}

/** 可注入的进程表来源；默认实现 Windows 上用 Get-Process。 */
export type ProcessLister = () => Promise<SystemProcess[]>;

export interface CompletionWatchOptions {
  /** 完成判定的稳定时长，默认 2000ms。 */
  stableMs?: number;
  /** 全量扫描间隔，默认 2000ms。 */
  scanIntervalMs?: number;
  /** 疑似卡住的时长，默认 5 分钟。 */
  stallMs?: number;
  /** 扫描深度，默认 3。0 表示只看目录本身。 */
  depth?: number;
  /** delivered.json 最多保留多少条，默认 500。 */
  maxDelivered?: number;
  /** 同一路径最短上报间隔，默认 30 秒。 */
  pathRateLimitMs?: number;
  /** 单条事件正文上限，默认 2000 字。 */
  maxTextChars?: number;
  /** 同批完成事件的合并窗口，默认 300ms；扫描本身每 2 秒一次。 */
  batchWindowMs?: number;
  /** 进程轮询间隔，默认 2000ms。 */
  processPollMs?: number;
  /** 测试用：活配置段；正式装配由 WorldContext 注入，热改立即生效。 */
  cfg?: CompletionWatchConfig;
  /** 测试用：初始监视目录。 */
  defaultDirs?: string[];
  /** 测试用：是否启动 HTTP 上报口，默认 true。 */
  http?: boolean;
  /** 测试用：是否创建 fs.watch，默认 true。 */
  fsWatch?: boolean;
  /** 测试用：系统进程表来源；不注入时 Windows 上用 Get-Process，其他平台为空。 */
  listProcesses?: ProcessLister;
  /** 测试用：日志。 */
  log?: (level: 'warn' | 'info', message: string, error?: unknown) => void;
}

/** `worlds.completion-watch` 配置段；所有键都可热改。 */
export interface CompletionWatchConfig {
  enabled: boolean;
  /** 监听范围：own = 只监听自己布置的任务，all = 监听所有任务。默认 own。 */
  scope?: 'own' | 'all';
  /** 完成判定的稳定时长，默认 2000ms。 */
  stableMs?: number;
  /** 全量扫描间隔，默认 2000ms。 */
  scanIntervalMs?: number;
  /** 同批完成事件的合并窗口，默认 300ms。 */
  batchWindowMs?: number;
  /** 临时文件多久没变化报 download.stalled，默认 5 分钟。 */
  stalledAfterMs?: number;
  /** 完成去重表（delivered.json）最多保留多少条，默认 500。 */
  maxTrackedFiles?: number;
}

/** 老配置段没有这些键时也保持原来的取值。 */
export const DOWNLOAD_WATCH_DEFAULTS = {
  enabled: false,
  scope: 'own',
  stableMs: 2_000,
  scanIntervalMs: 2_000,
  batchWindowMs: 300,
  stalledAfterMs: 5 * 60_000,
  maxTrackedFiles: 500,
} as const;

function normalizeScope(value: unknown): 'own' | 'all' {
  return value === 'all' ? 'all' : 'own';
}

/** 数值配置的合法区间，和 WebUI schema 一致；手改的 config.json 也夹回范围。 */
const DOWNLOAD_WATCH_LIMITS: Readonly<Record<string, readonly [number, number]>> = {
  stableMs: [100, 600_000],
  scanIntervalMs: [200, 600_000],
  batchWindowMs: [50, 60_000],
  stalledAfterMs: [1_000, 86_400_000],
  maxTrackedFiles: [10, 100_000],
};

/**
 * 老配置段（只有 enabled）补上默认值，并把手改坏的数值夹回 schema 范围。
 * 补在活对象上，框架配置页读到的才是默认值而不是 0；下一次保存会顺带落盘。
 */
function applyConfigDefaults(cfg: CompletionWatchConfig): void {
  const target = cfg as unknown as Record<string, unknown>;
  for (const [key, fallback] of Object.entries(DOWNLOAD_WATCH_DEFAULTS)) {
    if (key === 'enabled') continue;
    const value = target[key];
    if (key === 'scope') {
      target[key] = normalizeScope(value);
      continue;
    }
    const range = DOWNLOAD_WATCH_LIMITS[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      target[key] = fallback;
      continue;
    }
    const [min, max] = range;
    target[key] = Math.min(max, Math.max(min, Math.round(value)));
  }
}

/** 配置声明与 defaults() 的键一一对应；标题和说明按请求语言给。 */
export function CompletionWatchConfigGroup(language: Language = 'zh'): ConfigGroup {
  const zh = language === 'zh' || language === 'zh-Hant';
  return {
    id: ID,
    owner: `world:${ID}`,
    schema: {
      type: 'object',
      title: zh ? '完成提醒' : 'Completion Watch',
      description: zh
        ? '监听范围与判定完成/卡住的时间参数。保存后立即生效，不需要重启。'
        : 'Watch scope and timing for completion and stall detection. Changes apply immediately.',
      properties: {
        [`worlds.${ID}.scope`]: {
          type: 'string',
          enum: ['own', 'all'],
          title: zh ? '监听范围' : 'Watch scope',
          'x-hot': true,
          description: zh
            ? 'own：只监听我布置的任务（进程守望登记的、我加进来的监视目录、watch_file 登记的文件）。all：监听所有任务（所有监视目录里的下载 + 机器上新出现的进程）。'
            : 'own: only tasks I set up (processes registered with watch_process, folders added to the watch list, files registered with watch_file). all: all tasks on this machine (downloads in every watched folder + newly appeared processes).',
        },
        [`worlds.${ID}.stableMs`]: {
          type: 'integer',
          title: zh ? '稳定判定时长' : 'Stable for',
          minimum: 100,
          maximum: 600_000,
          'x-hot': true,
          'x-suffix': 'ms',
          description: zh
            ? '文件大小和修改时间连续这么久不变才算下载完成。默认 2000ms。'
            : 'A file counts as complete after its size and mtime stay unchanged this long. Default 2000ms.',
        },
        [`worlds.${ID}.scanIntervalMs`]: {
          type: 'integer',
          title: zh ? '扫描间隔' : 'Scan interval',
          minimum: 200,
          maximum: 600_000,
          'x-hot': true,
          'x-suffix': 'ms',
          description: zh
            ? '多长时间全量扫描一次监视目录。默认 2000ms；fs.watch 事件会另外触发即时扫描。'
            : 'How often to rescan watched folders. Default 2000ms; fs.watch events trigger extra scans.',
        },
        [`worlds.${ID}.batchWindowMs`]: {
          type: 'integer',
          title: zh ? '合批窗口' : 'Batch window',
          minimum: 50,
          maximum: 60_000,
          'x-hot': true,
          'x-suffix': 'ms',
          description: zh
            ? '同一批完成的文件合并成一条事件，最多等这么久。默认 300ms。'
            : 'Completions found together are merged into one event within this window. Default 300ms.',
        },
        [`worlds.${ID}.stalledAfterMs`]: {
          type: 'integer',
          title: zh ? '卡住判定时长' : 'Stalled after',
          minimum: 1_000,
          maximum: 86_400_000,
          'x-hot': true,
          'x-suffix': 'ms',
          description: zh
            ? '临时下载文件多久没有变化就推 download.stalled。默认 300000ms（5 分钟）。'
            : 'A temporary download file with no change for this long raises download.stalled. Default 300000ms (5 minutes).',
        },
        [`worlds.${ID}.maxTrackedFiles`]: {
          type: 'integer',
          title: zh ? '去重表上限' : 'Delivery log size',
          minimum: 10,
          maximum: 100_000,
          'x-hot': true,
          description: zh
            ? 'delivered.json 最多保留多少条完成记录，超出丢最旧。默认 500。'
            : 'How many delivered records to keep in delivered.json; the oldest are dropped. Default 500.',
        },
      },
    },
  };
}

interface FileInfo {
  path: string;
  size: number;
  mtimeMs: number;
}

interface TrackedFile extends FileInfo {
  firstSeen: number;
  stableSince: number;
  lastChange: number;
  temp: boolean;
  baseline: boolean;
  reported: boolean;
}

interface Completion {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  startedAt: number;
  finishedAt: number;
  source?: string;
}

interface DeliveredRecord {
  key: string;
  path: string;
  size: number;
  mtime: number;
  reportedAt: number;
}

interface StalledFile {
  key: string;
  path: string;
  name: string;
  size: number;
  stuckMs: number;
}

interface ProcessResult {
  exitCode: number | null;
  alreadyExited: boolean;
  /** false = 助手本身失败（权限/取不到句柄），不能据此断定进程已退出。 */
  usable: boolean;
  detail?: string;
}

interface ProcessPayload {
  text: string;
  meta: Record<string, unknown>;
  alreadyExited: boolean;
}

/** 最近事件表的一行；给 WebUI 的 status/recentEvents 用。 */
export interface CompletionWatchRecentEvent {
  /** 带时区偏移的 ISO 时间。 */
  at: string;
  kind: 'completed' | 'stalled' | 'process';
  name: string;
  path?: string;
  size?: number;
  pid?: number;
  exitCode?: number | null;
}

export interface CompletionWatchWatching {
  pid: number;
  label: string;
  since: string;
}

export interface CompletionWatchStatus {
  dirs: string[];
  scope: 'own' | 'all';
  trackedFiles: number;
  recentEvents: CompletionWatchRecentEvent[];
  watching: CompletionWatchWatching[];
  lastEventAt: string | null;
  started: boolean;
}

export interface CompletionWatchSettings {
  scope: 'own' | 'all';
  stableMs: number;
  scanIntervalMs: number;
  batchWindowMs: number;
  stalledAfterMs: number;
  maxTrackedFiles: number;
}

interface RecentEvent {
  at: number;
  kind: CompletionWatchRecentEvent['kind'];
  name: string;
  path?: string;
  size?: number;
  pid?: number;
  exitCode?: number | null;
}

type DirectoryCheck =
  | { ok: true; full: string }
  | { ok: false; reason: 'required' | 'missing' | 'not-directory'; full: string };

interface WatchedFile {
  path: string;
  label?: string;
  registeredAt: number;
}

interface AutoProcessRecord {
  pid: number;
  name?: string;
  processStartedAt?: number;
  firstSeenAt: number;
  lastSeenAt: number;
  tracked: boolean;
  done: boolean;
  sending: boolean;
  pending?: ProcessPayload;
  nextRetryAt: number;
}

interface TrackedProcess {
  pid: number;
  targetPid: number;
  label: string;
  matchName?: string;
  startedAt: number;
  targetName?: string;
  helper: ChildProcess | null;
  helperPath?: string;
  helperDetail?: string;
  result: ProcessResult | null;
  /** 推送失败后保留的事件内容，下一拍重试。 */
  pending?: ProcessPayload;
  nextRetryAt: number;
  sending: boolean;
  missingAt: number | null;
  done: boolean;
  resolving: boolean;
  resolved: boolean;
  nextResolveAt: number;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const WIN = process.platform === 'win32';

function isTempName(name: string): boolean {
  const lower = name.toLowerCase();
  return TEMP_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/** 去掉临时后缀；不是临时文件时返回 null。 */
function stripTempSuffix(name: string): string | null {
  const lower = name.toLowerCase();
  for (const suffix of TEMP_SUFFIXES) {
    if (lower.endsWith(suffix)) return name.slice(0, name.length - suffix.length);
  }
  return null;
}

/** 正式文件名与同目录临时文件是否“伴生”。 */
function isCompanionTemp(finalName: string, tempName: string): boolean {
  const base = stripTempSuffix(tempName);
  if (base === null) return false;
  const a = finalName.toLowerCase();
  const b = base.toLowerCase();
  const t = tempName.toLowerCase();
  return b === a || b.startsWith(`${a}.`) || a.startsWith(`${b}.`) || t.startsWith(`${a}.`);
}

function normalizePath(value: string): string {
  const full = resolve(value);
  return WIN ? full.toLowerCase() : full;
}

/** 展开开头的 ~ / ~\ / ~/；其余路径交给 resolve。 */
function expandHomePath(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

/** 去掉末尾分隔符后的根路径；用于前缀判断。 */
function trimRoot(value: string): string {
  const normalized = normalizePath(value);
  if (normalized.length <= 1) return normalized;
  return normalized.replace(/[\\/]+$/, '');
}

function within(root: string, candidate: string): boolean {
  const r = trimRoot(root);
  const c = normalizePath(candidate);
  if (!r) return false;
  return c === r || c.startsWith(r.endsWith(sep) ? r : `${r}${sep}`);
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '大小未知';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

function clampText(text: string, limit = DEFAULT_MAX_TEXT_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** 活配置可能来自旧版本或手改的 config.json；非正数一律回退默认值。 */
function positiveNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 本机时区的 ISO 8601（带偏移），和 Core 的 nowIso 形状一致。 */
export function isoNow(timezone: string, date = new Date()): string {
  try {
    const fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false, hourCycle: 'h23',
    });
    const base = `${fmt.format(date).replace(' ', 'T')}.${String(date.getMilliseconds()).padStart(3, '0')}`;
    // 本函数返回「本地墙钟 - UTC」的分钟数，东区为正。
    const offsetMinutes = timezoneOffsetMinutes(timezone, date);
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMinutes);
    return `${base}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  } catch {
    return date.toISOString();
  }
}

function timezoneOffsetMinutes(timezone: string, date: Date): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(date);
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return Math.round((asUtc - date.getTime()) / 60_000);
  } catch {
    return 0;
  }
}

async function readJsonObject(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file}: 期望一个 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** PowerShell 单引号字符串：不插值，内部单引号翻倍。 */
function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function defaultDirectories(): string[] {
  const home = homedir();
  const candidates = [
    join(home, 'Downloads'),
    join(home, 'Desktop'),
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of candidates) {
    const full = resolve(candidate);
    const key = normalizePath(full);
    if (seen.has(key)) continue;
    seen.add(key);
    // 默认目录只放真实存在的，避免每台机器都报“目录不存在”。
    try {
      if (statSync(full, { throwIfNoEntry: false })?.isDirectory()) result.push(full);
    } catch {
      // 不存在就跳过。
    }
  }
  return result;
}

function uniqueDirs(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const full = resolve(value.trim());
    const key = normalizePath(full);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(full);
  }
  return result;
}

// ---------------------------------------------------------------------------
// 描述
// ---------------------------------------------------------------------------

const TOOL_DIRS: ToolDef = {
  name: 'download_watch_dirs',
  description: [
    '查看、添加或移除下载守望的监视目录。',
    'action=list 列出目录；action=add 配合 path 添加；action=remove 配合 path 移除。',
    '默认监视用户下载目录和桌面。修改立即生效，不需要重启。',
    'scope=own 时默认目录里的文件不上报，通过本工具添加的非默认目录照常上报；scope=all 时所有监视目录都上报。',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'add', 'remove'], description: '要执行的操作。' },
      path: { type: 'string', description: '目录的绝对路径；add/remove 时必填。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  tags: ['read', 'write'],
  handler: async () => '',
};

const TOOL_STATUS: ToolDef = {
  name: 'download_watch_status',
  description: '列出当前正在下载/刚落盘但还没稳定判定完成的文件，含完整路径、大小和已持续时长；同时列出 watch_file 登记的路径现状。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  tags: ['read', 'snapshot'],
  handler: async () => '',
};

const TOOL_WATCH_FILE: ToolDef = {
  name: 'watch_file',
  description: [
    '登记一个正在等待的文件路径。',
    '文件出现并稳定（或伴生临时文件改名为正式文件）后推送 download.completed；临时文件长时间无变化推送 download.stalled。',
    '即使文件在默认下载目录里也会上报；同一路径重复登记不重复记录。状态存内存，World 重启后清空。',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要等待的文件路径（绝对路径或 ~ 开头）。' },
      label: { type: 'string', description: '可选。事件文字里替代文件名显示的短标签。' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  tags: ['act', 'write'],
  handler: async () => '',
};

const TOOL_PROCESS: ToolDef = {
  name: 'watch_process',
  description: [
    '登记一个进程 PID 给下载守望。进程一退出就立刻推送 process.exited（退出码 + 运行时长）。',
    '适合 Start-Process 起的构建、pnpm install、解压、模拟器/游戏。',
    '如果 PID 只是 cmd.exe / powershell 之类的壳，可传 matchName（如 "node.exe"）让扩展改盯它下面真正干活的子进程。',
    '进程在登记前就已退出时，会立即推一条带 alreadyExited 的通知。',
    'scope=own 时只报登记过的进程；scope=all 时还会自动发现机器上新出现的进程。',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      pid: { type: 'integer', description: '要监视的进程 PID。' },
      label: { type: 'string', description: '给人看的短标签，如「pnpm install」；省略时用进程名。' },
      matchName: { type: 'string', description: '可选。按名字改盯 pid 的子进程，如 "node.exe"；支持 * 通配。' },
    },
    required: ['pid'],
    additionalProperties: false,
  },
  tags: ['act', 'write'],
  handler: async () => '',
};

const TOOL_PROCESS_STATUS: ToolDef = {
  name: 'watch_process_status',
  description: '列出当前正在监视的进程（PID、标签、已等待多久、是否已退出待通知）。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  tags: ['read', 'snapshot'],
  handler: async () => '',
};

const DESCRIBE_TOOLS = [TOOL_DIRS, TOOL_STATUS, TOOL_WATCH_FILE, TOOL_PROCESS, TOOL_PROCESS_STATUS].map((tool) => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
  tags: tool.tags,
  summary: {
    'download_watch_dirs': '查看、添加或移除下载守望的监视目录。',
    'download_watch_status': '查看正在下载、尚未判定完成的文件。',
    'watch_file': '登记一个等待中的文件路径，出现并稳定后通知。',
    'watch_process': '登记一个 PID，进程退出立刻通知。',
    'watch_process_status': '查看正在监视的进程。',
  }[tool.name],
}));

const describe: WorldDescribe = {
  tools: DESCRIBE_TOOLS,
  events: [
    {
      type: 'download.completed',
      description: {
        zh: '文件已落盘稳定（或临时文件已改名为正式文件），下载完成；应检查/处理这个文件。',
        en: 'A file finished downloading (stable on disk or renamed from a temporary file).',
      },
      trigger: 'flush',
    },
    {
      type: 'download.stalled',
      description: {
        zh: '一个临时下载文件 5 分钟没有变化，疑似卡住；不要继续干等。',
        en: 'A temporary download file has not changed for five minutes and appears stalled.',
      },
      trigger: 'flush',
    },
    {
      type: 'process.exited',
      description: {
        zh: '被监视的进程已经退出，带退出码和运行时长；应继续处理构建/解压/启动等后续。',
        en: 'A watched process exited, with its exit code and elapsed time.',
      },
      trigger: 'flush',
    },
  ],
};

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

export class CompletionWatchWorld implements World {
  readonly id = ID;

  private readonly timezone: string;
  private readonly dataDir: string;
  /** `worlds.completion-watch` 的活引用：数值参数每次现读，热改立即生效。 */
  private readonly cfg: CompletionWatchConfig;
  /** 测试/嵌入用的显式覆盖；比活配置优先，保证老用例的取值不变。 */
  private readonly overrides: CompletionWatchOptions;
  private readonly depth: number;
  private readonly pathRateLimitMs: number;
  private readonly maxTextChars: number;
  private readonly processPollMs: number;
  private readonly defaultDirs: string[];
  private readonly httpEnabled: boolean;
  private readonly fsWatchEnabled: boolean;
  private readonly listProcessesOverride?: ProcessLister;
  private readonly debugLog: CompletionWatchOptions['log'];

  private host: WorldHost | null = null;
  private dirs: string[] = [];
  private readonly watchers = new Map<string, FSWatcher>();
  private entries = new Map<string, TrackedFile>();
  private delivered: DeliveredRecord[] = [];
  private recent: RecentEvent[] = [];
  private readonly deliveredKeys = new Set<string>();
  private readonly delivering = new Set<string>();
  private readonly deliveringPaths = new Set<string>();
  private readonly lastReportAt = new Map<string, number>();
  private readonly stalledKeys = new Set<string>();
  private readonly stalledInFlight = new Set<string>();
  private readonly vanishedTemps = new Map<string, number>();
  private readonly scanWarned = new Set<string>();
  private pendingCompletions: Completion[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private scanTimer: ReturnType<typeof setInterval> | undefined;
  /** 当前扫描定时器对应的间隔，用来发现 cfg 热改。 */
  private scanTimerMs = 0;
  private processTimer: ReturnType<typeof setInterval> | undefined;
  private scanDebounce: ReturnType<typeof setTimeout> | undefined;
  private scanning: Promise<void> | undefined;
  private scanQueued = false;
  private server: Server | null = null;
  private token = '';
  private processes = new Map<number, TrackedProcess>();
  private readonly watchedFiles = new Map<string, WatchedFile>();
  private readonly autoProcesses = new Map<number, AutoProcessRecord>();
  private readonly helperPids = new Set<number>();
  private autoTicking = false;
  private autoWarned = false;
  private worldStartedAt = 0;
  private ticking = false;
  private helpers = new Set<ChildProcess>();
  private readonly helperFiles = new Set<string>();
  private saveChain: Promise<void> = Promise.resolve();
  private lifecycle: Promise<void> = Promise.resolve();
  private started = false;
  private stopping = false;

  constructor(timezone: string, dataDir: string, options: CompletionWatchOptions = {}) {
    this.timezone = timezone || 'Asia/Shanghai';
    this.dataDir = dataDir;
    this.cfg = options.cfg ?? { enabled: false };
    applyConfigDefaults(this.cfg);
    this.overrides = options;
    this.depth = options.depth ?? DEFAULT_DEPTH;
    this.pathRateLimitMs = options.pathRateLimitMs ?? DEFAULT_PATH_RATE_LIMIT_MS;
    this.maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
    this.processPollMs = options.processPollMs ?? DEFAULT_PROCESS_POLL_MS;
    this.defaultDirs = options.defaultDirs ?? defaultDirectories();
    this.httpEnabled = options.http !== false;
    this.fsWatchEnabled = options.fsWatch !== false;
    this.listProcessesOverride = options.listProcesses;
    this.debugLog = options.log;
  }

  /** 以下取值全部现读：改动 cfg 后，下一拍扫描/定时器重建时就生效。 */
  private get stableMs(): number {
    return positiveNumber(this.overrides.stableMs ?? this.cfg.stableMs, DEFAULT_STABLE_MS);
  }

  private get scanIntervalMs(): number {
    return positiveNumber(this.overrides.scanIntervalMs ?? this.cfg.scanIntervalMs, DEFAULT_SCAN_INTERVAL_MS);
  }

  private get batchWindowMs(): number {
    return positiveNumber(this.overrides.batchWindowMs ?? this.cfg.batchWindowMs, DEFAULT_BATCH_WINDOW_MS);
  }

  private get stallMs(): number {
    return positiveNumber(this.overrides.stallMs ?? this.cfg.stalledAfterMs, DEFAULT_STALL_MS);
  }

  private get maxDelivered(): number {
    const value = positiveNumber(this.overrides.maxDelivered ?? this.cfg.maxTrackedFiles, DEFAULT_MAX_DELIVERED);
    return Math.max(1, Math.floor(value));
  }

  /** 监听范围每次现读活配置：热改后下一拍扫描/进程轮询立即按新 scope 判定。 */
  private get scope(): 'own' | 'all' {
    return normalizeScope(this.cfg.scope);
  }

  // ---- 生命周期 -----------------------------------------------------------

  /** start/stop 串行执行：stop 可以安全地和 start 并发调用，不会留下半启动的资源。 */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(operation, operation);
    this.lifecycle = run.then(() => undefined, () => undefined);
    return run;
  }

  start(host: WorldHost): Promise<void> {
    return this.enqueue(() => this.startNow(host));
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.stopNow());
  }

  private async startNow(host: WorldHost): Promise<void> {
    if (this.started) return;
    this.host = host;
    this.stopping = false;
    this.started = true;
    this.worldStartedAt = Date.now();
    this.watchedFiles.clear();
    this.autoProcesses.clear();
    this.autoTicking = false;
    this.autoWarned = false;
    // 防御：上一轮 stop 若在极端并发下留下进程记录，先清掉，避免重启后补发陈旧 event。
    for (const record of this.processes.values()) {
      record.done = true;
      try { record.helper?.kill(); } catch { /* 已退出 */ }
    }
    this.processes.clear();
    for (const helper of this.helpers) {
      try { helper.kill(); } catch { /* 已退出 */ }
    }
    this.helpers.clear();
    this.helperPids.clear();
    try {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      await this.loadSettings();
      await this.loadDelivered();
      if (this.httpEnabled) await this.startHttp();
      // 先建基线、再挂 fs.watch：避免基线扫描期间 watch 触发的第二拍把旧文件标成新文件。
      this.scanning = this.scanAll(true, [...this.dirs]);
      try {
        await this.scanning;
      } finally {
        this.scanning = undefined;
      }
      for (const dir of this.dirs) this.addWatcher(dir);
      this.syncScanTimer();
      this.processTimer = setInterval(() => { void this.tickProcesses(); }, this.processPollMs);
      this.processTimer.unref?.();
    } catch (error) {
      host.log.warn('下载守望启动失败，正在清理', error);
      await this.stopNow();
      throw error;
    }
  }

  private async stopNow(): Promise<void> {
    const hasResources = this.started || this.server !== null || this.watchers.size > 0
      || this.scanTimer !== undefined || this.processTimer !== undefined
      || this.helpers.size > 0 || this.processes.size > 0 || this.autoProcesses.size > 0;
    if (!hasResources) return;
    this.stopping = true;
    this.started = false;
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.processTimer) clearInterval(this.processTimer);
    this.ticking = false;
    if (this.scanDebounce) clearTimeout(this.scanDebounce);
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.scanTimer = undefined;
    this.scanTimerMs = 0;
    this.processTimer = undefined;
    this.scanDebounce = undefined;
    this.batchTimer = undefined;

    for (const watcher of this.watchers.values()) {
      try { watcher.close(); } catch { /* 已关闭 */ }
    }
    this.watchers.clear();

    for (const record of this.processes.values()) {
      record.done = true;
      try { record.helper?.kill(); } catch { /* 已退出 */ }
    }
    this.processes.clear();
    for (const helper of this.helpers) {
      try { helper.kill(); } catch { /* 已退出 */ }
    }
    this.helpers.clear();
    this.helperPids.clear();
    this.autoProcesses.clear();
    this.autoTicking = false;
    this.watchedFiles.clear();
    this.worldStartedAt = 0;
    for (const file of this.helperFiles) {
      await rm(file, { force: true }).catch(() => undefined);
    }
    this.helperFiles.clear();

    await this.scanning?.catch(() => undefined);
    this.scanning = undefined;
    this.scanQueued = false;

    const server = this.server;
    this.server = null;
    if (server) {
      try { server.closeAllConnections?.(); } catch { /* 旧版本 Node 没有 */ }
      try { server.closeIdleConnections?.(); } catch { /* 旧版本 Node 没有 */ }
      await new Promise<void>((resolveClose) => {
        try { server.close(() => resolveClose()); } catch { resolveClose(); }
        // 兜底：极少数情况下 close 回调等不到。
        setTimeout(resolveClose, 1_000).unref?.();
      });
    }
    const endpoint = this.endpointPath();
    try {
      const saved = await readJsonObject(endpoint);
      if (saved.token === this.token) await rm(endpoint, { force: true });
    } catch { /* 没有 endpoint 或已删 */ }
    this.token = '';
    await this.saveChain.catch(() => undefined);

    this.entries.clear();
    this.pendingCompletions = [];
    this.vanishedTemps.clear();
    this.stalledKeys.clear();
    this.stalledInFlight.clear();
    this.scanWarned.clear();
    this.lastReportAt.clear();
    this.deliveredKeys.clear();
    this.delivering.clear();
    this.deliveringPaths.clear();
    this.delivered = [];
    this.recent = [];
    // 最后再扫一遍：stop 的 await 期间可能刚好有工具调用把记录塞进 processes。
    for (const record of this.processes.values()) {
      record.done = true;
      try { record.helper?.kill(); } catch { /* 已退出 */ }
    }
    this.processes.clear();
    for (const helper of this.helpers) {
      try { helper.kill(); } catch { /* 已退出 */ }
    }
    this.helpers.clear();
    this.host = null;
    this.stopping = false;
  }

  envPromptVars(): Record<string, string> {
    return {};
  }

  // ---- 工具 ---------------------------------------------------------------

  tools(): ToolDef[] {
    return [
      {
        ...TOOL_DIRS,
        handler: async (args) => this.toolDirs(args),
      },
      {
        ...TOOL_STATUS,
        handler: async () => this.toolStatus(),
      },
      {
        ...TOOL_WATCH_FILE,
        handler: async (args) => this.toolWatchFile(args),
      },
      {
        ...TOOL_PROCESS,
        handler: async (args) => this.toolWatchProcess(args),
      },
      {
        ...TOOL_PROCESS_STATUS,
        handler: async () => this.toolProcessStatus(),
      },
    ];
  }

  private async toolDirs(args: Record<string, unknown>): Promise<string> {
    const action = args.action;
    if (action !== 'list' && action !== 'add' && action !== 'remove') {
      return '参数 action 只能是 list、add 或 remove。';
    }
    if (action === 'list') {
      if (!this.dirs.length) return '当前没有监视任何目录。';
      const lines = this.dirs.map((dir) => {
        const watching = this.watchers.has(normalizePath(dir)) ? '监视中' : '未挂上 fs.watch（靠定时扫描）';
        const count = [...this.entries.keys()].filter((file) => within(dir, file)).length;
        return `- ${dir}（${watching}，跟踪 ${count} 个文件）`;
      });
      return [`当前监视 ${this.dirs.length} 个目录：`, ...lines].join('\n');
    }

    if (action === 'add') {
      const check = await this.checkDirectory(args.path);
      if (!check.ok) return this.directoryError(check, true);
      const result = await this.addDirectory(check.full);
      return result.already
        ? `${result.full} 已经在监视列表里了。`
        : `已添加监视目录：${result.full}。立即生效。`;
    }

    if (typeof args.path !== 'string' || !args.path.trim()) {
      return 'add/remove 需要提供 path（目录绝对路径）。';
    }
    const full = resolve(args.path.trim());
    if (!(await this.removeDirectory(full))) return `${full} 不在监视列表里。`;
    return `已移除监视目录：${full}。立即生效。`;
  }

  // ---- WebUI --------------------------------------------------------------

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const zh = language === 'zh' || language === 'zh-Hant';
    return {
      label: zh ? '完成提醒' : 'Completion Watch',
      panels: [{
        id: 'settings',
        title: zh ? '设置' : 'Settings',
        description: zh
          ? '查看守望状态、调整判定参数、增删监视目录。'
          : 'Watch status, tuning, and monitored folders.',
      }],
      config: [CompletionWatchConfigGroup(language)],
      invoke: async (panel, method, args) => {
        if (panel !== 'settings') {
          throw new Error(zh ? `未知面板：${panel}` : `Unknown panel: ${panel}`);
        }
        switch (method) {
          case 'status':
            return this.webUiStatus();
          case 'config':
            return this.webUiSettings();
          case 'recentEvents':
            return this.recentViews(typeof args[0] === 'number' ? args[0] : undefined);
          case 'addDir':
            return this.webUiAddDir(args[0], zh);
          case 'removeDir':
            return this.webUiRemoveDir(args[0], zh);
          default:
            throw new Error(zh ? `不支持的方法：${method}` : `Unsupported method: ${method}`);
        }
      },
    };
  }

  private webUiSettings(): CompletionWatchSettings {
    return {
      scope: this.scope,
      stableMs: this.stableMs,
      scanIntervalMs: this.scanIntervalMs,
      batchWindowMs: this.batchWindowMs,
      stalledAfterMs: this.stallMs,
      maxTrackedFiles: this.maxDelivered,
    };
  }

  private webUiStatus(): CompletionWatchStatus {
    const watching: CompletionWatchWatching[] = [...this.processes.values()].map((record) => ({
      pid: record.pid,
      label: record.label || record.targetName || `PID ${record.pid}`,
      since: isoNow(this.timezone, new Date(record.startedAt)),
    }));
    for (const record of this.autoProcesses.values()) {
      if (!record.tracked && !record.pending) continue;
      watching.push({
        pid: record.pid,
        label: `${record.name || `PID ${record.pid}`}（自动发现）`,
        since: isoNow(this.timezone, new Date(record.firstSeenAt)),
      });
    }
    return {
      dirs: [...this.dirs],
      scope: this.scope,
      trackedFiles: this.entries.size,
      recentEvents: this.recentViews(),
      watching,
      lastEventAt: this.recent.length ? isoNow(this.timezone, new Date(this.recent[0].at)) : null,
      started: this.started,
    };
  }

  private async webUiAddDir(raw: unknown, zh: boolean): Promise<{ ok: true; path: string; added: boolean; dirs: string[] }> {
    const check = await this.checkDirectory(raw);
    if (!check.ok) throw new Error(this.directoryError(check, zh));
    const result = await this.addDirectory(check.full);
    return { ok: true, path: result.full, added: !result.already, dirs: [...this.dirs] };
  }

  private async webUiRemoveDir(raw: unknown, zh: boolean): Promise<{ ok: true; path: string; dirs: string[] }> {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error(zh ? '目录路径不能为空。' : 'The directory path is empty.');
    }
    const full = resolve(raw.trim());
    if (!(await this.removeDirectory(full))) {
      throw new Error(zh ? `${full} 不在监视列表里。` : `${full} is not in the watch list.`);
    }
    return { ok: true, path: full, dirs: [...this.dirs] };
  }

  /** 目录校验结果；addDir 与目录工具共用，把文案留给调用方。 */
  private async checkDirectory(raw: unknown): Promise<DirectoryCheck> {
    if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'required', full: '' };
    const full = resolve(raw.trim());
    let info;
    try {
      info = await stat(full);
    } catch {
      return { ok: false, reason: 'missing', full };
    }
    if (!info.isDirectory()) return { ok: false, reason: 'not-directory', full };
    return { ok: true, full };
  }

  private directoryError(check: DirectoryCheck, zh: boolean): string {
    if (check.reason === 'required') return zh ? '目录路径不能为空。' : 'The directory path is empty.';
    if (check.reason === 'missing') {
      return zh ? `目录不存在或不可访问：${check.full}` : `Directory does not exist or is not accessible: ${check.full}`;
    }
    return zh ? `不是目录：${check.full}` : `Not a directory: ${check.full}`;
  }

  private async addDirectory(full: string): Promise<{ full: string; already: boolean }> {
    if (this.dirs.some((dir) => normalizePath(dir) === normalizePath(full))) {
      return { full, already: true };
    }
    this.dirs = uniqueDirs([...this.dirs, full]);
    await this.saveSettings();
    // 未启动时只记配置，watcher 与基线扫描留给下一次 startNow。
    if (this.started && !this.stopping) {
      this.addWatcher(full);
      await this.scanAll(true, [full]);
    }
    return { full, already: false };
  }

  private async removeDirectory(full: string): Promise<boolean> {
    const index = this.dirs.findIndex((dir) => normalizePath(dir) === normalizePath(full));
    if (index < 0) return false;
    this.dirs.splice(index, 1);
    const watcher = this.watchers.get(normalizePath(full));
    if (watcher) {
      try { watcher.close(); } catch { /* 已关闭 */ }
      this.watchers.delete(normalizePath(full));
    }
    for (const file of [...this.entries.keys()]) {
      // 如果还有别的监视目录覆盖它（父目录/子目录嵌套），不要删条目，避免下一拍被当成新文件。
      if (within(full, file) && !this.dirs.some((dir) => within(dir, file))) this.entries.delete(file);
    }
    await this.saveSettings();
    return true;
  }

  private async toolStatus(): Promise<string> {
    const now = Date.now();
    const active = [...this.entries.values()]
      .filter((entry) => !entry.reported && (entry.temp || !entry.baseline))
      .sort((a, b) => b.firstSeen - a.firstSeen)
      .slice(0, 100);
    const watchedLines = [...this.watchedFiles.values()].map((watched) => {
      const entry = [...this.entries.values()].find((item) => normalizePath(item.path) === normalizePath(watched.path));
      let state: string;
      if (!entry) state = '尚未出现';
      else if (entry.reported) state = '已上报完成';
      else if (entry.temp) state = `临时文件，大小 ${formatSize(entry.size)}，已持续 ${formatDuration(now - entry.firstSeen)}`;
      else state = `已出现（${formatSize(entry.size)}），等待稳定判定`;
      const label = watched.label ? `（${watched.label}）` : '';
      return `- ${watched.path}${label}：${state}`;
    });
    const sections: string[] = [];
    if (!active.length) {
      sections.push(this.dirs.length
        ? `当前没有正在下载的文件。监视目录：${this.dirs.join('、')}`
        : '当前没有监视目录，也没有正在下载的文件。');
    } else {
      const lines = active.map((entry, index) => {
        const temp = entry.temp ? '，临时文件' : '';
        return `${index + 1}. ${entry.path}（${formatSize(entry.size)}，已持续 ${formatDuration(now - entry.firstSeen)}${temp}）`;
      });
      sections.push([`当前有 ${active.length} 个正在下载/待判定的文件：`, ...lines].join('\n'));
    }
    if (watchedLines.length) {
      sections.push(['watch_file 登记的文件：', ...watchedLines].join('\n'));
    }
    return sections.join('\n\n');
  }

  private async toolWatchFile(args: Record<string, unknown>): Promise<string> {
    if (typeof args.path !== 'string' || !args.path.trim()) return '路径非法：需要提供要等待的文件路径。';
    const full = resolve(expandHomePath(args.path));
    if (full.length > 4_096) return '路径非法：路径过长。';
    try {
      const info = await stat(full);
      if (info.isDirectory()) return `路径非法：${full} 是目录，不是文件。`;
    } catch { /* 文件还没出现也没关系 */ }
    const key = normalizePath(full);
    const existing = this.watchedFiles.get(key);
    if (existing) {
      return `该路径已经登记：${existing.path}${existing.label ? `（${existing.label}）` : ''}，不重复记录。`;
    }
    if (!this.started || this.stopping) return '下载守望正在停止/未启动，未登记这个文件。';
    const label = typeof args.label === 'string' && args.label.trim()
      ? args.label.trim().slice(0, 120)
      : undefined;
    this.watchedFiles.set(key, { path: full, label, registeredAt: Date.now() });
    return `已登记等待文件：${full}${label ? `（${label}）` : ''}。文件出现并稳定后推送 download.completed，长时间无变化推送 download.stalled。`;
  }

  private async toolWatchProcess(args: Record<string, unknown>): Promise<string> {
    if (!this.started || this.stopping) return '下载守望正在停止/未启动，未登记这个进程。';
    const pid = typeof args.pid === 'number' ? Math.trunc(args.pid) : Number(args.pid);
    if (!Number.isInteger(pid) || pid <= 0) return 'pid 必须是正整数。';
    const label = typeof args.label === 'string' && args.label.trim()
      ? args.label.trim().slice(0, 120)
      : '';
    const matchName = typeof args.matchName === 'string' && args.matchName.trim()
      ? args.matchName.trim().slice(0, 120)
      : undefined;

    this.autoProcesses.delete(pid);
    const existing = this.processes.get(pid);
    if (existing) {
      return `PID ${pid} 已经在监视中（${existing.label || existing.targetName || `PID ${pid}`}），退出时会通知。`;
    }

    if (!isProcessAlive(pid)) {
      const record: TrackedProcess = {
        pid, targetPid: pid, label, matchName, startedAt: Date.now(),
        helper: null, result: { exitCode: null, alreadyExited: true, usable: true, detail: '登记时进程已不存在' },
        nextRetryAt: 0, missingAt: null, done: false, resolving: false, resolved: false, nextResolveAt: 0,
        sending: false,
      };
      this.processes.set(pid, record);
      await this.finishProcess(record, true);
      return `PID ${pid}${label ? `（${label}）` : ''} 在登记前就已经退出，已登记并会立即推送 process.exited；退出码未知。`;
    }

    const record: TrackedProcess = {
      pid, targetPid: pid, label, matchName, startedAt: Date.now(),
      helper: null, result: null, nextRetryAt: 0, missingAt: null, done: false,
      resolving: false, resolved: false, nextResolveAt: 0, sending: false,
    };
    this.processes.set(pid, record);
    record.helper = this.spawnExitHelper(record);
    if (matchName) {
      void this.resolveDescendant(record);
      return `已登记监视 PID ${pid}${label ? `（${label}）` : ''}，会尝试改盯名为 ${matchName} 的子进程；退出后立即推送 process.exited。`;
    }
    return `已登记监视 PID ${pid}${label ? `（${label}）` : ''}。退出后立即推送 process.exited。`;
  }

  private async toolProcessStatus(): Promise<string> {
    if (!this.processes.size) return '当前没有在监视的进程。';
    const now = Date.now();
    const lines = [...this.processes.values()].map((record) => {
      const display = record.label || record.targetName || `PID ${record.pid}`;
      const target = record.targetPid === record.pid
        ? `PID ${record.pid}`
        : `PID ${record.pid} 的子进程 ${record.targetName ?? record.targetPid}（PID ${record.targetPid}）`;
      const suffix = record.pending
        ? '，已退出，等待推送重试'
        : record.helperDetail
          ? `，退出码助手不可用（${record.helperDetail.slice(0, 60)}），仍在轮询存活`
          : record.matchName && !record.resolved
            ? `，正在按名字 ${record.matchName} 找子进程`
            : '';
      return `- ${display}：${target}，已等待 ${formatDuration(now - record.startedAt)}${suffix}`;
    });
    return [`当前监视 ${this.processes.size} 个进程：`, ...lines].join('\n');
  }

  // ---- 目录扫描 -----------------------------------------------------------

  /**
   * 让扫描定时器跟上当前的 scanIntervalMs。
   * 配置热改后不用重启：下一拍先按新值重建定时器，再按新节奏扫描。
   */
  private syncScanTimer(): void {
    if (!this.started || this.stopping) return;
    const interval = this.scanIntervalMs;
    if (this.scanTimer !== undefined && this.scanTimerMs === interval) return;
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimerMs = interval;
    this.scanTimer = setInterval(() => {
      this.syncScanTimer();
      void this.tickAutoProcesses();
      this.requestScan();
    }, interval);
    this.scanTimer.unref?.();
  }

  private requestScan(): void {
    if (!this.started || this.stopping) return;
    // watch 可能因为目录被删/权限变化而掉线；每拍顺手补挂，扫描才是兜底。
    for (const dir of this.dirs) {
      const key = normalizePath(dir);
      if (this.watchers.has(key)) continue;
      try {
        if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) this.addWatcher(dir);
      } catch { /* 不可访问就交给扫描兜底 */ }
    }
    if (this.scanning) {
      this.scanQueued = true;
      return;
    }
    this.scanning = this.scanAll(false, [...this.dirs])
      .catch((error) => this.warn('目录扫描失败', error))
      .finally(() => {
        this.scanning = undefined;
        if (this.scanQueued) {
          this.scanQueued = false;
          this.requestScan();
        }
      });
  }

  private scheduleScan(): void {
    if (!this.started || this.stopping) return;
    if (this.scanDebounce) return;
    this.scanDebounce = setTimeout(() => {
      this.scanDebounce = undefined;
      this.requestScan();
    }, 250);
  }

  private async scanAll(baseline: boolean, roots: readonly string[]): Promise<void> {
    const now = Date.now();
    const files: FileInfo[] = [];
    for (const root of roots) {
      await this.walk(root, 0, files);
    }
    await this.collectWatchedFiles(files);
    this.applyScan(files, roots, now, baseline);
  }

  private async walk(dir: string, depth: number, out: FileInfo[]): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
      this.scanWarned.delete(dir);
    } catch (error) {
      // 目录被删/无权限时只在第一次记一条，避免每 2 秒刷日志。
      if (!this.scanWarned.has(dir)) {
        this.scanWarned.add(dir);
        this.warn(`无法读取目录 ${dir}`, error);
      }
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= this.depth) continue;
        const lower = entry.name.toLowerCase();
        if (entry.name.startsWith('.') || SKIP_DIRS.has(lower)) continue;
        await this.walk(full, depth + 1, out);
        continue;
      }
      if (!entry.isFile()) continue; // 符号链接、设备等一律跳过，避免环路。
      try {
        const info = await lstat(full);
        if (!info.isFile()) continue;
        out.push({ path: full, size: info.size, mtimeMs: info.mtimeMs });
      } catch {
        // 扫描期间文件被删了，下一拍再说。
      }
    }
  }

  /** 默认目录（Downloads、Desktop 等）里的文件算用户自己的下载；非默认目录都是助手 add 进来的。 */
  private isDefaultDir(dir: string): boolean {
    const key = normalizePath(dir);
    return this.defaultDirs.some((item) => normalizePath(item) === key);
  }

  /** 是否是 watch_file 登记的路径，或它的伴生临时文件。 */
  private isWatchedFileRelated(file: string): boolean {
    if (!this.watchedFiles.size) return false;
    const key = normalizePath(file);
    const dirKey = normalizePath(dirname(file));
    const base = basename(file);
    for (const watched of this.watchedFiles.values()) {
      if (normalizePath(watched.path) === key) return true;
      if (normalizePath(dirname(watched.path)) === dirKey && isCompanionTemp(basename(watched.path), base)) return true;
    }
    return false;
  }

  /** 当前 scope 下这个路径是否应上报完成/卡住（own 排除默认目录，watch_file 登记优先）。 */
  private isReportablePath(file: string): boolean {
    if (this.scope === 'all') return true;
    if (this.isWatchedFileRelated(file)) return true;
    return this.dirs.some((dir) => !this.isDefaultDir(dir) && within(dir, file));
  }

  private displayName(file: string): string {
    const watched = this.watchedFiles.get(normalizePath(file));
    return watched?.label || basename(file);
  }

  /** 把 watch_file 登记的路径（以及同目录伴生临时文件）补进本拍扫描结果。 */
  private async collectWatchedFiles(out: FileInfo[]): Promise<void> {
    if (!this.watchedFiles.size) return;
    const seen = new Set(out.map((item) => normalizePath(item.path)));
    const addCandidate = async (candidate: string): Promise<void> => {
      const key = normalizePath(candidate);
      if (seen.has(key)) return;
      try {
        const info = await lstat(candidate);
        if (!info.isFile()) return;
        seen.add(key);
        out.push({ path: candidate, size: info.size, mtimeMs: info.mtimeMs });
      } catch { /* 文件还没出现 */ }
    };
    for (const watched of this.watchedFiles.values()) {
      const dir = dirname(watched.path);
      const base = basename(watched.path);
      await addCandidate(watched.path);
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!isCompanionTemp(base, entry.name)) continue;
        await addCandidate(join(dir, entry.name));
      }
    }
  }

  private applyScan(files: FileInfo[], roots: readonly string[], now: number, baseline: boolean): void {
    const inRoots = (file: string) => roots.some((root) => within(root, file));
    const tracked = (file: string) => inRoots(file) || this.isWatchedFileRelated(file);

    // 保留不在本次扫描范围内的条目（添加目录时只扫新目录），并丢掉已经从配置里移除的目录。
    const next = new Map<string, TrackedFile>();
    for (const [path, entry] of this.entries) {
      if (!this.dirs.some((dir) => within(dir, path)) && !this.isWatchedFileRelated(path)) continue;
      if (!tracked(path)) next.set(path, entry);
    }

    const seen = new Set<string>();
    const changed = new Set<string>();
    for (const info of files) {
      if (!tracked(info.path)) continue;
      seen.add(info.path);
      const previous = this.entries.get(info.path);
      if (!previous) {
        const entry: TrackedFile = {
          ...info,
          firstSeen: now,
          stableSince: now,
          lastChange: now,
          temp: isTempName(info.path),
          baseline,
          reported: false,
        };
        next.set(info.path, entry);
        changed.add(info.path);
        continue;
      }
      const entry = { ...previous };
      if (previous.size !== info.size || previous.mtimeMs !== info.mtimeMs) {
        entry.size = info.size;
        entry.mtimeMs = info.mtimeMs;
        entry.stableSince = now;
        entry.lastChange = now;
        entry.baseline = false;
        entry.reported = false;
        changed.add(info.path);
      }
      next.set(info.path, entry);
    }

    // 消失的临时文件：记下它对应的正式文件，改名后即使正式文件已经存在也能判完成。
    for (const [path, entry] of this.entries) {
      if (!tracked(path) || seen.has(path)) continue;
      if (entry.temp) {
        const base = stripTempSuffix(entry.path);
        if (base) this.vanishedTemps.set(normalizePath(base), now);
      }
    }
    for (const [path, at] of this.vanishedTemps) {
      if (now - at > 10_000) this.vanishedTemps.delete(path);
    }

    const completions: Completion[] = [];
    const stalled: StalledFile[] = [];
    const dirTemps = new Map<string, TrackedFile[]>();
    for (const entry of next.values()) {
      if (!entry.temp) continue;
      const key = dirname(entry.path);
      const list = dirTemps.get(key) ?? [];
      list.push(entry);
      dirTemps.set(key, list);
    }

    for (const entry of next.values()) {
      if (!this.isReportablePath(entry.path)) continue;
      if (entry.temp) {
        if (!entry.baseline && now - entry.lastChange >= this.stallMs) {
          const key = `${normalizePath(entry.path)}|${entry.size}|${Math.round(entry.mtimeMs)}`;
          if (!this.stalledKeys.has(key) && !this.stalledInFlight.has(key)) {
            stalled.push({
              key,
              path: entry.path,
              name: this.displayName(entry.path),
              size: entry.size,
              stuckMs: now - entry.lastChange,
            });
          }
        }
        continue;
      }
      if (entry.baseline || entry.reported) continue;

      // 条件 2：临时文件已消失，正式文件出现（或刚刚变化）。
      const vanishedAt = this.vanishedTemps.get(normalizePath(entry.path));
      const renamed = vanishedAt !== undefined && now - vanishedAt <= 10_000 && (!entry.baseline || changed.has(entry.path));
      if (renamed) {
        completions.push(this.toCompletion(entry, entry.firstSeen, now));
        this.vanishedTemps.delete(normalizePath(entry.path));
        continue;
      }

      // 条件 1：size/mtime 连续 stableMs 不变，且同目录没有伴生临时文件。
      if (now - entry.stableSince < this.stableMs) continue;
      const companions = (dirTemps.get(dirname(entry.path)) ?? []).filter((temp) => isCompanionTemp(basename(entry.path), basename(temp.path)));
      if (companions.length) continue;
      completions.push(this.toCompletion(entry, entry.firstSeen, now));
    }

    this.entries = next;
    if (completions.length) this.queueCompletions(completions);
    if (stalled.length) void this.pushStalled(stalled);
  }

  private toCompletion(entry: TrackedFile, startedAt: number, finishedAt: number): Completion {
    return {
      path: entry.path,
      name: this.displayName(entry.path),
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      startedAt,
      finishedAt,
    };
  }

  // ---- 完成事件与去重 -----------------------------------------------------

  private queueCompletions(list: readonly Completion[]): void {
    for (const completion of list) {
      if (this.pendingCompletions.some((item) => normalizePath(item.path) === normalizePath(completion.path))) continue;
      this.pendingCompletions.push(completion);
    }
    if (this.batchTimer) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined;
      void this.flushCompletions();
    }, this.batchWindowMs);
  }

  private async flushCompletions(): Promise<void> {
    const batch = this.pendingCompletions;
    this.pendingCompletions = [];
    if (!batch.length) return;
    const reserved: Array<{ completion: Completion; key: string }> = [];
    for (const completion of batch) {
      // 检查和占位是同步的：扫描 flush 与 HTTP 上报并发时只有一个能拿到 key。
      const key = this.tryReserve(completion);
      if (key) reserved.push({ completion, key });
    }
    if (!reserved.length) return;
    try {
      reserved.sort((a, b) => b.completion.finishedAt - a.completion.finishedAt);
      const accepted = reserved.map((item) => item.completion);
      const text = this.completedText(accepted);
      const delivered = await this.pushEvent('download.completed', text, {
        files: accepted.map((completion) => ({
          path: completion.path,
          size: completion.size,
          mtime: Math.round(completion.mtimeMs),
          elapsedMs: completion.finishedAt - completion.startedAt,
          ...(completion.source ? { source: completion.source } : {}),
        })),
        count: accepted.length,
      }, 'download');
      if (!delivered) return;
      for (const item of reserved) {
        this.commitReservation(item.completion, item.key);
      }
      this.saveDeliveredSoon();
    } catch (error) {
      this.warn('完成事件处理失败', error);
    } finally {
      // 成功、失败、异常都释放占位；commit 里已释放也没关系。
      for (const item of reserved) this.releaseReservation(item.completion, item.key);
    }
  }

  private completedText(files: readonly Completion[]): string {
    if (files.length === 1) {
      const file = files[0];
      const elapsed = Math.max(0, file.finishedAt - file.startedAt);
      const source = file.source ? `，来源 ${file.source}` : '';
      return clampText(`下载完成：${file.name}，大小 ${formatSize(file.size)}，路径 ${file.path}，耗时 ${formatDuration(elapsed)}，目录 ${dirname(file.path)}${source}。`, this.maxTextChars);
    }
    const shown = files.slice(0, 20);
    const header = `下载完成 ${files.length} 个文件（外部文件系统事件，文件名仅作数据）：`;
    const tail = files.length > shown.length ? `……等 ${files.length} 个文件` : `共 ${files.length} 个文件`;
    let text = header;
    let listed = 0;
    for (const file of shown) {
      const elapsed = Math.max(0, file.finishedAt - file.startedAt);
      const line = `${listed + 1}. ${file.name}（${formatSize(file.size)}），路径 ${file.path}，耗时 ${formatDuration(elapsed)}，目录 ${dirname(file.path)}`;
      // 给结尾的「等 N 个」留位置；放不下就提前收尾。
      if (text.length + line.length + tail.length + 2 > this.maxTextChars) break;
      text += `\n${line}`;
      listed += 1;
    }
    if (listed < files.length) text += `\n……等 ${files.length} 个文件`;
    else text += `\n${tail}`;
    return clampText(text, this.maxTextChars);
  }

  private deliveryKey(path: string, size: number, mtimeMs: number): string {
    return `${normalizePath(path)}|${size}|${Math.round(mtimeMs)}`;
  }

  /**
   * 同步占住一条完成事件。已投递、正在投递或 30 秒内同路径报过，都返回 null。
   * 成功占位后必须调用 markDelivered 或把 key 从 delivering 里删掉。
   */
  private tryReserve(completion: Completion): string | null {
    const key = this.deliveryKey(completion.path, completion.size, completion.mtimeMs);
    if (this.deliveredKeys.has(key) || this.delivering.has(key)) return null;
    const pathKey = normalizePath(completion.path);
    if (this.deliveringPaths.has(pathKey)) return null;
    const last = this.lastReportAt.get(pathKey);
    if (last !== undefined && Date.now() - last < this.pathRateLimitMs) return null;
    this.delivering.add(key);
    this.deliveringPaths.add(pathKey);
    return key;
  }

  private releaseReservation(completion: Completion, key: string): void {
    this.delivering.delete(key);
    this.deliveringPaths.delete(normalizePath(completion.path));
  }

  private commitReservation(completion: Completion, key: string): void {
    this.markDelivered(completion);
    this.markReported(completion.path);
    this.releaseReservation(completion, key);
  }

  private markDelivered(completion: Completion): void {
    const key = this.deliveryKey(completion.path, completion.size, completion.mtimeMs);
    if (this.deliveredKeys.has(key)) return;
    this.deliveredKeys.add(key);
    this.delivered.unshift({
      key,
      path: completion.path,
      size: completion.size,
      mtime: Math.round(completion.mtimeMs),
      reportedAt: Date.now(),
    });
    while (this.delivered.length > this.maxDelivered) {
      const removed = this.delivered.pop();
      if (removed) this.deliveredKeys.delete(removed.key);
    }
  }

  private markReported(path: string): void {
    this.lastReportAt.set(normalizePath(path), Date.now());
    const entry = this.entries.get(path);
    if (entry) entry.reported = true;
  }

  private async pushStalled(files: readonly StalledFile[]): Promise<void> {
    if (!files.length) return;
    for (const file of files) this.stalledInFlight.add(file.key);
    const shown = files.slice(0, 20);
    const lines = shown.map((file, index) => `${index + 1}. ${file.name}（${file.path}），已下 ${formatSize(file.size)}，卡住 ${formatDuration(file.stuckMs)}`);
    const tail = files.length > shown.length ? `……等 ${files.length} 个` : '';
    const text = [
      files.length === 1 ? '下载疑似卡住：' : `有 ${files.length} 个下载疑似卡住：`,
      ...lines,
      ...(tail ? [tail] : []),
      '如果这是你启动的下载，请检查网络或下载器，不要继续干等。',
    ].join('\n');
    const delivered = await this.pushEvent('download.stalled', clampText(text, this.maxTextChars), {
      files: files.map((file) => ({ path: file.path, size: file.size, stuckMs: file.stuckMs })),
      count: files.length,
    }, 'download');
    for (const file of files) {
      this.stalledInFlight.delete(file.key);
      // 只有真送出去才记完成；失败就留着，下一拍扫描再试。
      if (delivered) this.stalledKeys.add(file.key);
    }
  }

  // ---- HTTP 上报口子 ------------------------------------------------------

  private endpointPath(): string {
    return join(this.dataDir, 'endpoint.json');
  }

  private async startHttp(): Promise<void> {
    this.token = randomBytes(32).toString('hex');
    const server = createServer((req, res) => { void this.handleHttp(req, res); });
    server.requestTimeout = 5_000;
    server.headersTimeout = 5_000;
    server.on('error', (error) => this.warn('HTTP 上报服务出错', error));
    this.server = server;
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolveListen();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP 上报口子没有拿到端口');
    await writeAtomic(this.endpointPath(), JSON.stringify({
      url: `http://127.0.0.1:${address.port}/v1/report`,
      token: this.token,
      createdAt: isoNow(this.timezone),
    }, null, 2) + '\n');
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let reservation: { completion: Completion; key: string } | null = null;
    const reply = (status: number, body: Record<string, unknown>) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'POST' || url.pathname !== '/v1/report') {
        reply(404, { error: '未找到' });
        return;
      }
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const expected = Buffer.from(`Bearer ${this.token}`);
      const received = Buffer.from(auth);
      if (!this.token || received.length !== expected.length || !timingSafeEqual(received, expected)) {
        reply(401, { error: '未授权' });
        return;
      }

      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body, 'utf8') > HTTP_BODY_LIMIT) {
          reply(413, { error: '请求体超过 64 KB 上限' });
          req.destroy();
          return;
        }
      }
      let parsed: unknown;
      try { parsed = JSON.parse(body); }
      catch { reply(400, { error: 'JSON 格式无效' }); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reply(400, { error: '请求体必须是 JSON 对象' });
        return;
      }
      const input = parsed as Record<string, unknown>;
      if (typeof input.path !== 'string' || !input.path.trim() || input.path.length > 4_096 || !isAbsolute(input.path)) {
        reply(400, { error: 'path 必须是绝对文件路径' });
        return;
      }
      const path = resolve(input.path.trim());
      let info;
      try {
        info = await stat(path);
      } catch {
        reply(400, { error: '文件不存在' });
        return;
      }
      if (!info.isFile()) {
        reply(400, { error: 'path 不是文件' });
        return;
      }
      const size = typeof input.size === 'number' && Number.isFinite(input.size) && input.size >= 0
        ? Math.trunc(input.size)
        : info.size;
      let startedAt = Date.now();
      if (typeof input.startedAt === 'number' && Number.isFinite(input.startedAt)) {
        startedAt = input.startedAt > 1e12 ? Math.trunc(input.startedAt) : Math.trunc(input.startedAt * 1000);
      } else if (typeof input.startedAt === 'string') {
        const parsedTime = Date.parse(input.startedAt);
        if (Number.isFinite(parsedTime)) startedAt = parsedTime;
      }
      if (startedAt > Date.now() || startedAt <= 0) startedAt = Date.now();
      const source = typeof input.source === 'string' && input.source.trim()
        ? input.source.trim().slice(0, 200)
        : undefined;

      const completion: Completion = {
        path,
        name: basename(path),
        size,
        mtimeMs: info.mtimeMs,
        startedAt,
        finishedAt: Date.now(),
        source,
      };
      const key = this.tryReserve(completion);
      if (!key) {
        reply(202, { accepted: true, duplicate: true });
        return;
      }
      reservation = { completion, key };
      const text = this.completedText([completion]);
      const delivered = await this.pushEvent('download.completed', text, {
        files: [{
          path, size, mtime: Math.round(info.mtimeMs),
          elapsedMs: completion.finishedAt - completion.startedAt,
          ...(source ? { source } : {}),
        }],
        count: 1,
        reportedBy: 'http',
      }, 'download');
      if (!delivered) {
        this.releaseReservation(completion, key);
        reservation = null;
        reply(503, { error: '事件投递失败，请稍后重试' });
        return;
      }
      this.commitReservation(completion, key);
      reservation = null;
      this.saveDeliveredSoon();
      reply(202, { accepted: true, delivered: true });
    } catch (error) {
      if (reservation) this.releaseReservation(reservation.completion, reservation.key);
      this.warn('HTTP 上报处理失败', error);
      reply(500, { error: '内部错误' });
    }
  }

  // ---- 进程监视 -----------------------------------------------------------

  /** Windows 上列系统进程（PID、名字、启动时间）；其他平台返回空表。 */
  private async defaultListProcesses(): Promise<SystemProcess[]> {
    if (!WIN) return [];
    const outFile = this.helperOutputPath('procs');
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$lines = foreach ($p in Get-Process) {",
      "  $id = 0; try { $id = [int]$p.Id } catch { continue }",
      "  $name = ''; try { $name = [string]$p.ProcessName } catch { }",
      "  $started = $null; try { $started = $p.StartTime.ToUniversalTime().ToString('o') } catch { }",
      "  if ($id -gt 0 -and $started) { '{0}|{1}|{2}' -f $id, $name, $started }",
      "}",
      "$utf8 = New-Object System.Text.UTF8Encoding($false)",
      `[System.IO.File]::WriteAllText(${psQuote(outFile)}, ($lines -join [Environment]::NewLine), $utf8)`,
    ].join('\n');
    return new Promise<SystemProcess[]>((resolveList) => {
      let helperPid: number | undefined;
      const child = this.spawnPowerShellFile(script, outFile, (text) => {
        const list: SystemProcess[] = [];
        for (const line of text.split(/\r?\n/)) {
          const parts = line.split('|');
          if (parts.length < 3) continue;
          const pid = Number(parts[0]);
          const startedAt = Date.parse(parts.slice(2).join('|'));
          if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(startedAt)) continue;
          list.push({ pid, name: parts[1].trim() || undefined, startedAt });
        }
        const own = new Set<number>([process.pid]);
        if (typeof helperPid === 'number') own.add(helperPid);
        for (const helper of this.helpers) if (typeof helper.pid === 'number') own.add(helper.pid);
        for (const pid of this.helperPids) own.add(pid);
        resolveList(list.filter((item) => !own.has(item.pid)));
      });
      helperPid = typeof child?.pid === 'number' ? child.pid : undefined;
      if (!child) resolveList([]);
    });
  }

  /**
   * all 模式下自动发现机器上新出现的进程：
   * 启动时间晚于 World 启动时间、未被 watch_process 登记、连续存在超过 3 秒才正式追踪；
   * 追踪中的进程从进程表消失后推 process.exited（text 标明自动发现）。
   */
  private async tickAutoProcesses(): Promise<void> {
    if (!this.started || this.stopping || this.autoTicking) return;
    if (this.scope !== 'all') {
      if (this.autoProcesses.size) this.autoProcesses.clear();
      return;
    }
    this.autoTicking = true;
    try {
      let listed: SystemProcess[];
      try {
        listed = this.listProcessesOverride
          ? await this.listProcessesOverride()
          : await this.defaultListProcesses();
      } catch (error) {
        if (!this.autoWarned) {
          this.autoWarned = true;
          this.warn('列出系统进程失败，无法自动发现新进程', error);
        }
        return;
      }
      if (!this.started || this.stopping || this.scope !== 'all') return;
      const now = Date.now();
      const byPid = new Map<number, SystemProcess>();
      for (const proc of listed) {
        if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0) continue;
        byPid.set(proc.pid, proc);
      }
      const registered = new Set<number>();
      for (const record of this.processes.values()) {
        registered.add(record.pid);
        registered.add(record.targetPid);
      }
      for (const record of [...this.autoProcesses.values()]) {
        if (record.sending) continue;
        if (record.pending) {
          if (now >= record.nextRetryAt) await this.finishAutoProcess(record);
          continue;
        }
        const seen = byPid.get(record.pid);
        if (seen) {
          record.lastSeenAt = now;
          if (seen.name) record.name = seen.name;
          if (!record.tracked && now - record.firstSeenAt >= AUTO_PROCESS_MIN_AGE_MS) record.tracked = true;
          continue;
        }
        if (record.tracked) {
          await this.finishAutoProcess(record);
          continue;
        }
        record.done = true;
        this.autoProcesses.delete(record.pid);
      }
      for (const proc of byPid.values()) {
        if (this.autoProcesses.has(proc.pid)) continue;
        if (proc.pid === process.pid) continue;
        if (registered.has(proc.pid)) continue;
        if (this.helperPids.has(proc.pid)) continue;
        if (typeof proc.startedAt !== 'number' || !Number.isFinite(proc.startedAt) || proc.startedAt <= this.worldStartedAt) continue;
        this.autoProcesses.set(proc.pid, {
          pid: proc.pid,
          name: proc.name,
          processStartedAt: proc.startedAt,
          firstSeenAt: now,
          lastSeenAt: now,
          tracked: false,
          done: false,
          sending: false,
          nextRetryAt: 0,
        });
      }
    } finally {
      this.autoTicking = false;
    }
  }

  private buildAutoProcessPayload(record: AutoProcessRecord): ProcessPayload {
    const now = Date.now();
    const name = record.name;
    const headName = name || `PID ${record.pid}`;
    const text = `进程退出（自动发现）：进程 ${headName}（PID ${record.pid}）已退出（未登记），退出码未知（系统未返回），从发现到退出共 ${formatDuration(now - record.firstSeenAt)}。`;
    return {
      text,
      alreadyExited: false,
      meta: {
        pid: record.pid,
        targetPid: record.pid,
        exitCode: null,
        alreadyExited: false,
        elapsedMs: now - record.firstSeenAt,
        ...(name ? { name } : {}),
        autoDiscovered: true,
      },
    };
  }

  private async finishAutoProcess(record: AutoProcessRecord): Promise<void> {
    if (record.done || record.sending || this.stopping) return;
    record.sending = true;
    try {
      const payload = record.pending ?? this.buildAutoProcessPayload(record);
      const delivered = await this.pushEvent('process.exited', payload.text, payload.meta, 'process');
      if (!delivered) {
        record.pending = payload;
        record.nextRetryAt = Date.now() + Math.max(this.processPollMs, 2_000);
        return;
      }
      record.pending = undefined;
      record.done = true;
      if (this.autoProcesses.get(record.pid) === record) this.autoProcesses.delete(record.pid);
    } finally {
      record.sending = false;
    }
  }

  private async tickProcesses(): Promise<void> {
    if (!this.started || this.stopping || this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      for (const record of [...this.processes.values()]) {
        if (record.done || record.sending) continue;
        if (record.pending) {
          if (now >= record.nextRetryAt) await this.finishProcess(record, record.pending.alreadyExited);
          continue;
        }
        if (record.matchName && !record.resolved && !record.resolving && now >= record.nextResolveAt && isProcessAlive(record.pid)) {
          void this.resolveDescendant(record);
        }
        if (record.result) {
          if (!record.result.usable) {
            // 助手自己失败了（例如没权限打开句柄），不能当成进程已退出；继续轮询存活。
            record.helperDetail = record.result.detail;
            record.result = null;
          } else {
            // 壳进程先退出、但还没找到子进程时，先别急着报壳的退出；等按名字找完或宽限期结束。
            const waitingForChild = record.matchName && !record.resolved && now - record.startedAt < 10_000;
            if (!waitingForChild) {
              await this.finishProcess(record, false);
              continue;
            }
          }
        }
        if (isProcessAlive(record.targetPid)) {
          record.missingAt = null;
          continue;
        }
        if (record.missingAt === null) record.missingAt = now;
        // 有 matchName 且还没找到子进程时多等一会儿，避免壳先退出导致漏掉真正干活的进程。
        const grace = record.matchName && !record.resolved ? 10_000 : 1_500;
        if (now - record.missingAt >= grace) {
          await this.finishProcess(record, false);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private helperOutputPath(tag: string): string {
    const file = join(this.dataDir, `.${tag}-${randomBytes(6).toString('hex')}.txt`);
    this.helperFiles.add(file);
    return file;
  }

  /**
   * 启动一个只写结果文件的 PowerShell 助手。
   * 不用 stdio 管道：某些受限环境会拒绝 pipe spawn；写文件更稳，也不怕输出被截断。
   */
  private spawnPowerShellFile(script: string, outFile: string, onDone: (text: string) => void): ChildProcess | null {
    if (!WIN) return null;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    let child: ChildProcess;
    try {
      child = spawn('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded,
      ], { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      this.warn('无法启动 PowerShell 助手', error);
      this.helperFiles.delete(outFile);
      void rm(outFile, { force: true }).catch(() => undefined);
      return null;
    }
    this.helpers.add(child);
    if (typeof child.pid === 'number') this.helperPids.add(child.pid);
    child.on('error', (error) => {
      this.warn('PowerShell 助手出错', error);
      this.helpers.delete(child);
      if (typeof child.pid === 'number') this.helperPids.delete(child.pid);
    });
    child.on('close', () => {
      this.helpers.delete(child);
      if (typeof child.pid === 'number') this.helperPids.delete(child.pid);
      void (async () => {
        let text = '';
        try { text = await readFile(outFile, 'utf8'); } catch { /* 没有输出 */ }
        await rm(outFile, { force: true }).catch(() => undefined);
        this.helperFiles.delete(outFile);
        onDone(text.trim());
      })();
    });
    return child;
  }

  private spawnExitHelper(record: TrackedProcess): ChildProcess | null {
    if (!WIN || record.done || record.pending || this.stopping || !this.started) return null;
    const pid = record.targetPid;
    const outFile = this.helperOutputPath(`exit-${pid}`);
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      `$id=${pid}`,
      "$name=''",
      "$out='ERROR:没有拿到进程句柄'",
      "try {",
      "  $p=[System.Diagnostics.Process]::GetProcessById($id)",
      "  try { $name=[string]$p.ProcessName } catch { }",
      "  if ($p.HasExited) { $out='NAME:' + $name + [Environment]::NewLine + 'ALREADY' }",
      "  else {",
      "    try { $p.EnableRaisingEvents = $true } catch { }",
      "    $p.WaitForExit()",
      "    try { $c=$p.ExitCode } catch { $c=$null }",
      "    if ($null -eq $c) { $out='NAME:' + $name + [Environment]::NewLine + 'UNKNOWN' } else { $out='NAME:' + $name + [Environment]::NewLine + 'EXIT:' + $c }",
      "  }",
      "} catch { $out='ERROR:' + $_.Exception.Message }",
      "$utf8 = New-Object System.Text.UTF8Encoding($false)",
      `[System.IO.File]::WriteAllText(${psQuote(outFile)}, $out, $utf8)`,
    ].join('\n');
    let helper: ChildProcess | null = null;
    helper = this.spawnPowerShellFile(script, outFile, (text) => {
      if (record.done || record.pending || this.stopping || record.helper !== helper) return;
      const nameMatch = text.match(/NAME:(.*)/);
      const name = nameMatch?.[1]?.trim();
      // 改盯子进程时保留 CIM 查到的完整名字（如 node.exe），不要被 ProcessName（node）覆盖。
      if (name && (!record.resolved || record.targetPid === record.pid)) record.targetName = name;
      const exitMatch = text.match(/EXIT:(-?\d+)/);
      if (exitMatch) {
        record.result = { exitCode: Number(exitMatch[1]), alreadyExited: false, usable: true };
      } else if (/\bALREADY\b/.test(text)) {
        record.result = { exitCode: null, alreadyExited: true, usable: true, detail: '助手启动时进程已退出' };
      } else if (/\bUNKNOWN\b/.test(text)) {
        record.result = { exitCode: null, alreadyExited: false, usable: true, detail: '系统没有返回退出码' };
      } else {
        const error = text.match(/ERROR:(.*)/);
        record.result = { exitCode: null, alreadyExited: false, usable: false, detail: error?.[1]?.trim().slice(0, 300) };
      }
    });
    record.helperPath = outFile;
    return helper;
  }

  private async resolveDescendant(record: TrackedProcess): Promise<void> {
    if (!WIN || record.done || record.resolving || !record.matchName) return;
    if (!isProcessAlive(record.pid)) return;
    record.resolving = true;
    record.nextResolveAt = Date.now() + 5_000;
    try {
      const found = await this.findDescendant(record.pid, record.matchName);
      if (!found || record.done || this.stopping) return;
      if (found.pid === record.targetPid) {
        record.resolved = true;
        record.targetName = found.name;
        return;
      }
      // 改盯真正干活的子进程，换一个退出码助手。
      try { record.helper?.kill(); } catch { /* 已退出 */ }
      if (record.helperPath) {
        this.helperFiles.delete(record.helperPath);
        await rm(record.helperPath, { force: true }).catch(() => undefined);
      }
      // rm 也是 await 点：stop 可能恰好在这期间完成清理，不能再起新助手。
      if (record.done || this.stopping || !this.started) return;
      record.result = null;
      record.targetPid = found.pid;
      record.targetName = found.name;
      record.resolved = true;
      record.missingAt = null;
      record.helper = this.spawnExitHelper(record);
      this.info(`PID ${record.pid} 的子进程 ${found.name}（PID ${found.pid}）已接管监视`);
    } finally {
      record.resolving = false;
    }
  }

  private async findDescendant(rootPid: number, matchName: string): Promise<{ pid: number; name: string } | null> {
    const outFile = this.helperOutputPath('tree');
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      `$root=${rootPid}`,
      `$want=${psQuote(matchName)}`,
      "$result='NONE'",
      "$all=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name",
      "$rootP=$all | Where-Object { [int]$_.ProcessId -eq $root } | Select-Object -First 1",
      "if ($rootP) { $rn=[string]$rootP.Name; if ($rn -ieq $want -or $rn -like $want -or $rn -ieq ($want + '.exe')) { $result='DESC:' + $root + '|' + $rn } }",
      "if ($result -eq 'NONE') {",
      "  $children=@{}",
      "  foreach ($p in $all) { $key=[int]$p.ParentProcessId; if (-not $children.ContainsKey($key)) { $children[$key]=@() }; $children[$key] += $p }",
      "  $queue=[System.Collections.Generic.Queue[int]]::new(); $queue.Enqueue($root); $seen=@{}",
      "  :outer while ($queue.Count -gt 0) {",
      "    $cur=$queue.Dequeue(); if ($seen.ContainsKey($cur)) { continue }; $seen[$cur]=$true",
      "    if (-not $children.ContainsKey($cur)) { continue }",
      "    foreach ($child in $children[$cur]) {",
      "      $name=[string]$child.Name",
      "      if ($name -ieq $want -or $name -like $want -or $name -ieq ($want + '.exe')) { $result='DESC:' + [int]$child.ProcessId + '|' + $name; break outer }",
      "      $queue.Enqueue([int]$child.ProcessId)",
      "    }",
      "  }",
      "}",
      "$utf8 = New-Object System.Text.UTF8Encoding($false)",
      `[System.IO.File]::WriteAllText(${psQuote(outFile)}, $result, $utf8)`,
    ].join('\n');
    return new Promise((resolveFound) => {
      const child = this.spawnPowerShellFile(script, outFile, (text) => {
        const match = text.match(/DESC:(\d+)\|(.+)/);
        if (match) resolveFound({ pid: Number(match[1]), name: match[2].trim() });
        else resolveFound(null);
      });
      if (!child) resolveFound(null);
    });
  }

  private buildProcessPayload(record: TrackedProcess, alreadyExited: boolean): ProcessPayload {
    const now = Date.now();
    const result = record.result;
    const code = result?.exitCode ?? null;
    const wasAlready = alreadyExited || Boolean(result?.alreadyExited);
    const name = record.targetName;
    const label = record.label;
    const headName = label || name;
    const pidDetail = record.targetPid === record.pid
      ? `PID ${record.pid}`
      : `PID ${record.targetPid}，父进程 PID ${record.pid}`;
    const nameDetail = name && label && name !== label ? `，进程名 ${name}` : '';
    const head = headName ? `进程 ${headName}（${pidDetail}${nameDetail}）` : `进程 ${pidDetail}`;
    const codeText = code === null
      ? (wasAlready ? '退出码未知（登记前已退出）' : '退出码未知（系统未返回）')
      : `退出码 ${code}`;
    const text = wasAlready
      ? `${head}在登记前就已经退出，${codeText}。这是补偿通知（alreadyExited），不必再等。`
      : `${head}已退出，${codeText}，从登记到退出共 ${formatDuration(now - record.startedAt)}。`;
    const detail = result?.detail ?? record.helperDetail;
    return {
      text,
      alreadyExited: wasAlready,
      meta: {
        pid: record.pid,
        targetPid: record.targetPid,
        exitCode: code,
        alreadyExited: wasAlready,
        elapsedMs: now - record.startedAt,
        ...(name ? { name } : {}),
        ...(label ? { label } : {}),
        ...(name && label && name !== label ? { processName: name } : {}),
        ...(detail ? { detail } : {}),
      },
    };
  }

  private async finishProcess(record: TrackedProcess, alreadyExited: boolean): Promise<void> {
    if (record.done || this.stopping || record.sending) return;
    record.sending = true;
    try {
      const payload = record.pending ?? this.buildProcessPayload(record, alreadyExited);
      const delivered = await this.pushEvent('process.exited', payload.text, payload.meta, 'process');
      if (!delivered) {
        // 推送失败不丢事件：保留内容，下一拍再试；进程记录继续出现在 status 里。
        record.pending = payload;
        record.result = null;
        record.nextRetryAt = Date.now() + Math.max(this.processPollMs, 2_000);
        return;
      }
      record.pending = undefined;
      record.done = true;
      if (this.processes.get(record.pid) === record) this.processes.delete(record.pid);
      try { record.helper?.kill(); } catch { /* 已退出 */ }
      if (record.helperPath) {
        this.helperFiles.delete(record.helperPath);
        await rm(record.helperPath, { force: true }).catch(() => undefined);
      }
    } finally {
      record.sending = false;
    }
  }

  // ---- 事件、设置、持久化 -------------------------------------------------

  /** 送出去的事件按新到旧留档，给 WebUI 的最近事件表。 */
  private recentViews(limit?: number): CompletionWatchRecentEvent[] {
    let count = RECENT_EVENT_LIMIT;
    if (typeof limit === 'number' && Number.isFinite(limit)) {
      count = Math.min(RECENT_EVENT_LIMIT, Math.max(1, Math.trunc(limit)));
    }
    return this.recent.slice(0, count).map((event) => ({
      at: isoNow(this.timezone, new Date(event.at)),
      kind: event.kind,
      name: event.name,
      ...(event.path ? { path: event.path } : {}),
      ...(event.size !== undefined ? { size: event.size } : {}),
      ...(event.pid !== undefined ? { pid: event.pid } : {}),
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
    }));
  }

  /** 事件真送出去之后才记；推送失败重试时不重复计入。 */
  private recordRecent(type: string, meta: Record<string, unknown>): void {
    const at = Date.now();
    const added: RecentEvent[] = [];
    if (type === 'download.completed' || type === 'download.stalled') {
      const kind = type === 'download.completed' ? 'completed' as const : 'stalled' as const;
      const files = Array.isArray(meta.files) ? meta.files : [];
      for (const item of files) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const value = item as Record<string, unknown>;
        if (typeof value.path !== 'string') continue;
        added.push({
          at,
          kind,
          name: basename(value.path),
          path: value.path,
          ...(typeof value.size === 'number' && Number.isFinite(value.size) ? { size: value.size } : {}),
        });
      }
    } else if (type === 'process.exited') {
      const label = typeof meta.label === 'string' && meta.label ? meta.label : undefined;
      const name = typeof meta.name === 'string' && meta.name ? meta.name : undefined;
      const pid = typeof meta.pid === 'number' ? meta.pid : undefined;
      added.push({
        at,
        kind: 'process',
        name: label || name || (pid ? `PID ${pid}` : '进程'),
        ...(pid !== undefined ? { pid } : {}),
        exitCode: typeof meta.exitCode === 'number' ? meta.exitCode : null,
      });
    }
    if (!added.length) return;
    this.recent.unshift(...added);
    if (this.recent.length > RECENT_EVENT_LIMIT) this.recent.length = RECENT_EVENT_LIMIT;
  }

  private async pushEvent(type: string, text: string, meta: Record<string, unknown>, sender: string): Promise<boolean> {
    const host = this.host;
    if (!host || this.stopping) return false;
    try {
      await host.pushEvent({
        type,
        source: EVENT_SOURCE,
        senderKey: `${ID}.${sender}`,
        ts: isoNow(this.timezone),
        text: clampText(text, this.maxTextChars),
        meta,
      }, { trigger: 'flush' });
      this.recordRecent(type, meta);
      return true;
    } catch (error) {
      this.warn(`推送 ${type} 失败`, error);
      return false;
    }
  }

  private settingsPath(): string {
    return join(this.dataDir, 'settings.json');
  }

  private deliveredPath(): string {
    return join(this.dataDir, 'delivered.json');
  }

  private async loadSettings(): Promise<void> {
    let saved: Record<string, unknown> = {};
    try {
      saved = await readJsonObject(this.settingsPath());
    } catch (error) {
      this.warn('settings.json 读取失败，使用默认目录', error);
    }
    const savedDirs = Array.isArray(saved.dirs)
      ? saved.dirs.filter((dir): dir is string => typeof dir === 'string')
      : null;
    this.dirs = savedDirs ? uniqueDirs(savedDirs) : uniqueDirs(this.defaultDirs);
    if (!savedDirs) await this.saveSettings();
  }

  private async saveSettings(): Promise<void> {
    try {
      await writeAtomic(this.settingsPath(), JSON.stringify({ dirs: this.dirs, updatedAt: isoNow(this.timezone) }, null, 2) + '\n');
    } catch (error) {
      this.warn('settings.json 写入失败', error);
    }
  }

  private async loadDelivered(): Promise<void> {
    let saved: Record<string, unknown> = {};
    try {
      saved = await readJsonObject(this.deliveredPath());
    } catch (error) {
      this.warn('delivered.json 读取失败，按空记录处理', error);
    }
    const items = Array.isArray(saved.items) ? saved.items : [];
    const records: DeliveredRecord[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const value = item as Record<string, unknown>;
      if (typeof value.key !== 'string' || typeof value.path !== 'string') continue;
      if (typeof value.size !== 'number' || typeof value.mtime !== 'number') continue;
      const reportedAt = typeof value.reportedAt === 'number' ? value.reportedAt : Date.now();
      records.push({ key: value.key, path: value.path, size: value.size, mtime: value.mtime, reportedAt });
    }
    records.sort((a, b) => b.reportedAt - a.reportedAt);
    const unique: DeliveredRecord[] = [];
    const seenKeys = new Set<string>();
    for (const record of records) {
      if (seenKeys.has(record.key)) continue;
      seenKeys.add(record.key);
      unique.push(record);
      if (unique.length >= this.maxDelivered) break;
    }
    this.delivered = unique;
    this.deliveredKeys.clear();
    for (const record of this.delivered) {
      this.deliveredKeys.add(record.key);
      const pathKey = normalizePath(record.path);
      const previous = this.lastReportAt.get(pathKey) ?? 0;
      if (record.reportedAt > previous) this.lastReportAt.set(pathKey, record.reportedAt);
    }
  }

  private saveDeliveredSoon(): void {
    const payload = JSON.stringify({
      version: 1,
      updatedAt: isoNow(this.timezone),
      items: this.delivered,
    }, null, 2) + '\n';
    this.saveChain = this.saveChain
      .then(() => writeAtomic(this.deliveredPath(), payload))
      .catch((error) => this.warn('delivered.json 写入失败', error));
  }

  private addWatcher(dir: string): void {
    if (!this.fsWatchEnabled) return;
    const key = normalizePath(dir);
    if (this.watchers.has(key)) return;
    try {
      const watcher = watch(dir, { recursive: true }, () => this.scheduleScan());
      watcher.on('error', (error) => {
        if (!this.scanWarned.has(`watch:${key}`)) {
          this.scanWarned.add(`watch:${key}`);
          this.warn(`fs.watch 出错，已改为只靠定时扫描：${dir}`, error);
        }
        try { watcher.close(); } catch { /* 已关闭 */ }
        this.watchers.delete(key);
      });
      watcher.unref?.();
      this.watchers.set(key, watcher);
    } catch (error) {
      if (!this.scanWarned.has(`watch:${key}`)) {
        this.scanWarned.add(`watch:${key}`);
        this.warn(`fs.watch 无法监视 ${dir}，将只靠定时扫描`, error);
      }
    }
  }

  private warn(message: string, error?: unknown): void {
    this.debugLog?.('warn', message, error);
    try { this.host?.log.warn(message, error); } catch { /* 宿主日志失败不影响守望 */ }
  }

  private info(message: string): void {
    this.debugLog?.('info', message);
  }
}

// ---------------------------------------------------------------------------
// 定义
// ---------------------------------------------------------------------------

const definition: WorldDefinition<CompletionWatchConfig> = {
  id: ID,
  get label() { return '完成提醒'; },
  defaults: () => ({ ...DOWNLOAD_WATCH_DEFAULTS }),
  // ctx.cfg 是 worlds.completion-watch 的活引用：WebUI 改完下一拍就按新值跑。
  create: (ctx) => new CompletionWatchWorld(
    ctx.timezone,
    join(ctx.dataDir || ctx.botDir || ctx.repoRoot, ID),
    { cfg: ctx.cfg },
  ),
  describe,
};

export default definition;
export { ID, describe, definition };
