/**
 * 完成提醒的设置面板。
 *
 * 状态卡、参数表单、监视目录和最近事件都走 WebUiPanelContext：
 * 参数写回 config（框架负责校验/热更新/持久化），目录增删走 invoke。
 * 只 import client-panel.ts 的类型，不 import 框架运行时代码。
 */
import type { WebUiClientBundle, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import './style.css';

interface RecentEventView {
  at: string;
  kind: 'completed' | 'stalled' | 'process';
  name: string;
  path?: string;
  size?: number;
  pid?: number;
  exitCode?: number | null;
}

interface StatusPayload {
  dirs: string[];
  scope: 'own' | 'all';
  trackedFiles: number;
  recentEvents: RecentEventView[];
  watching: Array<{ pid: number; label: string; since: string }>;
  lastEventAt: string | null;
  started: boolean;
}

interface SettingsPayload {
  scope: 'own' | 'all';
  stableMs: number;
  scanIntervalMs: number;
  batchWindowMs: number;
  stalledAfterMs: number;
  maxTrackedFiles: number;
}

interface FieldSpec {
  key: keyof SettingsPayload;
  /** config 组里声明的完整点分路径。 */
  path: string;
  label: string;
  hint: string;
  unit: string;
  min: number;
  max: number;
}

interface Copy {
  statusTitle: string;
  statusDesc: string;
  dirsStat: string;
  filesStat: string;
  lastStat: string;
  procStat: string;
  scopeStat: string;
  scopeOwnShort: string;
  scopeAllShort: string;
  scope: string;
  scopeOwn: string;
  scopeAll: string;
  scopeOwnHint: string;
  scopeAllHint: string;
  inactive: string;
  formTitle: string;
  formDesc: string;
  save: string;
  saved: string;
  invalid: (label: string) => string;
  saveFailed: (message: string) => string;
  loadFailed: (message: string) => string;
  dirsTitle: string;
  dirsDesc: string;
  addDir: string;
  remove: string;
  added: string;
  removed: string;
  noDirs: string;
  confirmRemove: string;
  pickDir: string;
  actionFailed: (message: string) => string;
  refreshFailed: (message: string) => string;
  eventsTitle: string;
  eventsDesc: string;
  eventHeads: string[];
  noEvents: string;
  kinds: Record<RecentEventView['kind'], string>;
  stable: string;
  stableHint: string;
  scan: string;
  scanHint: string;
  batch: string;
  batchHint: string;
  stalled: string;
  stalledHint: string;
  maxFiles: string;
  maxFilesHint: string;
}

const COPY: { zh: Copy; en: Copy } = {
  zh: {
    statusTitle: '守望状态',
    statusDesc: '这一台机器上正在盯的目录、文件和进程。',
    dirsStat: '监视目录',
    filesStat: '跟踪文件',
    lastStat: '最近一次事件',
    procStat: '监视进程',
    scopeStat: '监听范围',
    scopeOwnShort: '只监听自己布置的任务',
    scopeAllShort: '监听所有任务（含新进程）',
    scope: '监听范围',
    scopeOwn: '只监听自己布置的任务',
    scopeAll: '监听所有任务',
    scopeOwnHint: '只报你用 watch_process / watch_file 登记的、以及助手加进来的监视目录里的文件。',
    scopeAllHint: '所有监视目录里的新下载，以及机器上新出现的进程（短命进程不报）。',
    inactive: '下载守望当前未启动，下面显示的是上次留下的目录设置。',
    formTitle: '判定参数',
    formDesc: '保存后立即生效，不需要重启；数值单位是毫秒（去重表上限是条数）。',
    save: '保存参数',
    saved: '已保存，立即生效。',
    invalid: (label) => `${label} 需要一个数字。`,
    saveFailed: (message) => `保存失败：${message}`,
    loadFailed: (message) => `读取当前参数失败：${message}`,
    dirsTitle: '监视目录',
    dirsDesc: '新增目录会先扫一遍现状，不会把已有文件当成新下载上报。',
    addDir: '添加目录',
    remove: '移除',
    added: '已添加目录，立即生效。',
    removed: '已移除目录。',
    noDirs: '还没有监视目录。',
    confirmRemove: '移除这个监视目录？已经上报过的记录不会删除。',
    pickDir: '选择要监视的下载目录',
    actionFailed: (message) => `操作失败：${message}`,
    refreshFailed: (message) => `刷新失败：${message}`,
    eventsTitle: '最近事件',
    eventsDesc: '最近 50 条已送出的完成 / 卡住 / 进程退出事件，每 5 秒刷新。',
    eventHeads: ['时间', '类型', '文件 / 进程', '大小'],
    noEvents: '还没有事件。',
    kinds: { completed: '完成', stalled: '卡住', process: '进程退出' },
    stable: '稳定判定时长',
    stableHint: '文件大小和修改时间连续这么久不变才算完成。',
    scan: '扫描间隔',
    scanHint: '全量扫描目录的周期；fs.watch 事件会另外触发即时扫描。',
    batch: '合批窗口',
    batchHint: '同一批完成的文件合并成一条事件，最多等这么久。',
    stalled: '卡住判定时长',
    stalledHint: '临时文件多久没有变化就报 download.stalled。',
    maxFiles: '去重表上限',
    maxFilesHint: 'delivered.json 最多保留多少条完成记录，超出丢最旧。',
  },
  en: {
    statusTitle: 'Watch status',
    statusDesc: 'Folders, files and processes watched on this machine.',
    dirsStat: 'Folders',
    filesStat: 'Tracked files',
    lastStat: 'Last event',
    procStat: 'Processes',
    scopeStat: 'Watch scope',
    scopeOwnShort: 'Own tasks only',
    scopeAllShort: 'All tasks (incl. new processes)',
    scope: 'Watch scope',
    scopeOwn: 'Only tasks I set up',
    scopeAll: 'All tasks',
    scopeOwnHint: 'Only files from folders added by the assistant and processes/files registered with watch_process / watch_file are reported.',
    scopeAllHint: 'New downloads in all watched folders and newly appeared processes on this machine (short-lived processes are ignored).',
    inactive: 'The watch is not running; the folder list below is the last saved setting.',
    formTitle: 'Detection settings',
    formDesc: 'Changes apply immediately without a restart. Times are milliseconds; the delivery log size is a count.',
    save: 'Save settings',
    saved: 'Saved and applied.',
    invalid: (label) => `${label} needs a number.`,
    saveFailed: (message) => `Could not save: ${message}`,
    loadFailed: (message) => `Could not load the current settings: ${message}`,
    dirsTitle: 'Watched folders',
    dirsDesc: 'A new folder is baselined first, so existing files are not reported as new downloads.',
    addDir: 'Add folder',
    remove: 'Remove',
    added: 'Folder added and applied.',
    removed: 'Folder removed.',
    noDirs: 'No watched folders yet.',
    confirmRemove: 'Remove this watched folder? Delivered records are kept.',
    pickDir: 'Pick a download folder to watch',
    actionFailed: (message) => `Action failed: ${message}`,
    refreshFailed: (message) => `Could not refresh: ${message}`,
    eventsTitle: 'Recent events',
    eventsDesc: 'The last 50 delivered completion / stall / process-exit events, refreshed every 5 seconds.',
    eventHeads: ['Time', 'Type', 'File / process', 'Size'],
    noEvents: 'No events yet.',
    kinds: { completed: 'Completed', stalled: 'Stalled', process: 'Process exit' },
    stable: 'Stable for',
    stableHint: 'Size and mtime must stay unchanged this long before a download counts as complete.',
    scan: 'Scan interval',
    scanHint: 'How often folders are fully rescanned; fs.watch events trigger extra scans.',
    batch: 'Batch window',
    batchHint: 'Completions found together are merged into one event within this window.',
    stalled: 'Stalled after',
    stalledHint: 'How long a temporary file may stay unchanged before download.stalled is raised.',
    maxFiles: 'Delivery log size',
    maxFilesHint: 'How many delivered records delivered.json keeps; the oldest are dropped.',
  },
};

/** `zh`、`zh-Hant` 都走中文；其余语言走英文。 */
function uiLanguage(language: string): 'zh' | 'en' {
  return language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function fieldSpecs(zh: boolean): FieldSpec[] {
  const copy = COPY[zh ? 'zh' : 'en'];
  const prefix = 'worlds.completion-watch.';
  return [
    { key: 'stableMs', path: `${prefix}stableMs`, label: copy.stable, hint: copy.stableHint, unit: 'ms', min: 100, max: 600_000 },
    { key: 'scanIntervalMs', path: `${prefix}scanIntervalMs`, label: copy.scan, hint: copy.scanHint, unit: 'ms', min: 200, max: 600_000 },
    { key: 'batchWindowMs', path: `${prefix}batchWindowMs`, label: copy.batch, hint: copy.batchHint, unit: 'ms', min: 50, max: 60_000 },
    { key: 'stalledAfterMs', path: `${prefix}stalledAfterMs`, label: copy.stalled, hint: copy.stalledHint, unit: 'ms', min: 1_000, max: 86_400_000 },
    { key: 'maxTrackedFiles', path: `${prefix}maxTrackedFiles`, label: copy.maxFiles, hint: copy.maxFilesHint, unit: zh ? '条' : '', min: 10, max: 100_000 },
  ];
}

/** 服务端把异常串成 `Error: ...`；面板里只留可读的那部分。 */
function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error:\s*/, '');
}

function formatSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function mount(ctx: WebUiPanelContext): Promise<void> {
  const zh = uiLanguage(ctx.language) === 'zh';
  const copy = COPY[zh ? 'zh' : 'en'];
  const h = ctx.ui.h;

  const wrap = h('div', 'dw-panel');
  ctx.root.append(wrap);

  // ---- 状态卡 -------------------------------------------------------------
  const statusSheet = ctx.ui.sheet({ title: copy.statusTitle, desc: copy.statusDesc });
  const stats = ctx.ui.statgrid();
  const statusNote = ctx.ui.msgline();
  statusSheet.body.append(stats, statusNote);
  wrap.append(statusSheet.el);

  // ---- 参数表单 -----------------------------------------------------------
  const formSheet = ctx.ui.sheet({ title: copy.formTitle, desc: copy.formDesc });
  const form = h('div', 'dw-form');
  let selectedScope: 'own' | 'all' = 'own';
  const scopeRow = h('div', 'dw-field dw-scope');
  const scopeHead = h('span', 'dw-field__head');
  scopeHead.append(h('span', 'dw-field__label', copy.scope));
  const scopeHint = h('span', 'dw-field__hint');
  const updateScopeHint = (): void => {
    scopeHint.textContent = selectedScope === 'own' ? copy.scopeOwnHint : copy.scopeAllHint;
  };
  updateScopeHint();
  const scopeControl = ctx.ui.segmented(
    [
      { value: 'own', label: copy.scopeOwn },
      { value: 'all', label: copy.scopeAll },
    ],
    {
      value: 'own',
      onSelect: (value) => {
        selectedScope = value === 'all' ? 'all' : 'own';
        updateScopeHint();
      },
    },
  );
  scopeHead.append(scopeControl.el);
  scopeRow.append(scopeHead, scopeHint);
  form.append(scopeRow);
  const inputs = new Map<keyof SettingsPayload, HTMLInputElement>();
  for (const field of fieldSpecs(zh)) {
    const row = h('label', 'dw-field');
    const input = ctx.ui.input({ type: 'number' });
    input.min = String(field.min);
    input.max = String(field.max);
    input.step = '1';
    input.setAttribute('aria-label', field.label);
    const head = h('span', 'dw-field__head');
    head.append(h('span', 'dw-field__label', field.label), input, h('span', 'dw-field__unit', field.unit));
    row.append(head, h('span', 'dw-field__hint', field.hint));
    form.append(row);
    inputs.set(field.key, input);
  }
  const saveBar = ctx.ui.actions();
  const saveButton = ctx.ui.button(copy.save, { variant: 'primary' });
  saveBar.append(saveButton);
  const saveNote = ctx.ui.msgline();
  formSheet.body.append(form, saveBar, saveNote);
  wrap.append(formSheet.el);

  // ---- 目录 ---------------------------------------------------------------
  const dirSheet = ctx.ui.sheet({ title: copy.dirsTitle, desc: copy.dirsDesc });
  const dirList = h('div', 'dw-dirs');
  const dirBar = ctx.ui.actions();
  const addButton = ctx.ui.button(copy.addDir);
  dirBar.append(addButton);
  const dirNote = ctx.ui.msgline();
  dirSheet.body.append(dirList, dirBar, dirNote);
  wrap.append(dirSheet.el);

  // ---- 最近事件 -----------------------------------------------------------
  const eventSheet = ctx.ui.sheet({ title: copy.eventsTitle, desc: copy.eventsDesc });
  const table = ctx.ui.table({ head: copy.eventHeads, maxHeight: '320px' });
  eventSheet.body.append(table.el);
  wrap.append(eventSheet.el);

  let requestSeq = 0;

  const renderStats = (status: StatusPayload): void => {
    const items = [
      { k: copy.scopeStat, v: status.scope === 'all' ? copy.scopeAllShort : copy.scopeOwnShort },
      { k: copy.dirsStat, v: status.dirs.length },
      { k: copy.filesStat, v: status.trackedFiles },
      { k: copy.lastStat, v: status.lastEventAt ? ctx.ui.fmt.clock(status.lastEventAt) : '—' },
      { k: copy.procStat, v: status.watching.length },
    ];
    stats.replaceChildren(...items.map((item) => ctx.ui.stat(item)));
  };

  const renderDirs = (status: StatusPayload): void => {
    if (!status.dirs.length) {
      dirList.replaceChildren(ctx.ui.placeholder(copy.noDirs));
      return;
    }
    dirList.replaceChildren(...status.dirs.map((dir) => {
      const row = h('div', 'dw-dir');
      const path = h('span', 'dw-dir__path', dir);
      path.title = dir;
      const remove = ctx.ui.button(copy.remove, {
        size: 'sm',
        variant: 'danger',
        onClick: () => { void removeDir(dir); },
      });
      row.append(path, remove);
      return row;
    }));
  };

  const renderEvents = (status: StatusPayload): void => {
    table.clear(copy.noEvents);
    for (const event of status.recentEvents ?? []) {
      const kind = copy.kinds[event.kind] ?? event.kind;
      const name = h('span', 'dw-event__name', event.name);
      if (event.path) name.title = event.path;
      const when = h('span', 'dw-mono', ctx.ui.fmt.clock(event.at));
      const size = event.kind === 'process' && event.exitCode !== undefined && event.exitCode !== null
        ? `exit ${event.exitCode}`
        : formatSize(event.size);
      table.addRow([when, kind, name, size]);
    }
  };

  const refresh = async (): Promise<void> => {
    const seq = ++requestSeq;
    try {
      const status = await ctx.invoke<StatusPayload>('status');
      if (seq !== requestSeq || ctx.signal.aborted) return;
      renderStats(status);
      renderDirs(status);
      renderEvents(status);
      statusNote.textContent = status.started ? '' : copy.inactive;
      statusNote.classList.toggle('bad', !status.started);
    } catch (error) {
      if (seq !== requestSeq || ctx.signal.aborted) return;
      statusNote.textContent = copy.refreshFailed(errorText(error));
      statusNote.classList.add('bad');
    }
  };

  const loadSettings = async (): Promise<void> => {
    try {
      const settings = await ctx.invoke<SettingsPayload>('config');
      if (ctx.signal.aborted) return;
      selectedScope = settings.scope === 'all' ? 'all' : 'own';
      scopeControl.setValue(selectedScope);
      updateScopeHint();
      for (const field of fieldSpecs(zh)) {
        const input = inputs.get(field.key);
        if (!input) continue;
        input.value = String(settings[field.key] ?? '');
      }
    } catch (error) {
      if (ctx.signal.aborted) return;
      saveNote.textContent = copy.loadFailed(errorText(error));
      saveNote.classList.add('bad');
    }
  };

  const save = async (): Promise<void> => {
    const values: Record<string, number | string> = {
      'worlds.completion-watch.scope': selectedScope,
    };
    for (const field of fieldSpecs(zh)) {
      const input = inputs.get(field.key);
      if (!input) continue;
      const raw = input.value.trim();
      const value = Number(raw);
      if (!raw || !Number.isFinite(value)) {
        saveNote.textContent = copy.invalid(field.label);
        saveNote.classList.add('bad');
        input.focus();
        return;
      }
      values[field.path] = Math.trunc(value);
    }
    saveButton.disabled = true;
    try {
      const receipt = await ctx.setConfig('completion-watch', values);
      if (ctx.signal.aborted) return;
      saveNote.textContent = receipt ? `${copy.saved} ${receipt}` : copy.saved;
      saveNote.classList.remove('bad');
      ctx.ui.toast(copy.saved, 'ok');
      await refresh();
    } catch (error) {
      if (ctx.signal.aborted) return;
      saveNote.textContent = copy.saveFailed(errorText(error));
      saveNote.classList.add('bad');
    } finally {
      saveButton.disabled = false;
    }
  };

  const addDir = async (): Promise<void> => {
    try {
      const picked = await ctx.pickPath({ kind: 'directory', title: copy.pickDir });
      if (!picked || ctx.signal.aborted) return;
      await ctx.invoke('addDir', [picked]);
      dirNote.textContent = copy.added;
      dirNote.classList.remove('bad');
      await refresh();
    } catch (error) {
      if (ctx.signal.aborted) return;
      dirNote.textContent = copy.actionFailed(errorText(error));
      dirNote.classList.add('bad');
    }
  };

  const removeDir = async (dir: string): Promise<void> => {
    const ok = await ctx.ui.confirm({ title: copy.confirmRemove, body: dir, danger: true });
    if (!ok || ctx.signal.aborted) return;
    try {
      await ctx.invoke('removeDir', [dir]);
      dirNote.textContent = copy.removed;
      dirNote.classList.remove('bad');
      await refresh();
    } catch (error) {
      if (ctx.signal.aborted) return;
      dirNote.textContent = copy.actionFailed(errorText(error));
      dirNote.classList.add('bad');
    }
  };

  saveButton.addEventListener('click', () => { void save(); }, { signal: ctx.signal });
  addButton.addEventListener('click', () => { void addDir(); }, { signal: ctx.signal });

  await Promise.all([loadSettings(), refresh()]);
  // 自动刷新只更新读数、目录和事件，不动用户正在编辑的表单。卸载时随 ctx 自动清理。
  ctx.interval(() => { void refresh(); }, 5_000);
}

export const bundle: WebUiClientBundle = {
  panels: {
    settings: { mount },
  },
};

export default bundle;