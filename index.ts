/**
 * 下载完成守望 World。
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
import type { ToolDef, World, WorldHost } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';

const ID = 'download-watch';
const EVENT_SOURCE = ID;

/** 临时文件后缀；带这些后缀的文件不判完成。 */
const TEMP_SUFFIXES = [
  '.crdownload', '.part', '.partial', '.download', '.opdownload', '.tmp', '.!qb', '.aria2',
] as const;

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

export interface DownloadWatchOptions {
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
  /** 测试用：初始监视目录。 */
  defaultDirs?: string[];
  /** 测试用：是否启动 HTTP 上报口，默认 true。 */
  http?: boolean;
  /** 测试用：是否创建 fs.watch，默认 true。 */
  fsWatch?: boolean;
  /** 测试用：日志。 */
  log?: (level: 'warn' | 'info', message: string, error?: unknown) => void;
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
  path: string;
  name: string;
  size: number;
  stuckMs: number;
}

interface ProcessResult {
  exitCode: number | null;
  alreadyExited: boolean;
  detail?: string;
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
  result: ProcessResult | null;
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
    WIN ? 'G:\\coopanion\\data\\tmp' : '/tmp',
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
    '默认监视用户下载目录、桌面和 G:\\coopanion\\data\\tmp。修改立即生效，不需要重启。',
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
  description: '列出当前正在下载/刚落盘但还没稳定判定完成的文件，含完整路径、大小和已持续时长。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  tags: ['read', 'snapshot'],
  handler: async () => '',
};

