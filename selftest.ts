/**
 * 自测：不依赖 Coopanion 宿主，用假 WorldHost 直接跑真实扫描/去重/HTTP/进程监视。
 *
 *   node --test selftest.ts
 *   node selftest.ts          # 同样的用例，直接跑一遍
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import type { WorldHost } from 'cortico/core/types.ts';
import { CompletionWatchWorld, describe, isoNow, type CompletionWatchOptions, type SystemProcess } from './index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

interface CapturedEvent {
  type: string;
  text: string;
  meta?: Record<string, unknown>;
  trigger?: string;
  ts?: string;
  source?: string;
  senderKey?: string;
}

interface Harness {
  world: CompletionWatchWorld;
  root: string;
  dataDir: string;
  watchDir: string;
  events: CapturedEvent[];
  warnings: string[];
}

function fakeHost(
  events: CapturedEvent[],
  warnings: string[],
  options: { delayMs?: number; failOnceTypes?: string[] } = {},
): WorldHost {
  const remainingFailures = new Map<string, number>();
  for (const type of options.failOnceTypes ?? []) remainingFailures.set(type, (remainingFailures.get(type) ?? 0) + 1);
  return {
    log: {
      warn: (message: string) => { warnings.push(message); },
      info: () => undefined,
      debug: () => undefined,
      error: () => undefined,
    },
    pushEvent: async (event: Record<string, unknown>, opts?: { trigger?: string }) => {
      if (options.delayMs) await new Promise((resolveWait) => setTimeout(resolveWait, options.delayMs));
      const type = String(event.type);
      const failures = remainingFailures.get(type) ?? 0;
      if (failures > 0) {
        remainingFailures.set(type, failures - 1);
        throw new Error(`假宿主故意让 ${type} 失败一次`);
      }
      events.push({ ...event, trigger: opts?.trigger } as CapturedEvent);
      return { ...event, cursor: events.length, origin: 'external' };
    },
  } as unknown as WorldHost;
}

async function waitFor(check: () => boolean, timeoutMs = 5_000, label = '条件'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error(`等待超时：${label}`);
}

async function waitForAsync(check: () => Promise<boolean>, timeoutMs = 5_000, label = '条件'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error(`等待超时：${label}`);
}

async function createHarness(
  t: { after: (fn: () => Promise<void>) => void },
  extra: CompletionWatchOptions = {},
  hostOptions: { delayMs?: number; failOnceTypes?: string[] } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'completion-watch-selftest-'));
  const dataDir = join(root, 'data');
  const watchDir = join(root, 'watch');
  await mkdir(watchDir, { recursive: true });
  const events: CapturedEvent[] = [];
  const warnings: string[] = [];
  const world = new CompletionWatchWorld('Asia/Shanghai', dataDir, {
    // 老用例测的是无差别守望（现在对应 scope=all）；own 模式的排除行为在新增用例里单独测。
    cfg: { enabled: false, scope: 'all' },
    defaultDirs: [watchDir],
    scanIntervalMs: 50,
    stableMs: 250,
    stallMs: 800,
    batchWindowMs: 20,
    processPollMs: 50,
    pathRateLimitMs: 0,
    http: false,
    ...extra,
  });
  await world.start(fakeHost(events, warnings, hostOptions));
  t.after(async () => {
    await world.stop();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  return { world, root, dataDir, watchDir, events, warnings };
}

function completedFor(events: CapturedEvent[], name: string): CapturedEvent[] {
  return events.filter((event) => event.type === 'download.completed' && event.text.includes(name));
}

// ---------------------------------------------------------------------------
// 1. 稳定判定
// ---------------------------------------------------------------------------

test('稳定判定：写完停 2 秒（测试里 250ms）后判完成，并只用 flush', async (t) => {
  const { watchDir, events } = await createHarness(t);
  const file = join(watchDir, 'stable.bin');
  await writeFile(file, Buffer.alloc(4096, 7));

  await waitFor(() => completedFor(events, 'stable.bin').length === 1, 5_000, 'download.completed');
  const event = completedFor(events, 'stable.bin')[0];
  assert.equal(event.trigger, 'flush', '完成事件必须是 flush');
  assert.equal(event.source, 'completion-watch');
  assert.match(event.text, /下载完成/);
  assert.match(event.text, /stable\.bin/);
  assert.match(event.text, /4\.0 KB|4096 B/);
  assert.match(event.text, /耗时/);
  assert.ok(event.meta?.files, 'meta.files 应存在');
});

// ---------------------------------------------------------------------------
// 2. 临时文件改名
// ---------------------------------------------------------------------------

test('临时文件改名：.part 消失、正式文件出现后判完成', async (t) => {
  const { watchDir, events } = await createHarness(t);
  const temp = join(watchDir, 'movie.zip.part');
  const final = join(watchDir, 'movie.zip');
  await writeFile(temp, Buffer.alloc(2048, 3));
  await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  await rename(temp, final);

  await waitFor(() => completedFor(events, 'movie.zip').length === 1, 5_000, '改名完成事件');
  const event = completedFor(events, 'movie.zip')[0];
  assert.equal(event.trigger, 'flush');
  assert.match(event.text, /movie\.zip/);
});

// ---------------------------------------------------------------------------
// 3. 去重
// ---------------------------------------------------------------------------

test('去重：同一个文件多轮扫描只推一次', async (t) => {
  const { watchDir, dataDir, events } = await createHarness(t);
  const file = join(watchDir, 'once.bin');
  await writeFile(file, 'hello');

  await waitFor(() => completedFor(events, 'once.bin').length === 1, 5_000, '首次完成');
  await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  assert.equal(completedFor(events, 'once.bin').length, 1, '不应重复上报');

  // delivered.json 里应有 路径|大小|mtime。
  await waitForAsync(async () => {
    try {
      const saved = JSON.parse(await readFile(join(dataDir, 'delivered.json'), 'utf8')) as { items: Array<{ key: string }> };
      return saved.items.some((item) => item.key.includes('once.bin'));
    } catch {
      return false;
    }
  }, 5_000, 'delivered.json 记录');
});

test('去重：delivered.json 最多保留 maxDelivered 条，超出丢最旧', async (t) => {
  const { watchDir, dataDir, events } = await createHarness(t, { maxDelivered: 2 });
  for (const name of ['cap-1.bin', 'cap-2.bin', 'cap-3.bin']) {
    await writeFile(join(watchDir, name), Buffer.alloc(16, 2));
    await waitFor(() => completedFor(events, name).length === 1, 5_000, name);
  }
  await waitForAsync(async () => {
    try {
      const saved = JSON.parse(await readFile(join(dataDir, 'delivered.json'), 'utf8')) as { items: Array<{ key: string }> };
      return saved.items.length === 2 && saved.items.some((item) => item.key.includes('cap-3.bin'));
    } catch {
      return false;
    }
  }, 5_000, 'delivered.json 落盘');
  const saved = JSON.parse(await readFile(join(dataDir, 'delivered.json'), 'utf8')) as { items: Array<{ key: string }> };
  assert.equal(saved.items.length, 2);
  assert.ok(saved.items.some((item) => item.key.includes('cap-3.bin')));
  assert.equal(saved.items.some((item) => item.key.includes('cap-1.bin')), false, '最旧的记录应被淘汰');
});

// ---------------------------------------------------------------------------
// 4. 阈值边界：持续增长不报
// ---------------------------------------------------------------------------

test('阈值边界：文件持续增长期间不判完成，停止增长后才报', async (t) => {
  const { watchDir, events } = await createHarness(t);
  const file = join(watchDir, 'growing.bin');
  await writeFile(file, Buffer.alloc(1024, 1));

  for (let index = 0; index < 14; index += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    await appendFile(file, Buffer.alloc(1024, index));
  }
  assert.equal(completedFor(events, 'growing.bin').length, 0, '增长期间不应上报完成');

  await waitFor(() => completedFor(events, 'growing.bin').length === 1, 5_000, '停止增长后的完成事件');
});

// ---------------------------------------------------------------------------
// 5. 卡住判定
// ---------------------------------------------------------------------------

test('疑似卡住：临时文件 5 分钟（测试里 800ms）无变化推 download.stalled', async (t) => {
  const { watchDir, events } = await createHarness(t);
  const file = join(watchDir, 'slow.iso.part');
  await writeFile(file, Buffer.alloc(700, 9));

  await waitFor(() => events.some((event) => event.type === 'download.stalled' && event.text.includes('slow.iso.part')), 5_000, 'download.stalled');
  const event = events.find((item) => item.type === 'download.stalled')!;
  assert.equal(event.trigger, 'flush');
  assert.match(event.text, /卡住/);
  assert.match(event.text, /slow\.iso\.part/);
});

test('重试：download.stalled 第一次推送失败，下一拍补发且只发一次', async (t) => {
  const { watchDir, events } = await createHarness(t, { stallMs: 500 }, { failOnceTypes: ['download.stalled'] });
  await writeFile(join(watchDir, 'retry-stall.iso.part'), Buffer.alloc(300, 4));
  await waitFor(() => events.some((event) => event.type === 'download.stalled'), 5_000, '补发的 stalled');
  await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  assert.equal(events.filter((event) => event.type === 'download.stalled').length, 1);
});

test('合批：同一扫描批次完成多个文件只推一条，并受 2000 字上限约束', async (t) => {
  const { watchDir, events } = await createHarness(t);
  const names = Array.from({ length: 25 }, (_, index) => `batch-${String(index).padStart(2, '0')}-${'x'.repeat(60)}.bin`);
  await Promise.all(names.map((name) => writeFile(join(watchDir, name), Buffer.alloc(64, 1))));

  await waitFor(() => events.some((event) => event.type === 'download.completed' && event.meta?.count === 25), 6_000, '合批完成事件');
  const completed = events.filter((event) => event.type === 'download.completed');
  assert.equal(completed.length, 1, '同批应只推一条');
  const event = completed[0];
  assert.ok(event.text.length <= 2000, `正文应 <= 2000 字，实际 ${event.text.length}`);
  assert.match(event.text, /等 25 个文件/);
});

// ---------------------------------------------------------------------------
// 6. 配置工具立即生效
// ---------------------------------------------------------------------------

test('目录工具：add / list / remove 立即生效并持久化', async (t) => {
  const harness = await createHarness(t);
  const { watchDir, events, world, dataDir } = harness;
  const second = join(harness.root, 'second');
  await mkdir(second, { recursive: true });
  const dirs = world.tools().find((tool) => tool.name === 'download_watch_dirs')!;

  const added = await dirs.handler({ action: 'add', path: second }, {} as never);
  assert.match(String(added), /已添加监视目录/);
  const listed = await dirs.handler({ action: 'list' }, {} as never);
  assert.match(String(listed), /second/);

  // 新目录里落盘的文件也应被判定。
  await writeFile(join(second, 'newdir.bin'), Buffer.alloc(128, 5));
  await waitFor(() => completedFor(events, 'newdir.bin').length === 1, 5_000, '新目录完成事件');

  const removed = await dirs.handler({ action: 'remove', path: second }, {} as never);
  assert.match(String(removed), /已移除监视目录/);
  const settings = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')) as { dirs: string[] };
  assert.equal(settings.dirs.some((dir) => dir.endsWith('second')), false);
  assert.equal(settings.dirs.some((dir) => dir === watchDir), true);
});

// ---------------------------------------------------------------------------
// 7. HTTP 主动上报
// ---------------------------------------------------------------------------

test('HTTP 上报：Bearer 校验、立即完成事件、stop 后端口与 endpoint 清理', async (t) => {
  const { dataDir, watchDir, events, world } = await createHarness(t, { http: true });
  const endpointPath = join(dataDir, 'endpoint.json');
  const endpoint = JSON.parse(await readFile(endpointPath, 'utf8')) as { url: string; token: string };
  assert.match(endpoint.url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/report$/);
  assert.equal(endpoint.token.length, 64);

  const file = join(watchDir, 'reported.bin');
  await writeFile(file, Buffer.alloc(3 * 1024 * 1024, 4));

  const unauthorized = await fetch(endpoint.url, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
    body: JSON.stringify({ path: file }),
  });
  assert.equal(unauthorized.status, 401);

  const startedAt = Date.now() - 3_000;
  const response = await fetch(endpoint.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ path: file, size: 3 * 1024 * 1024, startedAt, source: 'selftest' }),
  });
  assert.equal(response.status, 202);
  const body = await response.json() as { delivered?: boolean };
  assert.equal(body.delivered, true);

  await waitFor(() => completedFor(events, 'reported.bin').length === 1, 2_000, 'HTTP 完成事件');
  const event = completedFor(events, 'reported.bin')[0];
  assert.equal(event.trigger, 'flush');
  assert.match(event.text, /来源 selftest/);
  assert.match(event.text, /3\.0 MB/);

  await world.stop();
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(endpointPath), false, 'stop 后应删除 endpoint.json');
  await assert.rejects(fetch(endpoint.url, { method: 'POST' }), 'stop 后端口应关闭');
});

test('HTTP 并发去重：同一文件两个并发 POST 只推一条', async (t) => {
  const { dataDir, watchDir, events } = await createHarness(t, { http: true }, { delayMs: 200 });
  const endpoint = JSON.parse(await readFile(join(dataDir, 'endpoint.json'), 'utf8')) as { url: string; token: string };
  const file = join(watchDir, 'concurrent.bin');
  await writeFile(file, Buffer.alloc(2048, 8));
  const post = () => fetch(endpoint.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ path: file, source: 'concurrent-test' }),
  });
  const responses = await Promise.all([post(), post()]);
  const bodies = await Promise.all(responses.map((response) => response.json())) as Array<{ delivered?: boolean; duplicate?: boolean }>;
  assert.equal(bodies.filter((body) => body.delivered === true).length, 1);
  assert.equal(bodies.filter((body) => body.duplicate === true).length, 1);
  assert.equal(completedFor(events, 'concurrent.bin').length, 1);
});

// ---------------------------------------------------------------------------
// 8. 进程监视
// ---------------------------------------------------------------------------

test('进程监视：登记前已退出的 PID 立即推 process.exited（alreadyExited）', async (t) => {
  const { world, events } = await createHarness(t);
  // 取一个肯定不存在的超大 PID。
  const deadPid = 999_999;
  const tool = world.tools().find((item) => item.name === 'watch_process')!;
  const text = await tool.handler({ pid: deadPid, label: '已退出测试' }, {} as never);
  assert.match(String(text), /登记前就已经退出/);
  await waitFor(() => events.some((event) => event.type === 'process.exited'), 2_000, '立即退出事件');
  const event = events.find((item) => item.type === 'process.exited')!;
  assert.equal(event.meta?.alreadyExited, true);
  assert.equal(event.trigger, 'flush');
  assert.match(event.text, /alreadyExited/);
});

test('进程监视：Start-Process 起的进程退出后收到 process.exited', async (t) => {
  const { world, events } = await createHarness(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(7), 700)'], { stdio: 'ignore', windowsHide: true });
  assert.ok(child.pid);
  const tool = world.tools().find((item) => item.name === 'watch_process')!;
  const text = await tool.handler({ pid: child.pid, label: 'sleep 7' }, {} as never);
  assert.match(String(text), /已登记监视/);

  await waitFor(() => events.some((event) => event.type === 'process.exited'), 8_000, 'process.exited');
  const event = events.find((item) => item.type === 'process.exited')!;
  assert.equal(event.trigger, 'flush');
  assert.match(event.text, /退出码/);
  assert.doesNotMatch(event.text, new RegExp(`PID ${child.pid}（PID ${child.pid}）`), '进程名缺失时不要重复拼 PID');
  // 助手能拿到退出码时应为 7；受限环境拿不到时允许“未知”，但事件本身必须到达。
  if (event.meta?.exitCode !== null && event.meta?.exitCode !== undefined) {
    assert.equal(event.meta.exitCode, 7);
  }
  if (typeof event.meta?.name === 'string') assert.ok(event.meta.name.length > 0);
});

test('进程监视：process.exited 第一次推送失败，之后补发', async (t) => {
  const { world, events } = await createHarness(t, {}, { failOnceTypes: ['process.exited'] });
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(3), 400)'], { stdio: 'ignore', windowsHide: true });
  assert.ok(child.pid);
  const tool = world.tools().find((item) => item.name === 'watch_process')!;
  await tool.handler({ pid: child.pid, label: 'retry-exit' }, {} as never);
  await waitFor(() => events.some((event) => event.type === 'process.exited'), 8_000, '补发的 process.exited');
  assert.equal(events.filter((event) => event.type === 'process.exited').length, 1);
});

test('进程监视：助手打不开句柄时不误报 process.exited', { skip: process.platform !== 'win32' }, async (t) => {
  const { world, events } = await createHarness(t);
  const tool = world.tools().find((item) => item.name === 'watch_process')!;
  await tool.handler({ pid: 4, label: 'System' }, {} as never);
  await new Promise((resolveWait) => setTimeout(resolveWait, 2_500));
  assert.equal(events.filter((event) => event.type === 'process.exited').length, 0, 'System 还活着，不能报退出');
  const status = world.tools().find((item) => item.name === 'watch_process_status')!;
  const text = String(await status.handler({}, {} as never));
  assert.match(text, /System/);
});

test('进程监视：matchName 能改盯 cmd.exe 下的 node 子进程', { skip: process.platform !== 'win32' }, async (t) => {
  const { world, events, root } = await createHarness(t);
  const script = join(root, 'run.cmd');
  await writeFile(script, [
    '@echo off',
    `"${process.execPath}" -e "setTimeout(function(){process.exit(9)},1800)"`,
    '',
  ].join('\r\n'));
  const shell = spawn('cmd.exe', ['/c', script], { stdio: 'ignore', windowsHide: true });
  assert.ok(shell.pid);
  const tool = world.tools().find((item) => item.name === 'watch_process')!;
  await tool.handler({ pid: shell.pid, label: 'cmd build', matchName: 'node.exe' }, {} as never);

  await waitFor(() => events.some((event) => event.type === 'process.exited'), 8_000, 'matchName process.exited');
  const event = events.find((item) => item.type === 'process.exited')!;
  assert.equal(event.meta?.targetPid === shell.pid, false, '应改盯到 node 子进程而不是 cmd 壳');
  assert.match(event.text, /node\.exe/);
  if (event.meta?.exitCode !== null && event.meta?.exitCode !== undefined) {
    assert.equal(event.meta.exitCode, 9);
  }
});

// ---------------------------------------------------------------------------
// 9. stop 后不再产生事件
// ---------------------------------------------------------------------------

test('stop：清掉定时器/监听，stop 后写文件不再推事件', async (t) => {
  const { world, watchDir, events } = await createHarness(t);
  await world.stop();
  const before = events.length;
  await writeFile(join(watchDir, 'after-stop.bin'), Buffer.alloc(64, 2));
  await new Promise((resolveWait) => setTimeout(resolveWait, 400));
  assert.equal(events.length, before, 'stop 后不应再有事件');
});

test('stop：watch_process 不再登记新 PID，也不留孤儿记录', async (t) => {
  const { world, events } = await createHarness(t);
  await world.stop();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 5_000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const tool = world.tools().find((item) => item.name === 'watch_process')!;
    const text = String(await tool.handler({ pid: child.pid, label: 'after-stop' }, {} as never));
    assert.match(text, /正在停止/);
    assert.equal(events.filter((event) => event.type === 'process.exited').length, 0);
    const status = world.tools().find((item) => item.name === 'watch_process_status')!;
    assert.match(String(await status.handler({}, {} as never)), /没有在监视的进程/);
  } finally {
    child.kill();
  }
});

// ---------------------------------------------------------------------------
// 10. 重启后不重报
// ---------------------------------------------------------------------------

test('重启：同一个文件第二次启动不重复上报（同一实例 stop→start）', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'completion-watch-restart-'));
  const dataDir = join(root, 'data');
  const watchDir = join(root, 'watch');
  await mkdir(watchDir, { recursive: true });
  const options: CompletionWatchOptions = {
    cfg: { enabled: false, scope: 'all' },
    defaultDirs: [watchDir], scanIntervalMs: 50, stableMs: 250,
    batchWindowMs: 20, processPollMs: 50, pathRateLimitMs: 0, http: false,
  };

  try {
    const firstEvents: CapturedEvent[] = [];
    const world = new CompletionWatchWorld('Asia/Shanghai', dataDir, options);
    await world.start(fakeHost(firstEvents, []));
    const file = join(watchDir, 'persisted.bin');
    await writeFile(file, Buffer.alloc(512, 6));
    await waitFor(() => completedFor(firstEvents, 'persisted.bin').length === 1, 5_000, '第一次完成');
    await world.stop();

    const secondEvents: CapturedEvent[] = [];
    await world.start(fakeHost(secondEvents, []));
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    await world.stop();

    assert.equal(completedFor(secondEvents, 'persisted.bin').length, 0, '重启后不应重复上报');
    const saved = JSON.parse(await readFile(join(dataDir, 'delivered.json'), 'utf8')) as { items: Array<{ key: string }> };
    assert.ok(saved.items.some((item) => item.key.includes('persisted.bin')));
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('start/stop 并发：stop 等 start 完成后清理，不残留端口和 endpoint', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'completion-watch-race-'));
  const dataDir = join(root, 'data');
  const watchDir = join(root, 'watch');
  await mkdir(watchDir, { recursive: true });
  const events: CapturedEvent[] = [];
  const world = new CompletionWatchWorld('Asia/Shanghai', dataDir, {
    defaultDirs: [watchDir], scanIntervalMs: 50, stableMs: 250,
    batchWindowMs: 20, processPollMs: 50, pathRateLimitMs: 0, http: true,
  });
  try {
    const starting = world.start(fakeHost(events, []));
    const stopping = world.stop();
    await Promise.all([starting, stopping]);
    const { existsSync } = await import('node:fs');
    assert.equal(existsSync(join(dataDir, 'endpoint.json')), false, 'stop 后 endpoint.json 应已删除');
    const before = events.length;
    await writeFile(join(watchDir, 'race.bin'), Buffer.alloc(32, 1));
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    assert.equal(events.length, before, 'stop 后不应再有扫描事件');
    await world.stop(); // 幂等
  } finally {
    await world.stop();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// 11. 自描述与工具表一致
// ---------------------------------------------------------------------------

test('自描述：describe.json、describe 导出与 tools() 一致', async (t) => {
  const { world } = await createHarness(t);
  const disk = JSON.parse(await readFile(join(HERE, 'describe.json'), 'utf8')) as {
    tools: Array<{ name: string }>;
    events: Array<{ type: string; trigger?: string }>;
  };
  const toolNames = world.tools().map((tool) => tool.name).sort();
  assert.deepEqual(disk.tools.map((tool) => tool.name).sort(), toolNames);
  assert.deepEqual(describe.tools.map((tool) => tool.name).sort(), toolNames);
  const liveTools = world.tools().map(({ name, description, parameters }) => ({ name, description, parameters }));
  const declaredTools = describe.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  assert.deepEqual(liveTools, declaredTools, 'tools() 的描述和参数必须与 describe 一致');
  assert.deepEqual(disk.events.map((event) => event.type).sort(), describe.events.map((event) => event.type).sort());
  assert.ok(disk.events.every((event) => event.trigger === 'flush'), '所有事件都必须是 flush');
  assert.deepEqual(disk, JSON.parse(JSON.stringify(describe)), 'describe.json 应与代码内 describe 完全一致');
});

test('定义：WorldDefinition 可按 Core 上下文构造，默认 disabled', async () => {
  const definition = (await import('./index.ts')).default;
  assert.equal(definition.id, 'completion-watch');
  assert.equal(definition.defaults().enabled, false);
  const root = await mkdtemp(join(tmpdir(), 'completion-watch-define-'));
  try {
    const instance = definition.create({
      id: 'completion-watch', cfg: { enabled: false }, timezone: 'UTC', botName: 'test',
      botDir: root, packageDir: HERE, dataDir: root, repoRoot: root,
      secret: () => '', storeSecret: () => undefined, persist: () => undefined, restart: async () => undefined,
    } as never);
    assert.equal(instance.id, 'completion-watch');
    assert.equal(instance.tools().length, 5);
    assert.equal(definition.defaults().scope, 'own');
    assert.deepEqual(instance.envPromptVars(), {});
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// 12. ISO 时间偏移
// ---------------------------------------------------------------------------

test('时间戳：ISO 偏移按配置时区，东区为正', () => {
  assert.match(isoNow('Asia/Shanghai'), /\+08:00$/);
  assert.match(isoNow('UTC'), /\+00:00$/);
  assert.match(isoNow('America/Los_Angeles'), /-0[78]:00$/);
});

// ---------------------------------------------------------------------------
// 13. WebUI：声明、invoke、热更新与产物
// ---------------------------------------------------------------------------

test('WebUI 声明：settings 面板与 completion-watch 配置组形状合法', async (t) => {
  const { world } = await createHarness(t);
  const decl = world.webUi('zh');
  assert.ok(decl, '应实现 webUi()');
  assert.equal(decl.label, '完成提醒');
  assert.equal(decl.panels?.length, 1);
  const panel = decl.panels![0];
  assert.equal(panel.id, 'settings');
  assert.match(panel.id, /^[a-z0-9-]+$/, 'panel id 只允许 [a-z0-9-]');
  assert.ok(panel.title);
  assert.ok(panel.description);
  assert.equal(typeof decl.invoke, 'function');

  assert.equal(decl.config?.length, 1);
  const group = decl.config![0];
  assert.equal(group.id, 'completion-watch');
  assert.equal(group.owner, 'world:completion-watch');
  assert.equal(group.schema.type, 'object');
  assert.ok(group.schema.title);
  const expected = [
    'worlds.completion-watch.batchWindowMs',
    'worlds.completion-watch.maxTrackedFiles',
    'worlds.completion-watch.scanIntervalMs',
    'worlds.completion-watch.scope',
    'worlds.completion-watch.stableMs',
    'worlds.completion-watch.stalledAfterMs',
  ].sort();
  assert.deepEqual(Object.keys(group.schema.properties).sort(), expected);
  assert.equal(Object.keys(group.schema.properties)[0], 'worlds.completion-watch.scope', '监听范围应放在最前面');
  const scopeProp = group.schema.properties['worlds.completion-watch.scope'];
  assert.equal(scopeProp.type, 'string');
  assert.deepEqual(scopeProp.enum, ['own', 'all']);
  assert.equal(scopeProp.title, '监听范围');
  assert.ok(scopeProp.description);
  assert.equal(scopeProp['x-hot'], true);
  for (const [path, prop] of Object.entries(group.schema.properties)) {
    assert.match(path, /^worlds\.completion-watch\./);
    assert.ok(prop.title, `${path} 需要 title`);
    assert.ok(prop.description, `${path} 需要 description`);
    assert.equal(prop['x-hot'], true, `${path} 应声明热更新`);
    if (path.endsWith('.scope')) continue;
    assert.equal(prop.type, 'integer');
    assert.equal(typeof prop.minimum, 'number');
    assert.equal(typeof prop.maximum, 'number');
    assert.ok(prop.minimum! < prop.maximum!, `${path} 的 minimum 应小于 maximum`);
  }
  for (const key of ['stableMs', 'scanIntervalMs', 'batchWindowMs', 'stalledAfterMs']) {
    assert.equal(group.schema.properties[`worlds.completion-watch.${key}`]['x-suffix'], 'ms', `${key} 应带 ms 单位`);
  }
  // 英文声明同样齐备，label 按语言。
  const en = world.webUi('en');
  assert.equal(en.label, 'Completion Watch');
  assert.equal(en.panels?.[0].id, 'settings');
  assert.equal(en.config?.[0].id, 'completion-watch');
  assert.equal(en.config?.[0].schema.properties['worlds.completion-watch.scope'].title, 'Watch scope');
});

test('WebUI invoke：status / config / addDir / removeDir / recentEvents', async (t) => {
  const { world, root, watchDir, events } = await createHarness(t);
  const decl = world.webUi('zh');
  const invoke = decl.invoke!;

  const status = await invoke('settings', 'status', []) as {
    dirs: string[]; scope: string; trackedFiles: number; recentEvents: unknown[]; watching: unknown[];
    lastEventAt: string | null; started: boolean;
  };
  assert.deepEqual(status.dirs, [watchDir]);
  assert.equal(status.scope, 'all');
  assert.equal(typeof status.trackedFiles, 'number');
  assert.ok(Array.isArray(status.recentEvents));
  assert.ok(Array.isArray(status.watching));
  assert.equal(status.started, true);

  const settings = await invoke('settings', 'config', []) as Record<string, number | string>;
  assert.equal(settings.scope, 'all');
  assert.equal(settings.stableMs, 250);
  assert.equal(settings.scanIntervalMs, 50);
  assert.equal(settings.batchWindowMs, 20);
  assert.equal(settings.stalledAfterMs, 800);
  assert.equal(settings.maxTrackedFiles, 500);

  await assert.rejects(invoke('other', 'status', []), /未知面板/);
  await assert.rejects(invoke('settings', 'nope', []), /不支持/);

  const second = join(root, 'webui-second');
  await mkdir(second, { recursive: true });
  const added = await invoke('settings', 'addDir', [second]) as { ok: boolean; added: boolean; dirs: string[] };
  assert.equal(added.ok, true);
  assert.equal(added.added, true);
  assert.ok(added.dirs.includes(second));
  const again = await invoke('settings', 'addDir', [second]) as { added: boolean };
  assert.equal(again.added, false, '重复添加同一目录不应重复入表');

  await assert.rejects(invoke('settings', 'addDir', [join(root, 'missing-dir')]), /不存在|不可访问/);
  const notDir = join(root, 'not-a-dir.txt');
  await writeFile(notDir, 'x');
  await assert.rejects(invoke('settings', 'addDir', [notDir]), /不是目录/);

  const removed = await invoke('settings', 'removeDir', [second]) as { ok: boolean; dirs: string[] };
  assert.equal(removed.ok, true);
  assert.equal(removed.dirs.includes(second), false);
  await assert.rejects(invoke('settings', 'removeDir', [second]), /不在监视列表/);

  await writeFile(join(watchDir, 'webui-event.bin'), Buffer.alloc(64, 1));
  await waitFor(
    () => events.some((event) => event.type === 'download.completed' && event.text.includes('webui-event.bin')),
    5_000,
    'WebUI 事件落表',
  );
  const recent = await invoke('settings', 'recentEvents', [10]) as Array<{ kind: string; name: string; at: string; size?: number }>;
  assert.ok(recent.some((event) => event.kind === 'completed' && event.name === 'webui-event.bin' && event.size === 64));
  assert.match(recent[0].at, /\+08:00$/, '时间应按部署时区带偏移');
  const latest = await invoke('settings', 'status', []) as { lastEventAt: string | null };
  assert.match(String(latest.lastEventAt), /\+08:00$/);
});

test('WebUI 热更新：cfg.stableMs 改了之后判定时间真的变了', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'completion-watch-hot-'));
  const dataDir = join(root, 'data');
  const watchDir = join(root, 'watch');
  await mkdir(watchDir, { recursive: true });
  const events: CapturedEvent[] = [];
  const cfg = { enabled: true, scope: 'all' as const, stableMs: 1_500 };
  const world = new CompletionWatchWorld('Asia/Shanghai', dataDir, {
    cfg,
    defaultDirs: [watchDir],
    scanIntervalMs: 50,
    batchWindowMs: 20,
    processPollMs: 50,
    pathRateLimitMs: 0,
    http: false,
  });
  try {
    await world.start(fakeHost(events, []));

    const slowStart = Date.now();
    await writeFile(join(watchDir, 'slow.bin'), Buffer.alloc(128, 2));
    await waitFor(() => completedFor(events, 'slow.bin').length === 1, 8_000, 'stableMs=1500 的完成事件');
    const slowElapsed = Date.now() - slowStart;
    assert.ok(slowElapsed >= 1_200, `stableMs=1500 不应太快判定，实际 ${slowElapsed}ms`);

    cfg.stableMs = 150;
    const settings = await world.webUi('zh').invoke!('settings', 'config', []) as { stableMs: number };
    assert.equal(settings.stableMs, 150, 'config 应现读活 cfg，而不是构造时的快照');

    const fastStart = Date.now();
    await writeFile(join(watchDir, 'fast.bin'), Buffer.alloc(128, 3));
    await waitFor(() => completedFor(events, 'fast.bin').length === 1, 8_000, 'stableMs=150 的完成事件');
    const fastElapsed = Date.now() - fastStart;
    assert.ok(fastElapsed < 1_000, `stableMs 改成 150 后应更快，实际 ${fastElapsed}ms`);
    assert.ok(fastElapsed < slowElapsed - 300, `热改后应明显变快：${fastElapsed}ms vs ${slowElapsed}ms`);
  } finally {
    await world.stop();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('WebUI 配置声明与 defaults() 的键和默认值一致', async (t) => {
  const { world } = await createHarness(t);
  const group = world.webUi('zh').config![0];
  const paths = Object.keys(group.schema.properties)
    .map((path) => path.slice(path.lastIndexOf('.') + 1))
    .sort();

  const definition = (await import('./index.ts')).default;
  const defaults = definition.defaults() as unknown as Record<string, number | boolean | string>;
  const defaultKeys = Object.keys(defaults).filter((key) => key !== 'enabled').sort();
  assert.deepEqual(paths, defaultKeys, 'schema 的键必须与 defaults() 一一对应（enabled 除外）');
  assert.equal(defaults.scope, 'own');
  assert.equal(defaults.stableMs, 2_000);
  assert.equal(defaults.scanIntervalMs, 2_000);
  assert.equal(defaults.batchWindowMs, 300);
  assert.equal(defaults.stalledAfterMs, 5 * 60_000);
  assert.equal(defaults.maxTrackedFiles, 500);

  // 老配置段只有 enabled 时，构造时补默认值，读出来的仍是原来的取值。
  const oldCfg = { enabled: true };
  const oldWorld = new CompletionWatchWorld('UTC', join(tmpdir(), 'completion-watch-old-config'), {
    cfg: oldCfg,
    defaultDirs: [],
    http: false,
  });
  const old = await oldWorld.webUi('zh').invoke!('settings', 'config', []) as Record<string, number | string>;
  assert.deepEqual(old, {
    scope: 'own',
    stableMs: 2_000,
    scanIntervalMs: 2_000,
    batchWindowMs: 300,
    stalledAfterMs: 5 * 60_000,
    maxTrackedFiles: 500,
  });
  assert.equal((oldCfg as Record<string, unknown>).scope, 'own', '构造时应把默认 scope 补进活配置段');
  assert.equal((oldCfg as Record<string, unknown>).stableMs, 2_000, '构造时应把默认值补进活配置段');
  assert.equal((oldCfg as Record<string, unknown>).maxTrackedFiles, 500);
});

test('WebUI 产物：dist/webui.js 默认导出 { panels: { settings: { mount } } }', async () => {
  const { existsSync } = await import('node:fs');
  const jsPath = join(HERE, 'dist', 'webui.js');
  const cssPath = join(HERE, 'dist', 'webui.css');
  assert.equal(existsSync(jsPath), true, '缺少 dist/webui.js，请先运行 npm run build:webui');
  assert.equal(existsSync(cssPath), true, '缺少 dist/webui.css，请先运行 npm run build:webui');
  assert.match(await readFile(cssPath, 'utf8'), /\.dw-panel/, 'CSS 应包含面板样式');

  const mod = await import(pathToFileURL(jsPath).href) as {
    default?: { panels?: Record<string, { mount?: unknown }> };
  };
  const bundle = mod.default;
  assert.ok(bundle?.panels, '默认导出应有 panels');
  assert.equal(typeof bundle.panels.settings?.mount, 'function', 'settings 面板应提供 mount');
  assert.equal(typeof (bundle.panels.settings as { mount: unknown }).mount, 'function');
});

// ---------------------------------------------------------------------------
// 14. 监听范围：scope 配置、own/all 过滤、watch_file、自动发现进程
// ---------------------------------------------------------------------------

test('配置：scope 声明在最前、默认 own、非法值回落 own', async (t) => {
  const definition = (await import('./index.ts')).default;
  const defaults = definition.defaults() as unknown as Record<string, unknown>;
  assert.equal(defaults.scope, 'own');

  const { world } = await createHarness(t);
  const group = world.webUi('zh').config![0];
  const scope = group.schema.properties['worlds.completion-watch.scope'];
  assert.ok(scope, 'schema 应声明 worlds.completion-watch.scope');
  assert.equal(scope.type, 'string');
  assert.deepEqual(scope.enum, ['own', 'all']);
  assert.equal(scope.title, '监听范围');
  assert.match(scope.description ?? '', /own/);
  assert.match(scope.description ?? '', /all/);
  assert.equal(scope['x-hot'], true);

  const badCfg = { enabled: true, scope: 'bogus' as unknown as 'own' | 'all' };
  const badWorld = new CompletionWatchWorld('UTC', join(tmpdir(), 'completion-watch-bad-scope'), {
    cfg: badCfg,
    defaultDirs: [],
    http: false,
  });
  assert.equal((badCfg as Record<string, unknown>).scope, 'own', '非法 scope 应回落到 own');
  const settings = await badWorld.webUi('zh').invoke!('settings', 'config', []) as { scope: string };
  assert.equal(settings.scope, 'own');
});

test('own 模式：默认目录文件不报，助手添加的非默认目录照常报', async (t) => {
  const harness = await createHarness(t, { cfg: { enabled: true, scope: 'own' as const } });
  const { world, watchDir, root, events } = harness;

  await writeFile(join(watchDir, 'own-default.bin'), Buffer.alloc(64, 1));
  await new Promise((resolveWait) => setTimeout(resolveWait, 700));
  assert.equal(completedFor(events, 'own-default.bin').length, 0, 'own 模式不应上报默认目录里的文件');

  const addedDir = join(root, 'assistant-added');
  await mkdir(addedDir, { recursive: true });
  const dirsTool = world.tools().find((tool) => tool.name === 'download_watch_dirs')!;
  const added = await dirsTool.handler({ action: 'add', path: addedDir }, {} as never);
  assert.match(String(added), /已添加监视目录/);
  await writeFile(join(addedDir, 'own-added.bin'), Buffer.alloc(64, 2));
  await waitFor(() => completedFor(events, 'own-added.bin').length === 1, 5_000, '助手目录完成事件');
  assert.equal(completedFor(events, 'own-default.bin').length, 0, '默认目录文件仍不应上报');
});

test('watch_file：登记默认目录文件照常完成，.part 长时间不动报 stalled，改名规则生效', async (t) => {
  const harness = await createHarness(t, { cfg: { enabled: true, scope: 'own' as const } });
  const { world, watchDir, root, events } = harness;
  const tool = world.tools().find((item) => item.name === 'watch_file')!;
  assert.ok(tool, '应提供 watch_file 工具');

  const target = join(watchDir, 'registered.bin');
  const registered = await tool.handler({ path: target, label: '登记的目标' }, {} as never);
  assert.match(String(registered), /已登记等待文件/);
  const duplicate = await tool.handler({ path: target }, {} as never);
  assert.match(String(duplicate), /已经登记/);

  const statusTool = world.tools().find((item) => item.name === 'download_watch_status')!;
  const pendingStatus = String(await statusTool.handler({}, {} as never));
  assert.match(pendingStatus, /watch_file 登记的文件/);
  assert.match(pendingStatus, /registered\.bin/);

  await writeFile(target, Buffer.alloc(128, 3));
  await waitFor(() => completedFor(events, 'registered.bin').length === 1, 5_000, 'watch_file 完成事件');
  const completed = completedFor(events, 'registered.bin')[0];
  assert.match(completed.text, /登记的目标/, 'label 应替代文件名显示');
  assert.match(completed.text, /registered\.bin/, '路径仍应保留');
  assert.equal(completed.trigger, 'flush');

  const stalledPath = join(watchDir, 'waiting.part');
  await tool.handler({ path: stalledPath, label: '卡住的包' }, {} as never);
  await writeFile(stalledPath, Buffer.alloc(256, 4));
  await waitFor(
    () => events.some((event) => event.type === 'download.stalled' && event.text.includes('waiting.part')),
    5_000,
    'watch_file stalled',
  );
  const stalled = events.find((event) => event.type === 'download.stalled' && event.text.includes('waiting.part'))!;
  assert.match(stalled.text, /卡住的包/);

  // 非监视目录里的登记路径：伴生 .part 消失、正式文件出现后按改名规则判完成。
  const outside = join(root, 'outside-dir');
  await mkdir(outside, { recursive: true });
  const finalPath = join(outside, 'renamed.zip');
  const tempPath = join(outside, 'renamed.zip.part');
  await tool.handler({ path: finalPath }, {} as never);
  await writeFile(tempPath, Buffer.alloc(512, 5));
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  await rename(tempPath, finalPath);
  await waitFor(() => completedFor(events, 'renamed.zip').length === 1, 5_000, 'watch_file 改名完成');

  const invalid = await tool.handler({ path: watchDir }, {} as never);
  assert.match(String(invalid), /路径非法/);
  const empty = await tool.handler({}, {} as never);
  assert.match(String(empty), /路径非法/);
});

test('all 模式：默认目录里的文件照常上报', async (t) => {
  const { watchDir, events } = await createHarness(t, { cfg: { enabled: true, scope: 'all' as const } });
  await writeFile(join(watchDir, 'all-default.bin'), Buffer.alloc(64, 6));
  await waitFor(() => completedFor(events, 'all-default.bin').length === 1, 5_000, 'all 默认目录完成事件');
});

test('all 自动发现进程：存活超过 3 秒的退出才报，短命/自身/旧进程不报', async (t) => {
  const fake: SystemProcess[] = [];
  let calls = 0;
  const { events } = await createHarness(t, {
    cfg: { enabled: true, scope: 'all' as const },
    listProcesses: async () => {
      calls += 1;
      return fake.map((item) => ({ ...item }));
    },
  });

  const longPid = 4_242_001;
  const shortPid = 4_242_002;
  const oldPid = 4_242_003;
  const base = Date.now();
  fake.push(
    { pid: longPid, name: 'fake-long.exe', startedAt: base },
    { pid: shortPid, name: 'fake-short.exe', startedAt: base },
    { pid: process.pid, name: 'core.exe', startedAt: base },
    { pid: oldPid, name: 'fake-old.exe', startedAt: base - 60_000 },
  );

  await new Promise((resolveWait) => setTimeout(resolveWait, 700));
  const shortIndex = fake.findIndex((item) => item.pid === shortPid);
  if (shortIndex >= 0) fake.splice(shortIndex, 1);
  await new Promise((resolveWait) => setTimeout(resolveWait, 3_000));

  const ignored = [shortPid, oldPid, process.pid];
  assert.equal(
    events.some((event) => event.type === 'process.exited' && ignored.includes(event.meta?.pid as number)),
    false,
    '短命/自身/旧进程不应推送 process.exited',
  );

  for (const pid of [longPid, process.pid, oldPid]) {
    const index = fake.findIndex((item) => item.pid === pid);
    if (index >= 0) fake.splice(index, 1);
  }
  await waitFor(
    () => events.some((event) => event.type === 'process.exited' && event.meta?.pid === longPid),
    5_000,
    '自动发现进程退出事件',
  );
  const event = events.find((item) => item.type === 'process.exited' && item.meta?.pid === longPid)!;
  assert.equal(event.trigger, 'flush');
  assert.match(event.text, /自动发现/);
  assert.match(event.text, /fake-long/);
  assert.equal(event.meta?.autoDiscovered, true);
  assert.equal(event.meta?.exitCode, null);
  assert.ok(calls > 0, '应调用注入的进程源');

  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  assert.equal(
    events.some((event) => event.type === 'process.exited' && ignored.includes(event.meta?.pid as number)),
    false,
    '被忽略的 PID 不应补报',
  );
});

test('own 模式：不列系统进程，也不自动发现进程', async (t) => {
  const fake: SystemProcess[] = [];
  let calls = 0;
  const { events } = await createHarness(t, {
    cfg: { enabled: true, scope: 'own' as const },
    listProcesses: async () => {
      calls += 1;
      return fake;
    },
  });
  const pid = 4_242_010;
  fake.push({ pid, name: 'fake-own.exe', startedAt: Date.now() });
  await new Promise((resolveWait) => setTimeout(resolveWait, 3_600));
  fake.length = 0;
  await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  assert.equal(calls, 0, 'own 模式不应调用进程表来源');
  assert.equal(events.some((event) => event.type === 'process.exited' && event.meta?.pid === pid), false);
});

test('WebUI scope：status/config 带 scope，活 cfg 切换后下一拍生效', async (t) => {
  const cfg = { enabled: true, scope: 'own' as 'own' | 'all' };
  const { world, watchDir, events } = await createHarness(t, { cfg });
  const invoke = world.webUi('zh').invoke!;

  const settings = await invoke('settings', 'config', []) as { scope: string };
  assert.equal(settings.scope, 'own');
  const status = await invoke('settings', 'status', []) as { scope: string };
  assert.equal(status.scope, 'own');

  await writeFile(join(watchDir, 'scope-hot.bin'), Buffer.alloc(64, 7));
  await new Promise((resolveWait) => setTimeout(resolveWait, 600));
  assert.equal(completedFor(events, 'scope-hot.bin').length, 0, 'own 下默认目录文件不报');

  // 框架的 ctx.setConfig 保存后更新活 cfg；这里直接改活 cfg 验证下一拍立即生效。
  cfg.scope = 'all';
  assert.equal(((await invoke('settings', 'status', [])) as { scope: string }).scope, 'all');
  assert.equal(((await invoke('settings', 'config', [])) as { scope: string }).scope, 'all');
  await waitFor(() => completedFor(events, 'scope-hot.bin').length === 1, 5_000, '切 all 后上报默认目录文件');

  cfg.scope = 'own';
  await writeFile(join(watchDir, 'scope-hot-own.bin'), Buffer.alloc(64, 8));
  await new Promise((resolveWait) => setTimeout(resolveWait, 600));
  assert.equal(completedFor(events, 'scope-hot-own.bin').length, 0, '切回 own 后默认目录文件不再报');
});