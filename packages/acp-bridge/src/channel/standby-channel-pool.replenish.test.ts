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
  PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV,
  StandbyChannelPool,
  type StandbyChannelPoolOptions,
  type StandbyLaunchSpec,
} from './standby-channel-pool.js';

function createStubScript(dir: string): string {
  const [p, q] = [path.join(dir, 'standby-stub.mjs'), JSON.stringify];
  fs.writeFileSync(
    p,
    `import rl from 'node:readline';
for (const s of ['SIGTERM','SIGINT']) process.on(s, () => process.exit(0));
const tok=process.env[${q(PRIVATE_ACP_STANDBY_TOKEN_ENV)}]; delete process.env[${q(PRIVATE_ACP_STANDBY_TOKEN_ENV)}];
const emit=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');
if(tok){const d=Number(process.env.SB_D||0);const r=()=>process.env.SB_BAD==='1'?process.stdout.write('not-json\\n'):emit({${q(ACP_STANDBY_READY_MARKER)}:1,pid:process.pid});d>0?setTimeout(r,d):r();const i=rl.createInterface({input:process.stdin,crlfDelay:Infinity});i.once('line',(l)=>{i.close();if(process.env.SB_HOLD==='1')return;const m=JSON.parse(l);if(m[${q(ACP_STANDBY_BIND_MARKER)}]!==1||m.token!==tok){emit({${q(ACP_STANDBY_BOUND_MARKER)}:0,error:'unauthorized'});process.exit(1);}const rec=process.env.SB_REC;if(rec)import('node:fs').then((fs)=>{fs.writeFileSync(rec,JSON.stringify({cwd:m.cwd,envOverrides:m.envOverrides??null,standbyOnlyLightweightBootstrap:m.standbyOnlyLightweightBootstrap??null}));emit({${q(ACP_STANDBY_BOUND_MARKER)}:1});});else emit({${q(ACP_STANDBY_BOUND_MARKER)}:1});});}
else if(process.env.FB_FILE)import('node:fs').then((fs)=>fs.writeFileSync(process.env.FB_FILE,String(process.pid)));
setInterval(()=>{},10_000);`,
  );
  return p;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20))
    if (fn()) return;
  throw new Error('Timed out');
}

