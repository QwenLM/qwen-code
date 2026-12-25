/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChildHeapPolicy } from './child-heap-policy.js';
import { resolveDaemonMemoryBudget } from './daemon-memory-budget.js';
import { ProcessRegistry } from './process-registry.js';
import { createSpawnChannelFactory } from './spawnChannel.js';
import {
  ACP_STANDBY_BIND_MARKER,
  ACP_STANDBY_BOUND_MARKER,
  ACP_STANDBY_READY_MARKER,
  computeStandbyFingerprint,
  isProtectedStandbyEnvKey,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
  StandbyChannelPool,
  type StandbyChannelPoolOptions,
  type StandbyLaunchSpec,
} from './standby-channel-pool.js';

function createStubScript(dir: string): string {
  const p = path.join(dir, 'standby-stub.mjs');
  const T = JSON.stringify(PRIVATE_ACP_STANDBY_TOKEN_ENV);
  const R = JSON.stringify(ACP_STANDBY_READY_MARKER);
  const B = JSON.stringify(ACP_STANDBY_BIND_MARKER);
  const D = JSON.stringify(ACP_STANDBY_BOUND_MARKER);
  fs.writeFileSync(
    p,
    `import rl from 'node:readline';
for (const s of ['SIGTERM','SIGINT']) process.on(s, () => process.exit(0));
const tok = process.env[${T}]; delete process.env[${T}];
if (process.env.STANDBY_FAIL === '1') process.exit(1);
const emit = (o) => process.stdout.write(JSON.stringify(o)+'\\n');
if (tok) { const d = Number(process.env.STANDBY_DELAY_READY_MS || 0); const ready = () => process.env.STANDBY_CORRUPT_READY === '1' ? process.stdout.write('not-json\\n') : emit({ ${R}: 1, pid: process.pid });
  if (d > 0) setTimeout(ready, d); else ready();
  const i = rl.createInterface({ input: process.stdin, crlfDelay: Infinity });
  i.once('line', (l) => { i.close(); const m = JSON.parse(l);
    if (m[${B}] !== 1 || m.token !== tok) { emit({ ${D}: 0, error: 'unauthorized' }); process.exit(1); }
    const rec = process.env.STANDBY_RECORD_FILE;
    if (rec) import('node:fs').then((fs) => { fs.writeFileSync(rec, JSON.stringify({ cwd: m.cwd, envOverrides: m.envOverrides ?? null, standbyOnlyLightweightBootstrap: m.standbyOnlyLightweightBootstrap ?? null })); emit({ ${D}: 1 }); });
    else emit({ ${D}: 1 }); });
} else if (process.env.FALLBACK_READY_FILE) import('node:fs').then((fs) => fs.writeFileSync(process.env.FALLBACK_READY_FILE, String(process.pid)));
setInterval(() => {}, 10_000);`,
    'utf8',
  );
  return p;
}