const TOOL_PROCESS: ToolDef = {
  name: 'watch_process',
  description: [
    '登记一个进程 PID 给下载守望。进程一退出就立刻推送 process.exited（退出码 + 运行时长）。',
    '适合 Start-Process 起的构建、pnpm install、解压、模拟器/游戏。',
    '如果 PID 只是 cmd.exe / powershell 之类的壳，可传 matchName（如 "node.exe"）让扩展改盯它下面真正干活的子进程。',
    '进程在登记前就已退出时，会立即推一条带 alreadyExited 的通知。',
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

const DESCRIBE_TOOLS = [TOOL_DIRS, TOOL_STATUS, TOOL_PROCESS, TOOL_PROCESS_STATUS].map((tool) => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
  tags: tool.tags,
  summary: {
    'download_watch_dirs': '查看、添加或移除下载守望的监视目录。',
    'download_watch_status': '查看正在下载、尚未判定完成的文件。',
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

export class DownloadWatchWorld implements World {
  readonly id = ID;

  private readonly timezone: string;
  private readonly dataDir: string;
  private readonly stableMs: number;
  private readonly scanIntervalMs: number;
  private readonly stallMs: number;
  private readonly depth: number;
  private readonly maxDelivered: number;
  private readonly pathRateLimitMs: number;
  private readonly maxTextChars: number;
  private readonly batchWindowMs: number;
  private readonly processPollMs: number;
  private readonly defaultDirs: string[];
  private readonly httpEnabled: boolean;
  private readonly fsWatchEnabled: boolean;
  private readonly debugLog: DownloadWatchOptions['log'];

  private host: WorldHost | null = null;
  private dirs: string[] = [];
  private readonly watchers = new Map<string, FSWatcher>();
  private entries = new Map<string, TrackedFile>();
  private delivered: DeliveredRecord[] = [];
  private readonly deliveredKeys = new Set<string>();
  private readonly lastReportAt = new Map<string, number>();
  private readonly stalledKeys = new Set<string>();
  private readonly vanishedTemps = new Map<string, number>();
  private readonly scanWarned = new Set<string>();
  private pendingCompletions: Completion[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private scanTimer: ReturnType<typeof setInterval> | undefined;
  private processTimer: ReturnType<typeof setInterval> | undefined;
  private scanDebounce: ReturnType<typeof setTimeout> | undefined;
  private scanning: Promise<void> | undefined;
  private scanQueued = false;
  private server: Server | null = null;
  private token = '';
  private processes = new Map<number, TrackedProcess>();
  private helpers = new Set<ChildProcess>();
  private readonly helperFiles = new Set<string>();
  private saveChain: Promise<void> = Promise.resolve();
  private started = false;
  private stopping = false;

  constructor(timezone: string, dataDir: string, options: DownloadWatchOptions = {}) {
    this.timezone = timezone || 'Asia/Shanghai';
    this.dataDir = dataDir;
    this.stableMs = options.stableMs ?? DEFAULT_STABLE_MS;
    this.scanIntervalMs = options.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS;
    this.stallMs = options.stallMs ?? DEFAULT_STALL_MS;
    this.depth = options.depth ?? DEFAULT_DEPTH;
    this.maxDelivered = options.maxDelivered ?? DEFAULT_MAX_DELIVERED;
    this.pathRateLimitMs = options.pathRateLimitMs ?? DEFAULT_PATH_RATE_LIMIT_MS;
    this.maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
    this.batchWindowMs = options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
    this.processPollMs = options.processPollMs ?? DEFAULT_PROCESS_POLL_MS;
    this.defaultDirs = options.defaultDirs ?? defaultDirectories();
    this.httpEnabled = options.http !== false;
    this.fsWatchEnabled = options.fsWatch !== false;
    this.debugLog = options.log;
  }

  // ---- 生命周期 -----------------------------------------------------------

  async start(host: WorldHost): Promise<void> {
    if (this.started) return;
    this.host = host;
    this.stopping = false;
    this.started = true;
    try {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      await this.loadSettings();
      await this.loadDelivered();
      if (this.httpEnabled) await this.startHttp();
      for (const dir of this.dirs) this.addWatcher(dir);
      // 第一次扫描只建立基线，不把监视目录里原本就有的文件当成新下载。
      await this.scanAll(true, this.dirs);
      this.scanTimer = setInterval(() => { this.requestScan(); }, this.scanIntervalMs);
      this.scanTimer.unref?.();
      this.processTimer = setInterval(() => { void this.tickProcesses(); }, this.processPollMs);
      this.processTimer.unref?.();
    } catch (error) {
      host.log.warn('下载守望启动失败，正在清理', error);
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.stopping = true;
    this.started = false;
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.processTimer) clearInterval(this.processTimer);
    if (this.scanDebounce) clearTimeout(this.scanDebounce);
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.scanTimer = undefined;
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
    this.scanWarned.clear();
    this.lastReportAt.clear();
    this.deliveredKeys.clear();
    this.delivered = [];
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

    const raw = typeof args.path === 'string' ? args.path.trim() : '';
    if (!raw) return 'add/remove 需要提供 path（目录绝对路径）。';
    const full = resolve(raw);
    if (action === 'add') {
      if (this.dirs.some((dir) => normalizePath(dir) === normalizePath(full))) {
        return `${full} 已经在监视列表里了。`;
      }
      try {
        const info = await stat(full);
        if (!info.isDirectory()) return `${full} 不是目录。`;
      } catch {
        return `${full} 不存在或不可访问。`;
      }
      this.dirs = uniqueDirs([...this.dirs, full]);
      await this.saveSettings();
      this.addWatcher(full);
      await this.scanAll(true, [full]);
      return `已添加监视目录：${full}。立即生效。`;
    }

    const index = this.dirs.findIndex((dir) => normalizePath(dir) === normalizePath(full));
    if (index < 0) return `${full} 不在监视列表里。`;
    this.dirs.splice(index, 1);
    const watcher = this.watchers.get(normalizePath(full));
    if (watcher) {
      try { watcher.close(); } catch { /* 已关闭 */ }
      this.watchers.delete(normalizePath(full));
    }
    for (const file of [...this.entries.keys()]) {
      if (within(full, file)) this.entries.delete(file);
    }
    await this.saveSettings();
    return `已移除监视目录：${full}。立即生效。`;
  }

  private async toolStatus(): Promise<string> {
    const now = Date.now();
    const active = [...this.entries.values()]
      .filter((entry) => !entry.reported && (entry.temp || !entry.baseline))
      .sort((a, b) => b.firstSeen - a.firstSeen)
      .slice(0, 100);
    if (!active.length) {
      return this.dirs.length
        ? `当前没有正在下载的文件。监视目录：${this.dirs.join('、')}`
        : '当前没有监视目录，也没有正在下载的文件。';
    }
    const lines = active.map((entry, index) => {
      const temp = entry.temp ? '，临时文件' : '';
      return `${index + 1}. ${entry.path}（${formatSize(entry.size)}，已持续 ${formatDuration(now - entry.firstSeen)}${temp}）`;
    });
    return [`当前有 ${active.length} 个正在下载/待判定的文件：`, ...lines].join('\n');
  }

  private async toolWatchProcess(args: Record<string, unknown>): Promise<string> {
    const pid = typeof args.pid === 'number' ? Math.trunc(args.pid) : Number(args.pid);
    if (!Number.isInteger(pid) || pid <= 0) return 'pid 必须是正整数。';
    const label = typeof args.label === 'string' && args.label.trim()
      ? args.label.trim().slice(0, 120)
      : `PID ${pid}`;
    const matchName = typeof args.matchName === 'string' && args.matchName.trim()
      ? args.matchName.trim().slice(0, 120)
      : undefined;

    const existing = this.processes.get(pid);
    if (existing) {
      return `PID ${pid} 已经在监视中（${existing.label}），退出时会通知。`;
    }

    if (!isProcessAlive(pid)) {
      const record: TrackedProcess = {
        pid, targetPid: pid, label, matchName, startedAt: Date.now(),
        helper: null, result: { exitCode: null, alreadyExited: true, detail: '登记时进程已不存在' },
        missingAt: null, done: false, resolving: false, resolved: false, nextResolveAt: 0,
      };
      await this.finishProcess(record, true);
      return `PID ${pid}（${label}）在登记前就已经退出，已立即推送 process.exited；退出码未知。`;
    }

    const record: TrackedProcess = {
      pid, targetPid: pid, label, matchName, startedAt: Date.now(),
      helper: null, result: null, missingAt: null, done: false,
      resolving: false, resolved: false, nextResolveAt: 0,
    };
    this.processes.set(pid, record);
    record.helper = this.spawnExitHelper(record);
    if (matchName) {
      void this.resolveDescendant(record);
      return `已登记监视 PID ${pid}（${label}），会尝试改盯名为 ${matchName} 的子进程；退出后立即推送 process.exited。`;
    }
    return `已登记监视 PID ${pid}（${label}）。退出后立即推送 process.exited。`;
  }

  private async toolProcessStatus(): Promise<string> {
    if (!this.processes.size) return '当前没有在监视的进程。';
    const now = Date.now();
    const lines = [...this.processes.values()].map((record) => {
      const target = record.targetPid === record.pid
        ? `PID ${record.pid}`
        : `PID ${record.pid} 的子进程 ${record.targetName ?? record.targetPid}（PID ${record.targetPid}）`;
      const suffix = record.matchName && !record.resolved ? `，正在按名字 ${record.matchName} 找子进程` : '';
      return `- ${record.label}：${target}，已等待 ${formatDuration(now - record.startedAt)}${suffix}`;
    });
    return [`当前监视 ${this.processes.size} 个进程：`, ...lines].join('\n');
  }

  // ---- 目录扫描 -----------------------------------------------------------

  private requestScan(): void {
    if (!this.started || this.stopping) return;
    if (this.scanning) {
      this.scanQueued = true;
      return;
    }
    this.scanning = this.scanAll(false, this.dirs)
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
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.')) continue;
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

  private applyScan(files: FileInfo[], roots: readonly string[], now: number, baseline: boolean): void {
    const inRoots = (file: string) => roots.some((root) => within(root, file));

    // 保留不在本次扫描范围内的条目（添加目录时只扫新目录）。
    const next = new Map<string, TrackedFile>();
    for (const [path, entry] of this.entries) {
      if (!inRoots(path)) next.set(path, entry);
    }

    const seen = new Set<string>();
    const changed = new Set<string>();
    for (const info of files) {
      if (!inRoots(info.path)) continue;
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
      if (!inRoots(path) || seen.has(path)) continue;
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
      if (entry.temp) {
        if (!entry.baseline && now - entry.lastChange >= this.stallMs) {
          const key = `${normalizePath(entry.path)}|${entry.size}|${Math.round(entry.mtimeMs)}`;
          if (!this.stalledKeys.has(key)) {
            this.stalledKeys.add(key);
            stalled.push({
              path: entry.path,
              name: entry.path.slice(entry.path.lastIndexOf(sep) + 1),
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
      name: basename(entry.path),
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
    const now = Date.now();
    const accepted: Completion[] = [];
    for (const completion of batch) {
      if (this.isDelivered(completion)) continue;
      const pathKey = normalizePath(completion.path);
      const last = this.lastReportAt.get(pathKey);
      if (last !== undefined && now - last < this.pathRateLimitMs) continue;
      accepted.push(completion);
    }
    if (!accepted.length) return;
    accepted.sort((a, b) => b.finishedAt - a.finishedAt);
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
    for (const completion of accepted) {
      this.markDelivered(completion);
      this.markReported(completion.path);
    }
    this.saveDeliveredSoon();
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

  private isDelivered(completion: Completion): boolean {
    return this.deliveredKeys.has(this.deliveryKey(completion.path, completion.size, completion.mtimeMs));
  }

  private deliveryKey(path: string, size: number, mtimeMs: number): string {
    return `${normalizePath(path)}|${size}|${Math.round(mtimeMs)}`;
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
    const shown = files.slice(0, 20);
    const lines = shown.map((file, index) => `${index + 1}. ${file.name}（${file.path}），已下 ${formatSize(file.size)}，卡住 ${formatDuration(file.stuckMs)}`);
    const tail = files.length > shown.length ? `……等 ${files.length} 个` : '';
    const text = [
      files.length === 1 ? '下载疑似卡住：' : `有 ${files.length} 个下载疑似卡住：`,
      ...lines,
      ...(tail ? [tail] : []),
      '如果这是你启动的下载，请检查网络或下载器，不要继续干等。',
    ].join('\n');
    await this.pushEvent('download.stalled', clampText(text, this.maxTextChars), {
      files: files.map((file) => ({ path: file.path, size: file.size, stuckMs: file.stuckMs })),
      count: files.length,
    }, 'download');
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
    const reply = (status: number, body: Record<string, unknown>) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'POST' || url.pathname !== '/v1/report') {
        reply(404, { error: 'not found' });
        return;
      }
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const expected = Buffer.from(`Bearer ${this.token}`);
      const received = Buffer.from(auth);
      if (!this.token || received.length !== expected.length || !timingSafeEqual(received, expected)) {
        reply(401, { error: 'unauthorized' });
        return;
      }

      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body, 'utf8') > HTTP_BODY_LIMIT) {
          reply(413, { error: 'body too large' });
          req.destroy();
          return;
        }
      }
      let parsed: unknown;
      try { parsed = JSON.parse(body); }
      catch { reply(400, { error: 'invalid json' }); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reply(400, { error: 'invalid body' });
        return;
      }
      const input = parsed as Record<string, unknown>;
      if (typeof input.path !== 'string' || !input.path.trim() || input.path.length > 4_096 || !isAbsolute(input.path)) {
        reply(400, { error: 'path must be an absolute file path' });
        return;
      }
      const path = resolve(input.path.trim());
      let info;
      try {
        info = await stat(path);
      } catch {
        reply(400, { error: 'file not found' });
        return;
      }
      if (!info.isFile()) {
        reply(400, { error: 'not a file' });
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
      if (startedAt > Date.now()) startedAt = Date.now();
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
      if (this.isDelivered(completion)) {
        reply(202, { accepted: true, duplicate: true });
        return;
      }
      const pathKey = normalizePath(path);
      const last = this.lastReportAt.get(pathKey);
      if (last !== undefined && Date.now() - last < this.pathRateLimitMs) {
        reply(202, { accepted: true, duplicate: true, reason: 'path rate limited' });
        return;
      }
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
        reply(503, { error: 'event delivery failed' });
        return;
      }
      this.markDelivered(completion);
      this.markReported(path);
      this.saveDeliveredSoon();
      reply(202, { accepted: true, delivered: true });
    } catch (error) {
      this.warn('HTTP 上报处理失败', error);
      reply(500, { error: 'internal error' });
    }
  }

  // ---- 进程监视 -----------------------------------------------------------

  private async tickProcesses(): Promise<void> {
    if (!this.started || this.stopping) return;
    const now = Date.now();
    for (const record of [...this.processes.values()]) {
      if (record.done) continue;
      if (record.matchName && !record.resolved && !record.resolving && now >= record.nextResolveAt && isProcessAlive(record.pid)) {
        void this.resolveDescendant(record);
      }
      if (record.result) {
        // 壳进程先退出、但还没找到子进程时，先别急着报壳的退出；等按名字找完或宽限期结束。
        const waitingForChild = record.matchName && !record.resolved && now - record.startedAt < 10_000;
        if (!waitingForChild) {
          await this.finishProcess(record, false);
          continue;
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
    child.on('error', (error) => {
      this.warn('PowerShell 助手出错', error);
      this.helpers.delete(child);
    });
    child.on('close', () => {
      this.helpers.delete(child);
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
    if (!WIN) return null;
    const pid = record.targetPid;
    const outFile = this.helperOutputPath(`exit-${pid}`);
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      `$id=${pid}`,
      "$out='UNKNOWN'",
      "try {",
      "  $p=[System.Diagnostics.Process]::GetProcessById($id)",
      "  if ($p.HasExited) { $out='ALREADY' }",
      "  else {",
      "    try { $p.EnableRaisingEvents = $true } catch { }",
      "    $p.WaitForExit()",
      "    try { $c=$p.ExitCode } catch { $c=$null }",
      "    if ($null -eq $c) { $out='UNKNOWN' } else { $out='EXIT:' + $c }",
      "  }",
      "} catch { $out='ERROR:' + $_.Exception.Message }",
      "$utf8 = New-Object System.Text.UTF8Encoding($false)",
      `[System.IO.File]::WriteAllText(${psQuote(outFile)}, $out, $utf8)`,
    ].join('\n');
    let helper: ChildProcess | null = null;
    helper = this.spawnPowerShellFile(script, outFile, (text) => {
      if (record.done || this.stopping || record.helper !== helper) return;
      const exitMatch = text.match(/EXIT:(-?\d+)/);
      if (exitMatch) {
        record.result = { exitCode: Number(exitMatch[1]), alreadyExited: false };
      } else if (text.includes('ALREADY')) {
        record.result = { exitCode: null, alreadyExited: true, detail: '助手启动时进程已退出' };
      } else {
        const error = text.match(/ERROR:(.*)/);
        record.result = { exitCode: null, alreadyExited: false, detail: error?.[1]?.trim().slice(0, 300) };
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

  private async finishProcess(record: TrackedProcess, alreadyExited: boolean): Promise<void> {
    if (record.done || this.stopping) return;
    record.done = true;
    this.processes.delete(record.pid);
    try { record.helper?.kill(); } catch { /* 已退出 */ }
    if (record.helperPath) {
      this.helperFiles.delete(record.helperPath);
      await rm(record.helperPath, { force: true }).catch(() => undefined);
    }
    const now = Date.now();
    const result = record.result;
    const code = result?.exitCode ?? null;
    const wasAlready = alreadyExited || Boolean(result?.alreadyExited);
    const label = record.label || record.targetName || `PID ${record.pid}`;
    const target = record.targetPid === record.pid
      ? `PID ${record.pid}`
      : `${record.targetName ?? '子进程'}（PID ${record.targetPid}，父进程 PID ${record.pid}）`;
    const codeText = code === null ? '退出码未知（进程在登记前已退出，或系统未返回退出码）' : `退出码 ${code}`;
    const text = wasAlready
      ? `进程 ${label}（${target}）在登记前就已经退出，${codeText}。这是补偿通知（alreadyExited），不必再等。`
      : `进程 ${label}（${target}）已退出，${codeText}，从登记到退出共 ${formatDuration(now - record.startedAt)}。`;
    await this.pushEvent('process.exited', text, {
      pid: record.pid,
      targetPid: record.targetPid,
      name: record.targetName ?? record.label,
      label: record.label,
      exitCode: code,
      alreadyExited: wasAlready,
      elapsedMs: now - record.startedAt,
      ...(result?.detail ? { detail: result.detail } : {}),
    }, 'process');
  }

  // ---- 事件、设置、持久化 -------------------------------------------------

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

const definition: WorldDefinition<WorldSection> = {
  id: ID,
  get label() { return '下载完成守望'; },
  defaults: () => ({ enabled: false }),
  // 和其他 World 一样，在公共 dataDir 下用世界 id 开自己的子目录，避免文件互相覆盖。
  create: (ctx) => new DownloadWatchWorld(ctx.timezone, join(ctx.dataDir || ctx.botDir || ctx.repoRoot, ID)),
  describe,
};

export default definition;
export { ID, describe, definition };