describe('StandbyChannelPool replenish, capacity, directBind, and eviction', () => {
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
    return (dirs.push(d), d);
  };
  const makeSpec = (
    standbyCwd: string,
    cliEntry: string,
    extra: NodeJS.ProcessEnv = {},
  ): StandbyLaunchSpec => ({
    execPath: process.execPath,
    cliEntry,
    nodeArgs: [],
    cliArgs: ['--acp'],
    childEnv: { ...process.env, ...extra },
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
    return (pools.push(pool), { pool, registry });
  };
  const readyPool = async (
    spec: StandbyLaunchSpec,
    o: Partial<StandbyChannelPoolOptions> = {},
  ) => {
    const res = makePool(spec, o);
    res.pool.scheduleInitialWarmup();
    expect(await res.pool.waitForReady(5_000)).toBe(true);
    return res;
  };
  const claim = (p: StandbyChannelPool, fp: string, cwd: string) =>
    p.tryClaim({ fingerprint: fp, workspaceCwd: cwd, capabilities: {} });
  const expectSnap = (p: StandbyChannelPool, want: object) =>
    expect(p.snapshot()).toMatchObject(want);
  const waitReady = (p: StandbyChannelPool, started: number) =>
    waitFor(() => {
      const s = p.snapshot();
      return s.state === 'ready' && s.warmupsStarted === started;
    });

  it('honors replenishMode="never" and "idle" (including async exited->idle re-arm and failure recovery)', async () => {
    const dir = makeDir('sb-m-');
    const script = createStubScript(dir);
    const spec = makeSpec(dir, script);
    const fp = computeStandbyFingerprint(spec);
    const { pool: pNever } = await readyPool(spec, {
      initialWarmupDelayMs: 25,
      replenishDelayMs: 10,
    });
    const c1 = await claim(pNever, fp, dir);
    await sleep(70);
    expect(Boolean(c1)).toBe(true);
    expectSnap(pNever, { lastClaimResult: 'hit', warmupsStarted: 1 });
    await c1!.trackedChild.terminate();

    let busy = false;
    const { pool: pIdle } = await readyPool(spec, {
      replenishDelayMs: 20,
      replenishMode: 'idle',
      hasLiveBoundChild: () => busy,
    });
    busy = true;
    const c2 = await claim(pIdle, fp, dir);
    await sleep(70);
    expectSnap(pIdle, { state: 'idle', warmupsStarted: 1 });
    void c2!.trackedChild.exited.then(() => (busy = false));
    await c2!.trackedChild.terminate();
    await waitReady(pIdle, 2);

    let attempt = 0;
    const { pool: recPool, registry: reg } = makePool(spec, {
      resolveLaunchSpec: () =>
        makeSpec(dir, script, attempt++ === 0 ? { SB_BAD: '1' } : {}),
      baseBackoffMs: 25,
      replenishMode: 'idle',
      hasLiveBoundChild: () =>
        reg.committedProcessCount > recPool.standbyOwnedProcessCount,
    });
    recPool.scheduleInitialWarmup();
    expect(await recPool.waitForReady(5_000)).toBe(true);
    expectSnap(recPool, { warmupsStarted: 2, warmupsFailed: 1 });
    process.kill(recPool.snapshot().pid!);
    await waitReady(recPool, 3);
  });

  it('handles capacity 1 vs 0, single-child eviction, directBind envOverrides, and evict({ suppressReplenish: true })', async () => {
    const [dir, wsDir] = [makeDir('sb-c-'), makeDir('sb-w-')];
    const script = createStubScript(dir);
    const budget = resolveDaemonMemoryBudget({
      budgetMb: 1_024,
      availableMemoryMb: 2_048,
    });
    const policy = createChildHeapPolicy({ budget, mode: 'admit' });
    expect(policy.snapshot().maxConcurrentChildren).toBe(1);

    const zeroPolicy = { snapshot: () => ({ maxConcurrentChildren: 0 }) };
    const { pool: zeroPool } = makePool(makeSpec(dir, script), {
      childHeapPolicy:
        zeroPolicy as unknown as StandbyChannelPoolOptions['childHeapPolicy'],
      allowSingleChildCapacity: true,
    });
    zeroPool.scheduleInitialWarmup();
    await sleep(40);
    expectSnap(zeroPool, { state: 'idle', warmupsStarted: 0 });

    const mkEnv = (e: NodeJS.ProcessEnv = {}) => ({
      ...process.env,
      QWEN_CLI_ENTRY: script,
      ...e,
    });
    const reg = new ProcessRegistry();
    regs.push(reg);
    const cases = [
      [{ FV: 'sb' }, true, { FV: 'mm' }, 'miss_fingerprint', 'f1'],
      [{ SB_D: '10000' }, false, {}, 'miss_not_ready', 'f2'],
    ] as const;
    for (const [sbEnv, ready, srcEnv, expected, tag] of cases) {
      const sp = makeSpec(dir, script, { QWEN_CLI_ENTRY: script, ...sbEnv });
      const { pool } = makePool(sp, {
        processRegistry: reg,
        childHeapPolicy: policy,
        allowSingleChildCapacity: true,
      });
      pool.scheduleInitialWarmup();
      if (ready) expect(await pool.waitForReady(5_000)).toBe(true);
      else await waitFor(() => pool.snapshot().state === 'warming');
      const f = path.join(dir, `${tag}.txt`);
      const ch = await createSpawnChannelFactory({
        sourceEnv: mkEnv({ FB_FILE: f, ...srcEnv }),
        processRegistry: reg,
        childHeapPolicy: policy,
        standbyPool: pool,
      })(wsDir);
      expectSnap(pool, { lastClaimResult: expected, evictions: 1 });
      await waitFor(() => fs.existsSync(f));
      await ch.kill();
      await waitFor(() => reg.committedProcessCount === 0);
    }

    const [diag, fbFile] = [[] as string[], path.join(dir, 'fb.txt')];
    const slowSp = makeSpec(dir, script, { SB_D: '5000' });
    const { pool: slowPool, registry: sReg } = makePool(slowSp, {
      readyTimeoutMs: 40,
    });
    slowPool.scheduleInitialWarmup();
    const chFb = await createSpawnChannelFactory({
      sourceEnv: mkEnv({ FB_FILE: fbFile }),
      processRegistry: sReg,
      standbyPool: slowPool,
      consumeDirectBindRequest: () => ({}),
      onDiagnosticLine: (l) => diag.push(l),
    })(dir);
    expect(diag.some((l) => l.includes('directBind wait'))).toBe(true);
    await waitFor(() => fs.existsSync(fbFile));
    await chFb.kill();

    const rec = path.join(dir, 'r1.json');
    const baseEnv = {
      QWEN_CLI_ENTRY: script,
      QWEN_CODE_NO_RELAUNCH: 'true',
      QWEN_CODE_SERVE: '1',
      SB_REC: rec,
      STALE_SB: 'del',
    };
    const { pool, registry } = await readyPool(makeSpec(dir, script, baseEnv));
    const bad =
      'LD_AUDIT DYLD_FORCE_FLAT_NAMESPACE __proto__ QWEN_SERVER_TOKEN QWEN_CODE_PRIVATE_OTHER';
    expect(bad.split(' ').every(isProtectedStandbyEnvKey)).toBe(true);
    expect(isProtectedStandbyEnvKey('WORKSPACE_ONLY_VAR')).toBe(false);
    expect(isProtectedStandbyEnvKey(PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV)).toBe(
      false,
    );
    expect(await claim(pool, 'bad', wsDir)).toBeUndefined();
    expect(pool.snapshot().lastClaimResult).toBe('miss_fingerprint');

    const wsProvenance = JSON.stringify({
      dotEnv: ['EXTRA_WS_VAR'],
      settingsEnv: [],
      workspace: ['EXTRA_WS_VAR'],
    });
    expect(
      computeStandbyFingerprint({
        ...makeSpec(dir, script, baseEnv),
        childEnv: {
          ...baseEnv,
          [PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV]: wsProvenance,
        },
      }),
    ).not.toBe(
      computeStandbyFingerprint({
        ...makeSpec(dir, script, baseEnv),
        childEnv: baseEnv,
      }),
    );

    const srcEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...baseEnv,
      EXTRA_WS_VAR: 'ws-val',
      [PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV]: wsProvenance,
      LD_PRELOAD: '/tmp/b.so',
      NODE_OPTIONS: '--require=blocked',
      PRIVATE_SECRET: 'blocked',
      QWEN_CODE_PRIVATE_OTHER: 'blocked',
    };
    delete srcEnv['STALE_SB'];
    let consumed = false;
    const chDir = await createSpawnChannelFactory({
      sourceEnv: srcEnv,
      processRegistry: registry,
      standbyPool: pool,
      consumeDirectBindRequest: (c) =>
        c === wsDir && !consumed
          ? ((consumed = true), { standbyOnlyLightweightBootstrap: true })
          : undefined,
    })(wsDir);
    expect([consumed, pool.snapshot().lastClaimResult]).toEqual([true, 'hit']);
    await waitFor(() => fs.existsSync(rec));
    expect(JSON.parse(fs.readFileSync(rec, 'utf8'))).toEqual({
      cwd: wsDir,
      envOverrides: {
        EXTRA_WS_VAR: 'ws-val',
        [PRIVATE_RELAUNCH_ENV_PROVENANCE_ENV]: wsProvenance,
        STALE_SB: null,
      },
      standbyOnlyLightweightBootstrap: true,
    });
    await chDir.kill();

    for (const [dly, mode] of [
      [5_000, 'always'],
      [0, 'always'],
      [0, 'idle'],
    ] as const) {
      const opts = {
        initialWarmupDelayMs: dly,
        replenishDelayMs: 25,
        replenishMode: mode,
      };
      const { pool: ep } = makePool(makeSpec(dir, script), opts);
      ep.scheduleInitialWarmup();
      if (dly > 0) {
        const w = ep.waitForReady(5_000);
        await ep.evict({ suppressReplenish: true });
        expect(await w).toBe(false);
      } else {
        expect(await ep.waitForReady(5_000)).toBe(true);
        await (mode === 'idle'
          ? ep.evict({ suppressReplenish: true })
          : Promise.all([ep.evict(), ep.evict({ suppressReplenish: true })]));
        await sleep(80);
        expectSnap(ep, { state: 'idle', warmupsStarted: 1 });
      }
    }

    for (const suppress of [false, true]) {
      const sp = makeSpec(dir, script, { SB_HOLD: '1' });
      const { pool: ap } = await readyPool(sp, {
        replenishDelayMs: 10,
        replenishMode: 'always',
      });
      const ac = new AbortController();
      const pending = ap.tryClaim({
        fingerprint: computeStandbyFingerprint(sp),
        workspaceCwd: dir,
        capabilities: {},
        signal: ac.signal,
      });
      if (suppress) await ap.evict({ suppressReplenish: true });
      ac.abort(new Error('caller-aborted'));
      await expect(pending).rejects.toThrow('caller-aborted');
      if (suppress) {
        await sleep(80);
        expectSnap(ap, { state: 'idle', warmupsStarted: 1 });
      } else await waitReady(ap, 2);
    }
  });
});