async function waitFor(fn: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

describe('StandbyChannelPool replenish, waitForReady, single-child capacity, and directBind', () => {
  const dirs: string[] = [];
  const pools: StandbyChannelPool[] = [];
  const regs: ProcessRegistry[] = [];

  afterEach(async () => {
    for (const p of pools.splice(0)) await p.shutdown();
    for (const r of regs.splice(0))
      await r.shutdown().catch(() => r.killAllSync());
    for (const d of dirs.splice(0))
      fs.rmSync(d, { recursive: true, force: true });
  });

  const makeDir = (p: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
    dirs.push(d);
    return d;
  };
  const makeSpec = (
    standbyCwd: string,
    cliEntry: string,
    childEnv: NodeJS.ProcessEnv = { ...process.env },
  ): StandbyLaunchSpec => ({
    execPath: process.execPath,
    cliEntry,
    nodeArgs: [],
    cliArgs: ['--acp'],
    childEnv,
    standbyCwd,
  });
  const makePool = (
    spec: StandbyLaunchSpec,
    o: Partial<StandbyChannelPoolOptions> = {},
  ) => {
    const registry = o.processRegistry ?? new ProcessRegistry();
    if (!regs.includes(registry)) regs.push(registry);
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      resolveLaunchSpec: () => spec,
      initialWarmupDelayMs: 0,
      idleTtlMs: 0,
      replenishMode: 'never',
      ...o,
    });
    pools.push(pool);
    return { pool, registry };
  };
  const singleCapPolicy = () => {
    const p = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({
        budgetMb: 1_024,
        availableMemoryMb: 2_048,
      }),
      mode: 'admit',
    });
    expect(p.snapshot().maxConcurrentChildren).toBe(1);
    return p;
  };

  it('supports waitForReady, snapshot().lastClaimResult, and honors replenishMode="never" on claim and failure', async () => {
    const dir = makeDir('sb-never-');
    const script = createStubScript(dir);
    const spec = makeSpec(dir, script);
    const { pool } = makePool(spec, {
      initialWarmupDelayMs: 30,
      replenishDelayMs: 10,
    });
    pool.scheduleInitialWarmup();
    expect(await pool.waitForReady(5_000)).toBe(true);
    expect(pool.snapshot().lastClaimResult).toBeUndefined();

    const claimed = await pool.tryClaim({
      fingerprint: computeStandbyFingerprint(spec),
      workspaceCwd: dir,
      capabilities: {},
    });
    expect(claimed).toBeDefined();
    expect([pool.lastClaimResult, pool.snapshot().lastClaimResult]).toEqual([
      'hit',
      'hit',
    ]);
    await new Promise((r) => setTimeout(r, 80));
    expect(pool.snapshot()).toMatchObject({ state: 'idle', warmupsStarted: 1 });
    await claimed!.trackedChild.terminate();

    const { pool: failPool } = makePool(
      makeSpec(dir, script, { ...process.env, STANDBY_FAIL: '1' }),
      { baseBackoffMs: 20, replenishMode: 'never' },
    );
    failPool.scheduleInitialWarmup();
    await waitFor(() => failPool.snapshot().warmupsFailed === 1);
    await new Promise((r) => setTimeout(r, 80));
    expect(failPool.snapshot().warmupsStarted).toBe(1);
  });

  it('skips replenish under replenishMode="idle" while hasLiveBoundChild() is true (on claim and failure)', async () => {
    const dir = makeDir('sb-idle-');
    const script = createStubScript(dir);
    let busy = false;
    const spec = makeSpec(dir, script);
    const { pool } = makePool(spec, {
      replenishDelayMs: 20,
      replenishMode: 'idle',
      hasLiveBoundChild: () => busy,
    });
    pool.scheduleInitialWarmup();
    expect(await pool.waitForReady(5_000)).toBe(true);
    busy = true;
    const claimed = await pool.tryClaim({
      fingerprint: computeStandbyFingerprint(spec),
      workspaceCwd: dir,
      capabilities: {},
    });
    expect(claimed).toBeDefined();
    await new Promise((r) => setTimeout(r, 80));
    expect(pool.snapshot()).toMatchObject({ state: 'idle', warmupsStarted: 1 });

    busy = false;
    pool.notifyColdSpawnSucceeded();
    expect(await pool.waitForReady(5_000)).toBe(true);
    expect(pool.snapshot().warmupsStarted).toBe(2);
    await claimed!.trackedChild.terminate();

    let failBusy = false;
    const fSpec = makeSpec(dir, script, { ...process.env, STANDBY_FAIL: '1' });
    const { pool: failPool } = makePool(fSpec, {
      baseBackoffMs: 20,
      replenishMode: 'idle',
      hasLiveBoundChild: () => failBusy,
      resolveLaunchSpec: () => {
        failBusy = true;
        return fSpec;
      },
    });
    failPool.scheduleInitialWarmup();
    await waitFor(() => failPool.snapshot().warmupsFailed === 1);
    await new Promise((r) => setTimeout(r, 80));
    expect(failPool.snapshot().warmupsStarted).toBe(1);
  });

  it('allows warming 1 standby with allowSingleChildCapacity when maxConcurrentChildren === 1', async () => {
    const dir = makeDir('sb-cap-');
    const { pool } = makePool(makeSpec(dir, createStubScript(dir)), {
      childHeapPolicy: singleCapPolicy(),
      allowSingleChildCapacity: true,
    });
    pool.scheduleInitialWarmup();
    expect(await pool.waitForReady(5_000)).toBe(true);
    expect(pool.snapshot().state).toBe('ready');
  });

  it('claims on directBind with mismatched fingerprint, filters protected env keys, and wires consumeDirectBindRequest', async () => {
    const dir = makeDir('sb-dir-');
    const wsDir = makeDir('sb-ws-');
    const script = createStubScript(dir);
    const rec1 = path.join(dir, 'r1.json');
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: script,
      STANDBY_RECORD_FILE: rec1,
      SHARED_KEY: 'same',
      STALE_STANDBY_ONLY: 'del',
    };
    const { pool } = makePool(makeSpec(dir, script, baseEnv));
    pool.scheduleInitialWarmup();
    expect(await pool.waitForReady(5_000)).toBe(true);

    for (const k of [
      'LD_AUDIT',
      'LD_DEBUG',
      'DYLD_FORCE_FLAT_NAMESPACE',
      'DYLD_FRAMEWORK_PATH',
      '__proto__',
    ]) {
      expect(isProtectedStandbyEnvKey(k)).toBe(true);
    }
    expect(isProtectedStandbyEnvKey('WORKSPACE_ONLY_VAR')).toBe(false);

    const miss = await pool.tryClaim({
      fingerprint: 'bad',
      workspaceCwd: wsDir,
      capabilities: {},
    });
    expect([miss, pool.snapshot().lastClaimResult]).toEqual([
      undefined,
      'miss_fingerprint',
    ]);

    const targetEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      WORKSPACE_ONLY_VAR: 'from-ws',
      NODE_OPTIONS: '--require=blocked',
      PRIVATE_TEST_SECRET: 'blocked',
      QWEN_SERVER_TOKEN: 'blocked',
      QWEN_DAEMON_TOKEN: 'blocked',
      LD_PRELOAD: '/tmp/b.so',
      LD_AUDIT: '/tmp/a.so',
      DYLD_FORCE_FLAT_NAMESPACE: '1',
    };
    delete targetEnv['STALE_STANDBY_ONLY'];
    const claimed = await pool.tryClaim({
      fingerprint: 'bad',
      workspaceCwd: wsDir,
      capabilities: {},
      directBind: true,
      targetChildEnv: targetEnv,
      standbyOnlyLightweightBootstrap: true,
    });
    expect(claimed).toBeDefined();
    expect(pool.snapshot().lastClaimResult).toBe('hit');
    await waitFor(() => fs.existsSync(rec1));
    expect(JSON.parse(fs.readFileSync(rec1, 'utf8'))).toEqual({
      cwd: wsDir,
      envOverrides: { WORKSPACE_ONLY_VAR: 'from-ws', STALE_STANDBY_ONLY: null },
      standbyOnlyLightweightBootstrap: true,
    });
    await claimed!.trackedChild.terminate();

    const rec2 = path.join(dir, 'r2.json');
    const spawnEnv = { ...baseEnv, STANDBY_RECORD_FILE: rec2 };
    const { pool: sp, registry } = makePool(makeSpec(dir, script, spawnEnv), {
      initialWarmupDelayMs: 30,
    });
    sp.scheduleInitialWarmup();
    let consumed = false;
    const ch = await createSpawnChannelFactory({
      sourceEnv: { ...spawnEnv, EXTRA_WS_VAR: 'ws-val' },
      processRegistry: registry,
      standbyPool: sp,
      consumeDirectBindRequest: (cwd) =>
        cwd === wsDir && !consumed
          ? ((consumed = true), { standbyOnlyLightweightBootstrap: true })
          : undefined,
    })(wsDir);
    expect([consumed, sp.snapshot().lastClaimResult]).toEqual([true, 'hit']);
    await waitFor(() => fs.existsSync(rec2));
    expect(JSON.parse(fs.readFileSync(rec2, 'utf8'))).toMatchObject({
      cwd: wsDir,
      envOverrides: { EXTRA_WS_VAR: 'ws-val' },
      standbyOnlyLightweightBootstrap: true,
    });
    await ch.kill();
  });

  it('evicts unclaimable ready or warming standby under maxConcurrentChildren === 1 without deadlocking', async () => {
    const dir = makeDir('sb-c1-');
    const wsDir = makeDir('sb-c1w-');
    const script = createStubScript(dir);
    const registry = new ProcessRegistry();
    regs.push(registry);
    const policy = singleCapPolicy();
    const run = async (
      sbEnv: NodeJS.ProcessEnv,
      waitState: 'ready' | 'warming',
      srcEnv: NodeJS.ProcessEnv,
      expected: 'miss_fingerprint' | 'miss_not_ready',
      readyFile: string,
    ) => {
      const { pool } = makePool(
        makeSpec(dir, script, {
          ...process.env,
          QWEN_CLI_ENTRY: script,
          ...sbEnv,
        }),
        {
          processRegistry: registry,
          childHeapPolicy: policy,
          allowSingleChildCapacity: true,
        },
      );
      pool.scheduleInitialWarmup();
      if (waitState === 'ready')
        expect(await pool.waitForReady(5_000)).toBe(true);
      else await waitFor(() => pool.snapshot().state === 'warming');
      const ch = await createSpawnChannelFactory({
        sourceEnv: {
          ...process.env,
          QWEN_CLI_ENTRY: script,
          FALLBACK_READY_FILE: readyFile,
          ...srcEnv,
        },
        processRegistry: registry,
        childHeapPolicy: policy,
        standbyPool: pool,
      })(wsDir);
      expect(pool.snapshot()).toMatchObject({
        lastClaimResult: expected,
        evictions: 1,
      });
      expect(ch.pid).toBeGreaterThan(0);
      await waitFor(() => fs.existsSync(readyFile));
      await ch.kill();
      await waitFor(() => registry.committedProcessCount === 0);
    };
    await run(
      { FINGERPRINT_VARIANT: 'sb' },
      'ready',
      { FINGERPRINT_VARIANT: 'mm' },
      'miss_fingerprint',
      path.join(dir, 'f1.txt'),
    );
    await run(
      { STANDBY_DELAY_READY_MS: '10000' },
      'warming',
      {},
      'miss_not_ready',
      path.join(dir, 'f2.txt'),
    );
  });

  it('recovers from warmup failure and unexpected exit under replenishMode="idle" with real committedProcessCount predicate', async () => {
    const dir = makeDir('sb-recover-');
    const script = createStubScript(dir);
    const registry = new ProcessRegistry();
    regs.push(registry);
    let attempt = 0;
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      resolveLaunchSpec: () =>
        makeSpec(dir, script, {
          ...process.env,
          ...(attempt++ === 0 ? { STANDBY_CORRUPT_READY: '1' } : {}),
        }),
      initialWarmupDelayMs: 0,
      baseBackoffMs: 30,
      idleTtlMs: 0,
      replenishMode: 'idle',
      hasLiveBoundChild: () =>
        registry.committedProcessCount > pool.standbyOwnedProcessCount,
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();

    expect(await pool.waitForReady(5_000)).toBe(true);
    expect(pool.snapshot()).toMatchObject({
      state: 'ready',
      warmupsStarted: 2,
      warmupsFailed: 1,
      consecutiveFailures: 0,
    });
    expect(pool.standbyOwnedProcessCount).toBe(1);

    process.kill(pool.snapshot().pid!);
    await waitFor(
      () =>
        pool.snapshot().warmupsStarted === 3 &&
        pool.snapshot().state === 'ready',
    );
    expect(pool.snapshot()).toMatchObject({
      warmupsFailed: 2,
      consecutiveFailures: 0,
    });
  });

  it('evict({ suppressReplenish: true }) suppresses replenish across failure teardown, evictInFlight join, and timer cancel', async () => {
    const dir = makeDir('sb-suppress-');
    const script = createStubScript(dir);
    const { pool } = makePool(makeSpec(dir, script), {
      initialWarmupDelayMs: 5_000,
      replenishDelayMs: 25,
      baseBackoffMs: 25,
      replenishMode: 'always',
    });
    pool.scheduleInitialWarmup();
    const waitOnTimer = pool.waitForReady(5_000);
    await pool.evict({ suppressReplenish: true });
    expect(await waitOnTimer).toBe(false);

    const { pool: p2 } = makePool(
      makeSpec(dir, script, { ...process.env, STANDBY_CORRUPT_READY: '1' }),
      { initialWarmupDelayMs: 0, baseBackoffMs: 25, replenishMode: 'always' },
    );
    p2.scheduleInitialWarmup();
    await waitFor(() => p2.snapshot().warmupsStarted === 1);
    await p2.evict({ suppressReplenish: true });
    await new Promise((r) => setTimeout(r, 90));
    expect(p2.snapshot()).toMatchObject({ state: 'idle', warmupsStarted: 1 });

    const { pool: p3 } = makePool(makeSpec(dir, script), {
      initialWarmupDelayMs: 0,
      replenishDelayMs: 25,
      replenishMode: 'always',
    });
    p3.scheduleInitialWarmup();
    expect(await p3.waitForReady(5_000)).toBe(true);
    await Promise.all([p3.evict(), p3.evict({ suppressReplenish: true })]);
    await new Promise((r) => setTimeout(r, 90));
    expect(p3.snapshot()).toMatchObject({ state: 'idle', warmupsStarted: 1 });
  });
});
