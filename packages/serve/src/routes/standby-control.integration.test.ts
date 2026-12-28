/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelFactoryStartupContext } from '@qwen-code/acp-bridge/channel';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createSpawnChannelFactory } from '@qwen-code/acp-bridge/spawnChannel';
import { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import { TrustLevel } from '@qwen-code/settings/config/trustedFolders.js';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import { createServeStandbyRuntimeBridge } from '../standby/run-serve-helpers.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { createWorkspaceTrustReconciler } from '../workspace-trust-reconciler.js';
import type { StandbyBindStateReader } from './standby-control.js';
import {
  authed,
  bindCode,
  bindCwd,
  createStandbyStubScript,
  createTempDirTracker,
  deferred,
  makeRemovalDeps,
  makeStandbyRuntime as makeRt,
  makeStandbyServeApp as mkApp,
  runtimeFactory,
} from './__tests__/standby-control-fixture.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;
const [T, N] = [TrustLevel.TRUST_FOLDER, TrustLevel.DO_NOT_TRUST];
const STATIC_REM = 'static_workspace_removal_forbidden';
const TRUST_FIXED = 'standby_bound_trust_fixed';
const ALREADY_BOUND = 'STANDBY_ALREADY_BOUND';

describe('createServeApp({ standbyOnly: true }) integration regressions', () => {
  const { makeDir, cleanup } = createTempDirTracker();
  const [pools, regs]: [StandbyChannelPool[], ProcessRegistry[]] = [[], []];

  afterEach(async () => {
    for (const p of pools.splice(0)) await p.shutdown();
    for (const r of regs.splice(0))
      await r.shutdown().catch(() => r.killAllSync());
    cleanup();
  });

  const makeLiveSetup = (dly: number, failCwd?: string, initDly?: number) => {
    const [pDir, sDir, reg] = [
      makeDir('p-'),
      makeDir('s-'),
      new ProcessRegistry(),
    ];
    const script = createStandbyStubScript(sDir);
    regs.push(reg);
    const childEnv = { ...process.env, QWEN_CLI_ENTRY: script };
    const spec = {
      execPath: process.execPath,
      cliEntry: script,
      nodeArgs: [],
      cliArgs: ['--acp'],
      childEnv,
      standbyCwd: sDir,
    };
    const standbyBridge = createServeStandbyRuntimeBridge(true);
    const poolOpts = standbyBridge.getStandbyPoolOptions(
      { standbyReplenish: 'idle' } as never,
      false,
      undefined,
    );
    const pool = new StandbyChannelPool({
      processRegistry: reg,
      resolveLaunchSpec: () => spec,
      initialWarmupDelayMs: 0,
      replenishDelayMs: dly,
      idleTtlMs: 0,
      replenishMode: poolOpts.standbyReplenish,
      hasLiveBoundChild: poolOpts.hasLiveBoundChild,
    });
    pools.push(pool);
    const factory = createSpawnChannelFactory({
      sourceEnv: childEnv,
      processRegistry: reg,
      ...standbyBridge.getChannelFactoryOptions(pool),
    });
    const bridgeDeps = standbyBridge.getServeAppDeps(pool, async () => {});
    const { app, registry, bindState } = mkApp(pDir, {
      standbyPool: pool,
      registerPendingDirectBind: bridgeDeps.registerPendingDirectBind,
      onStandbyBindStateReady: bridgeDeps.onStandbyBindStateReady,
      createWorkspaceRuntime: async (cwd, o) => {
        let ch: Awaited<ReturnType<typeof factory>> | undefined;
        return makeRt(cwd, {
          primary: false,
          ...o,
          preheatImpl: async () => {
            ch = await factory(cwd);
            if (initDly) await sleep(initDly);
            if (cwd === failCwd) throw new Error('post-claim fail');
            return ch.pid;
          },
          shutdownImpl: async () => (await ch?.kill(), (ch = undefined)),
        });
      },
    });
    standbyBridge.bindLiveChildCheck(reg, pool, registry);
    const primaryFactory = standbyBridge.wrapPrimaryChannelFactory(
      createSpawnChannelFactory({
        sourceEnv: { ...childEnv, PRIMARY_OVERLAY_ENV: 'primary-overlay' },
        processRegistry: reg,
        ...standbyBridge.getChannelFactoryOptions(pool),
      }),
      pDir,
      () => registry.primary,
    );
    return {
      app,
      pool,
      registry,
      reg,
      bindState,
      pDir,
      standbyBridge,
      bridgeDeps,
      primaryFactory,
    };
  };

  it('C1: blocks duplicate replenish during slow init and recovers cleanly after failed claim', async () => {
    const slow = makeLiveSetup(25, undefined, 80);
    slow.pool.scheduleInitialWarmup();
    expect(await slow.pool.waitForReady(5_000)).toBe(true);
    expect((await bindCwd(slow.app, makeDir('s-'))).status).toBe(200);
    await sleep(80);
    expect(slow.pool.snapshot()).toMatchObject({
      warmupsStarted: 1,
      claimsSucceeded: 1,
      state: 'idle',
    });

    const failDir = makeDir('f-');
    const early = makeLiveSetup(0, failDir);
    early.pool.scheduleInitialWarmup();
    expect((await bindCwd(early.app, failDir)).status).toBe(500);
    const retry = await bindCwd(early.app, makeDir('ok-'));
    await sleep(60);
    const s = early.pool.snapshot();
    expect(retry.status).toBe(200);
    expect(retry.body.acpPid).toBeGreaterThan(0);
    expect(early.bindState?.isBound()).toBe(true);
    expect([s.claimsSucceeded, s.warmupsStarted]).toEqual([2, 2]);
  });
  it('C2/C3/C4: guards existing runtimes, isolates rollback, drains shutdown, and serializes /workspaces vs bind', async () => {
    const [pDir, liveDir, untrustedDir, closedDir, failDir, boundDir] = 'plucfb'
      .split('')
      .map((k) => makeDir(k));
    const sec = (d: string, o = {}) => makeRt(d, { primary: false, ...o });
    const closedRt = sec(closedDir!, { provenance: 'existing' });
    closedRt.generationGuard!.close();
    const reg = createWorkspaceRegistry([
      makeRt(pDir!, { primary: true }),
      sec(liveDir!, { provenance: 'live-conversation' }),
      sec(untrustedDir!, { trusted: false, provenance: 'existing' }),
      closedRt,
    ]);
    const [disposeRt, disposeUnpub] = [vi.fn(), vi.fn()];
    const { app } = mkApp(pDir!, {
      workspaceRegistry: reg,
      ...makeRemovalDeps(reg, disposeRt),
      disposeUnpublishedWorkspaceRuntime: disposeUnpub,
      createWorkspaceRuntime: runtimeFactory(async (c) => {
        if (c === failDir) throw new Error('fail');
        return 7171;
      }),
    });
    expect(await bindCode(app, liveDir!)).toBe(
      'conversation_workspace_reserved',
    );
    expect(await bindCode(app, closedDir!)).toBe('WORKSPACE_UNAVAILABLE');
    expect((await bindCwd(app, untrustedDir!)).status).toBe(403);
    expect((await bindCwd(app, failDir!)).status).toBe(500);
    expect(disposeUnpub).toHaveBeenCalledTimes(1);
    expect(disposeRt).not.toHaveBeenCalled();
    expect((await bindCwd(app, boundDir!)).status).toBe(200);
    const delB = await authed(app, 'delete', `/workspaces/${enc(boundDir!)}`);
    expect(delB.body.code).toBe(STATIC_REM);
    const [dT, sDrain, gDrain] = [makeDir('dt-'), deferred(), deferred()];
    const { app: dApp, registry: dReg } = mkApp(makeDir('dp-'), {
      createWorkspaceRuntime: runtimeFactory(
        async () => (sDrain.resolve(), await gDrain.promise, 8282),
      ),
    });
    const lc = getServeAppLifecycle(dApp);
    lc.bindListenerless();
    const inFlight = bindCwd(dApp, dT).then((r) => r);
    await sDrain.promise;
    const closing = lc.close();
    gDrain.resolve();
    const [bRes] = await Promise.all([inFlight, closing]);
    expect(bRes.status).toBe(503);
    expect(bRes.body.code).toBe('daemon_shutting_down');
    expect(dReg.getByWorkspaceCwd(dT)).toBeUndefined();
    const [dirA, dirB] = [makeDir('a-'), makeDir('b-')];
    const childA = path.join(dirA, 'child');
    fs.mkdirSync(childA);
    for (const bindFirst of [true, false]) {
      const [s, g] = [deferred(), deferred()];
      const prov = bindFirst ? 'standby-bound' : 'existing';
      const { app: cApp, registry: cReg } = mkApp(
        makeDir('cp-'),
        {
          createWorkspaceRuntime: async (cwd, o) => {
            if (o.provenance === prov) {
              s.resolve();
              await g.promise;
              if (bindFirst) throw new Error('rb');
            }
            return makeRt(cwd, { primary: false, pid: 9494, ...o });
          },
        },
        { maxRegisteredWorkspaces: 2 },
      );
      const postWs = (c: string) =>
        authed(cApp, 'post', '/workspaces', { cwd: c });
      const first = (bindFirst ? bindCwd(cApp, dirA) : postWs(dirA)).then(
        (r) => r,
      );
      await s.promise;
      const probe = async (c: string) =>
        (await (bindFirst ? postWs(c) : bindCwd(cApp, c))).body.code;
      const dup = bindFirst
        ? 'workspace_exists'
        : 'workspace_registration_in_progress';
      expect(await probe(dirA)).toBe(dup);
      expect(await probe(childA)).toBe('workspace_nested');
      expect(await probe(dirB)).toBe('workspace_limit_reached');
      g.resolve();
      const want = bindFirst ? [500, 1] : [201, 2];
      expect([(await first).status, cReg.listManaged().length]).toEqual(want);
    }
  });

  it('virtual readiness, existing-entry pinning during binding/bound, lazy reload bind, and reconciler replace() race', async () => {
    const [pDir, failDir, secDir, other1, p2, w2, rp, rs] = 'pfso2wqr'
      .split('')
      .map((k) => makeDir(k));
    let poolReady = true;
    const [started, gate] = [deferred(), deferred()];
    const secRt = makeRt(secDir!, {
      primary: false,
      provenance: 'existing',
      pid: 6161,
      preheatImpl: async () => (started.resolve(), await gate.promise, 6161),
    });
    const reg = createWorkspaceRegistry([
      makeRt(pDir!, { primary: true }),
      secRt,
    ]);
    const { app, primary, bindState } = mkApp(pDir!, {
      workspaceRegistry: reg,
      ...makeRemovalDeps(reg),
      standbyPool: {
        snapshot: () => ({ state: poolReady ? 'ready' : 'idle' }),
        waitForReady: async () => false,
      } as unknown as StandbyChannelPool,
      createWorkspaceRuntime: runtimeFactory(async (c) => {
        if (c === failDir) {
          poolReady = false;
          throw new Error('fail');
        }
      }),
    });
    const pUrl = `/workspaces/${enc(pDir!)}`;
    const [stUrl, ensUrl, secUrl] = [
      `${pUrl}/runtime/status`,
      `${pUrl}/runtime/ensure`,
      `/workspaces/${enc(secDir!)}`,
    ];
    const cold = { state: 'starting', runtimeLive: false, runtimeEpoch: 0 };
    const idle = { state: 'idle', runtimeLive: true, runtimeEpoch: 1 };
    expect((await authed(app, 'get', stUrl)).body).toMatchObject(idle);
    expect((await bindCwd(app, failDir!)).status).toBe(500);
    expect((await authed(app, 'get', stUrl)).body).toMatchObject(cold);

    const bindReq = bindCwd(app, secDir!).then((r) => r);
    await started.promise;
    expect((await authed(app, 'get', stUrl)).body).toMatchObject(cold);
    expect(bindState?.isPinnedWorkspaceCwd(secDir!)).toBe(true);
    expect(bindState?.isBoundWorkspaceCwd(secDir!)).toBe(false);
    expect((await authed(app, 'delete', secUrl)).body.code).toBe(STATIC_REM);
    let ensureDone = false;
    const ensReq = authed(app, 'post', ensUrl).then(
      (r) => ((ensureDone = true), r),
    );
    await sleep(25);
    expect(ensureDone).toBe(false);
    gate.resolve();
    expect((await bindReq).status).toBe(200);
    expect((await ensReq).body).toMatchObject(idle);
    expect(primary.bridge.preheat).not.toHaveBeenCalled();

    const caps = await authed(app, 'get', '/capabilities');
    const ws = caps.body.workspaces as Array<{
      cwd: string;
      removable?: boolean;
    }>;
    const reqTr = await authed(app, 'post', `${secUrl}/trust/request`, {
      desiredState: 'untrusted',
    });
    const grTr = await authed(app, 'post', `${secUrl}/trust/grant`);
    expect(ws.find((w) => w.cwd === secDir)?.removable).toBe(false);
    expect((await authed(app, 'delete', secUrl)).body.code).toBe(STATIC_REM);
    expect([reqTr.body.code, grTr.body.code]).toEqual([
      TRUST_FIXED,
      TRUST_FIXED,
    ]);

    const runRec = (
      registry: ReturnType<typeof createWorkspaceRegistry>,
      revision: string,
      trustedFolders: Record<string, TrustLevel>,
      bs?: StandbyBindStateReader,
      extra: Partial<Parameters<typeof createWorkspaceTrustReconciler>[0]> = {},
      onBuild?: (cwd: string, trusted: boolean) => Promise<void> | void,
    ) => {
      const snap = {
        revision,
        folderTrustEnabled: true,
        ideTrust: undefined,
        trustedFolders,
      };
      const noop = async () => {};
      return createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => snap,
        isStandbyBoundWorkspace: (c) => bs?.isBoundWorkspaceCwd(c) === true,
        buildRuntime: async ({ entry: e, trusted, generationGuard }) => (
          await onBuild?.(e.workspaceCwd, trusted),
          {
            ...makeRt(e.workspaceCwd, { primary: e.primary, trusted }),
            generationGuard,
          }
        ),
        drainRuntime: noop,
        disposeRuntime: noop,
        ...extra,
      }).reconcile(snap);
    };
    const drain = vi.fn();
    const f1 = { [pDir!]: T, [secDir!]: N };
    await runRec(reg, 'rev-3', f1, bindState, { drainRuntime: drain });
    expect(drain).not.toHaveBeenCalled();
    expect(reg.getByWorkspaceCwd(secDir!)).toBe(secRt);

    const events: string[] = [];
    const pRt1 = makeRt(pDir!, {
      primary: true,
      pid: 3030,
      onReloadDaemonEnv: () => events.push('env'),
      preheatImpl: async () => (events.push('preheat'), 3030),
    });
    const app1 = mkApp(pDir!, {
      workspaceRegistry: createWorkspaceRegistry([pRt1]),
    }).app;
    const rl1 = await authed(app1, 'post', `${pUrl}/reload`, {});
    expect(rl1.status).toBe(200);
    expect(rl1.body).toMatchObject({
      runtimeEnvironmentApplied: true,
      childReloaded: true,
    });
    expect(events).toEqual(['env', 'preheat']);
    expect(await bindCode(app1, other1!)).toBe(ALREADY_BOUND);
    const rf = runtimeFactory(undefined, 4040);
    const p2Url = `/workspaces/${enc(p2!)}`;
    const app2S = mkApp(p2!, { createWorkspaceRuntime: rf });
    expect((await bindCwd(app2S.app, w2!)).status).toBe(200);
    const rl2 = await authed(app2S.app, 'post', `${p2Url}/reload`, {});
    expect(rl2.status).toBe(200);
    expect(app2S.primary.bridge.preheat).not.toHaveBeenCalled();
    expect(rl2.body).toMatchObject({
      runtimeEnvironmentApplied: true,
      childReloaded: false,
      childError: 'ACP child not running',
    });
    const mkRace = (fail: boolean) => {
      const [st, gt] = [deferred(), deferred()];
      const rtS = makeRt(rs!, {
        primary: false,
        provenance: 'existing',
        pid: 6262,
        preheatImpl: async () => {
          st.resolve();
          await gt.promise;
          if (fail) throw new Error('bind-fail');
          return 6262;
        },
      });
      const rReg = createWorkspaceRegistry([
        makeRt(rp!, { primary: true, trusted: false }),
        rtS,
      ]);
      const { app: rApp, bindState: bs } = mkApp(rp!, {
        workspaceRegistry: rReg,
      });
      return { st, gt, rtS, rReg, rApp, bs };
    };
    const [bFail, builtFail] = [mkRace(true), [] as string[]];
    const failBind = bindCwd(bFail.rApp, rs!).then((r) => r);
    await bFail.st.promise;
    const fRev = { [rp!]: N, [rs!]: N };
    const onFail = (c: string, t: boolean) => void builtFail.push(`${c}:${t}`);
    await runRec(bFail.rReg, 'rev-revoke', fRev, bFail.bs, {}, onFail);
    bFail.gt.resolve();
    expect((await failBind).status).toBe(500);
    expect(builtFail).toEqual([`${rs}:false`]);
    expect(bFail.rReg.getByWorkspaceCwd(rs!)?.trusted).toBe(false);
    const [bOk, builtOk] = [mkRace(false), [] as string[]];
    const okBind = bindCwd(bOk.rApp, rs!).then((r) => r);
    await bOk.st.promise;
    const fOk = { [rp!]: T, [rs!]: T };
    const raceOpts = {
      materializationKey: ({ entry }: { entry: { workspaceCwd: string } }) =>
        entry.workspaceCwd === rs ? 'v2' : 'true',
      isTrustDecrease: () => false,
    };
    const onOk = async (c: string) => {
      builtOk.push(c);
      if (c === rp) {
        bOk.gt.resolve();
        expect((await okBind).status).toBe(200);
      }
    };
    await runRec(bOk.rReg, 'rev-race', fOk, bOk.bs, raceOpts, onOk);
    expect(builtOk).toEqual([rp]);
    expect(bOk.rReg.getByWorkspaceCwd(rs!)).toBe(bOk.rtS);
    const rev = bOk.rReg.getManagedEntryByWorkspaceCwd(rs!)?.appliedRevision;
    expect(rev).toBe('rev-race');
    const a = mkApp(p2!, { createWorkspaceRuntime: rf });
    const lFail = a.bindState!.beginPrimarySpawnLatch(p2!)!;
    expect(await bindCode(a.app, w2!)).toBe(ALREADY_BOUND);
    lFail.rollback();
    expect((await bindCwd(a.app, w2!)).status).toBe(200);
    const [wSt, wGt] = [deferred(), deferred()];
    const waitPool = {
      snapshot: () => ({ state: 'idle' }),
      waitForReady: async () => (wSt.resolve(), await wGt.promise, true),
    } as unknown as StandbyChannelPool;
    const b = mkApp(p2!, { createWorkspaceRuntime: rf, standbyPool: waitPool });
    const ensUrl2 = `${p2Url}/runtime/ensure`;
    const ensClosed = authed(b.app, 'post', ensUrl2).then((r) => r);
    await wSt.promise;
    b.primary.generationGuard!.close();
    wGt.resolve();
    expect((await ensClosed).status).toBe(503);
    const checkReject = async (
      s: ReturnType<typeof mkApp>,
      status: number,
      setup?: () => Promise<void> | void,
      getRt = () => s.primary,
    ) => {
      const hit = deferred();
      const wrap = express()
        .use((_q, _r, n) => (hit.resolve(), n()))
        .use(s.app);
      const latch = s.bindState!.beginPrimarySpawnLatch(p2!, getRt)!;
      const coalesced = bindCwd(wrap, p2!).then((r) => r);
      await hit.promise;
      await new Promise((r) => setImmediate(r));
      const pending = setup?.();
      latch.commit(7890);
      await pending;
      expect((await coalesced).status).toBe(status);
      expect(s.bindState!.isBound()).toBe(false);
    };
    await checkReject(b, 409);
    const uReg = createWorkspaceRegistry([
      makeRt(p2!, { primary: true, trusted: false }),
    ]);
    await checkReject(mkApp(p2!, { workspaceRegistry: uReg }), 403);
    const cl = mkApp(p2!, { createWorkspaceRuntime: rf });
    await checkReject(cl, 503, () => cl.bindState!.sealAndWait());
    const okReg = createWorkspaceRegistry([
      makeRt(p2!, { primary: true, pid: 7890 }),
    ]);
    const ok = mkApp(p2!, {
      workspaceRegistry: okReg,
      createWorkspaceRuntime: rf,
    });
    const stale = makeRt(p2!, { primary: true });
    await checkReject(ok, 409, undefined, () => stale);
    await ok.primary.bridge.preheat();
    ok.bindState!.beginPrimarySpawnLatch(p2!, () => ok.primary)!.commit(7890);
    expect(await bindCode(ok.app, w2!)).toBe(ALREADY_BOUND);
    expect((await bindCwd(ok.app, p2!)).body.acpPid).toBe(7890);
  });

  it('disables virtual primary readiness after primary itself binds, while preserving virtual readiness when a secondary workspace binds', async () => {
    const [pDir, pDir2, secDir] = [
      makeDir('vp-'),
      makeDir('vp2-'),
      makeDir('vs-'),
    ];
    const readyPool = {
      snapshot: () => ({ state: 'ready' }),
      waitForReady: async () => true,
    } as unknown as StandbyChannelPool;

    // 1. Primary itself binds, then its real child exits -> must report real runtimeLive: false and re-ensure via coordinator.
    const primaryApp = mkApp(pDir, { standbyPool: readyPool });
    const pUrl = `/workspaces/${enc(pDir)}`;
    expect((await bindCwd(primaryApp.app, pDir)).status).toBe(200);
    expect(primaryApp.primary.bridge.preheat).toHaveBeenCalledTimes(1);
    expect(
      (await authed(primaryApp.app, 'get', `${pUrl}/runtime/status`)).body,
    ).toMatchObject({
      runtimeLive: true,
      runtimeEpoch: 1,
    });

    await primaryApp.primary.bridge.shutdown?.();
    const afterExit = await authed(
      primaryApp.app,
      'get',
      `${pUrl}/runtime/status`,
    );
    expect(afterExit.status).toBe(200);
    expect(afterExit.body).toMatchObject({
      state: 'cold',
      runtimeLive: false,
      runtimeEpoch: 1,
    });

    const reEnsure = await authed(
      primaryApp.app,
      'post',
      `${pUrl}/runtime/ensure`,
    );
    expect(reEnsure.status).toBe(200);
    expect(reEnsure.body).toMatchObject({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 2,
    });
    expect(primaryApp.primary.bridge.preheat).toHaveBeenCalledTimes(2);

    // 2. Secondary workspace binds (primary NOT bound) -> primary MUST keep virtual runtimeLive: true without preheating primary.
    const secApp = mkApp(pDir2, {
      standbyPool: readyPool,
      createWorkspaceRuntime: runtimeFactory(undefined, 9191),
    });
    const p2Url = `/workspaces/${enc(pDir2)}`;
    expect((await bindCwd(secApp.app, secDir)).status).toBe(200);
    const secPrimaryStatus = await authed(
      secApp.app,
      'get',
      `${p2Url}/runtime/status`,
    );
    expect(secPrimaryStatus.status).toBe(200);
    expect(secPrimaryStatus.body).toMatchObject({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    });
    const secPrimaryEnsure = await authed(
      secApp.app,
      'post',
      `${p2Url}/runtime/ensure`,
    );
    expect(secPrimaryEnsure.status).toBe(200);
    expect(secPrimaryEnsure.body).toMatchObject({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    });
    expect(secApp.primary.bridge.preheat).not.toHaveBeenCalled();
  });

  it('unblocks idle replenishment after bound child exit and revives via repeat same-directory bind', async () => {
    const [boundDir, otherDir] = [makeDir('rb-'), makeDir('ro-')];
    const live = makeLiveSetup(0);
    live.pool.scheduleInitialWarmup();
    expect(await live.pool.waitForReady(5_000)).toBe(true);

    const first = await bindCwd(live.app, boundDir);
    expect(first.status).toBe(200);
    const firstPid = first.body.acpPid as number;
    expect(firstPid).toBeGreaterThan(0);
    expect(live.bindState?.isBound()).toBe(true);
    await sleep(60);
    expect(live.pool.snapshot()).toMatchObject({
      warmupsStarted: 1,
      claimsSucceeded: 1,
      state: 'idle',
    });

    const boundRt = live.registry.getByWorkspaceCwd(boundDir)!;
    await boundRt.bridge.shutdown?.();
    expect(boundRt.bridge.isChannelLive()).toBe(false);
    expect(live.bindState?.isBound()).toBe(true);
    expect(await bindCode(live.app, otherDir)).toBe(ALREADY_BOUND);

    await vi.waitFor(
      () => {
        expect(live.pool.snapshot()).toMatchObject({
          state: 'ready',
          warmupsStarted: 2,
        });
      },
      { timeout: 5_000 },
    );
    const replenishedPid = live.pool.snapshot().pid!;
    expect(replenishedPid).toBeGreaterThan(0);
    expect(replenishedPid).not.toBe(firstPid);

    const revived = await bindCwd(live.app, boundDir);
    expect(revived.status).toBe(200);
    expect(revived.body).toMatchObject({
      bound: true,
      workspaceCwd: boundDir,
      acpPid: replenishedPid,
    });
    expect(live.pool.snapshot().claimsSucceeded).toBe(2);
    expect(await bindCode(live.app, otherDir)).toBe(ALREADY_BOUND);
  });

  it('returns fresh PID when bound child is replaced, coalesces revival on exit, keeps pin on failure, and fails closed if guard closes', async () => {
    const [pDir, dirA, dirB] = [makeDir('rp-'), makeDir('ra-'), makeDir('rb-')];
    const revive: {
      nextPid: number;
      shouldFail: boolean;
      gate?: ReturnType<typeof deferred>;
      started?: ReturnType<typeof deferred>;
    } = { nextPid: 4217, shouldFail: false };
    const { app, registry, bindState } = mkApp(pDir, {
      createWorkspaceRuntime: runtimeFactory(async () => {
        revive.started?.resolve();
        if (revive.gate) await revive.gate.promise;
        if (revive.shouldFail) throw new Error('secret-revival-failure');
        return revive.nextPid;
      }),
    });

    const initial = await bindCwd(app, dirA);
    expect(initial.status).toBe(200);
    expect(initial.body.acpPid).toBe(4217);
    const rt = registry.getByWorkspaceCwd(dirA)!;

    // External replacement yields new PID 8741 -> repeat bind reports 8741 without re-preheating.
    await rt.bridge.shutdown?.();
    revive.nextPid = 8741;
    await rt.bridge.preheat();
    expect(rt.bridge.preheat).toHaveBeenCalledTimes(2);
    const afterReplace = await bindCwd(app, dirA);
    expect(afterReplace.status).toBe(200);
    expect(afterReplace.body).toEqual({
      bound: true,
      workspaceCwd: dirA,
      acpPid: 8741,
      bindMs: 0,
    });
    expect(rt.bridge.preheat).toHaveBeenCalledTimes(2);

    // Child exits -> different directory still gets 409; failed revival keeps pin and returns sanitized 500.
    await rt.bridge.shutdown?.();
    expect(await bindCode(app, dirB)).toBe(ALREADY_BOUND);
    revive.shouldFail = true;
    const failedRevive = await bindCwd(app, dirA);
    expect(failedRevive.status).toBe(500);
    expect(failedRevive.body).toEqual({
      code: 'STANDBY_BIND_FAILED',
      error: 'Failed to bind standby ACP.',
    });
    expect(bindState?.isBound()).toBe(true);
    expect(await bindCode(app, dirB)).toBe(ALREADY_BOUND);

    // Concurrent repeat same-directory binds coalesce onto a single revival and return fresh PID 9321.
    revive.shouldFail = false;
    revive.nextPid = 9321;
    revive.started = deferred();
    revive.gate = deferred();
    const preheatCallsBefore = vi.mocked(rt.bridge.preheat).mock.calls.length;
    const req1 = bindCwd(app, dirA).then((r) => r);
    await revive.started.promise;
    const req2 = bindCwd(app, dirA).then((r) => r);
    await sleep(20);
    expect(await bindCode(app, dirB)).toBe(ALREADY_BOUND);
    revive.gate.resolve();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect([res1.status, res2.status]).toEqual([200, 200]);
    expect([res1.body.acpPid, res2.body.acpPid]).toEqual([9321, 9321]);
    expect(rt.bridge.preheat).toHaveBeenCalledTimes(preheatCallsBefore + 1);
    expect(await bindCode(app, dirB)).toBe(ALREADY_BOUND);

    // Closed runtime generation guard fails closed with 409 WORKSPACE_UNAVAILABLE.
    rt.generationGuard!.close();
    const unavailable = await bindCwd(app, dirA);
    expect(unavailable.status).toBe(409);
    expect(unavailable.body.code).toBe('WORKSPACE_UNAVAILABLE');
  });

  it('claims warming standby with directBind on lazy primary session spawn without hijacking secondary binds or leaking pending entries', async () => {
    // 1. Unbound primary session spawn with overlay env + warming pool claims standby via directBind.
    const live = makeLiveSetup(0);
    live.pool.scheduleInitialWarmup();
    expect(live.bindState?.isBound()).toBe(false);
    const startup: ChannelFactoryStartupContext = {};
    const ch = await live.primaryFactory(
      live.pDir,
      undefined,
      undefined,
      startup,
    );
    try {
      expect(ch.pid).toBeGreaterThan(0);
      expect(live.pool.snapshot()).toMatchObject({
        lastClaimResult: 'hit',
        claimsSucceeded: 1,
        claimsMissed: 0,
        warmupsStarted: 1,
        state: 'idle',
      });
      expect(live.pool.standbyOwnedProcessCount).toBe(0);
      expect(live.bindState?.isBinding()).toBe(true);
      expect(startup.onStartupSettled).toBeTypeOf('function');
      startup.onStartupSettled!({ ok: true, channel: ch });
      expect(live.bindState?.isBound()).toBe(true);
      expect(live.bindState?.isBoundWorkspaceCwd(live.pDir)).toBe(true);
      expect(await bindCode(live.app, makeDir('lo-'))).toBe(ALREADY_BOUND);
      await sleep(40);
      expect(live.pool.snapshot().warmupsStarted).toBe(1);
    } finally {
      await ch.kill().catch(() => ch.killSync());
    }

    // 1b. Already-ready standby pool + overlay env claims exact parked PID instead of miss_fingerprint.
    const ready = makeLiveSetup(0);
    ready.pool.scheduleInitialWarmup();
    expect(await ready.pool.waitForReady(5_000)).toBe(true);
    const readyPid = ready.pool.snapshot().pid!;
    const readyCh = await ready.primaryFactory(ready.pDir);
    try {
      expect(readyCh.pid).toBe(readyPid);
      expect(ready.pool.snapshot()).toMatchObject({
        lastClaimResult: 'hit',
        claimsSucceeded: 1,
        claimsMissed: 0,
        warmupsStarted: 1,
        state: 'idle',
      });
      expect(ready.pool.standbyOwnedProcessCount).toBe(0);
      expect(ready.bindState?.isBoundWorkspaceCwd(ready.pDir)).toBe(true);
    } finally {
      await readyCh.kill().catch(() => readyCh.killSync());
    }

    // 2. Spawn failure before consume rolls back latch and cleans up temporary entry without clobbering existing ones.
    const aborted = makeLiveSetup(0);
    const ac = new AbortController();
    ac.abort(new Error('spawn aborted'));
    await expect(
      aborted.primaryFactory(aborted.pDir, undefined, ac.signal),
    ).rejects.toThrow('spawn aborted');
    expect(aborted.bindState?.isBound()).toBe(false);
    expect(aborted.bindState?.isBinding()).toBe(false);
    expect(
      aborted.standbyBridge
        .getChannelFactoryOptions(aborted.pool)
        .consumeDirectBindRequest?.(aborted.pDir),
    ).toBeUndefined();

    const existing = { standbyOnlyLightweightBootstrap: false };
    const releaseExisting = aborted.bridgeDeps.registerPendingDirectBind(
      aborted.pDir,
      existing,
    );
    try {
      await expect(
        aborted.primaryFactory(aborted.pDir, undefined, ac.signal),
      ).rejects.toThrow('spawn aborted');
      expect(
        aborted.standbyBridge
          .getChannelFactoryOptions(aborted.pool)
          .consumeDirectBindRequest?.(aborted.pDir),
      ).toBe(existing);
    } finally {
      releaseExisting();
    }

    // 3. Secondary already bound -> primary spawn must NOT register directBind or hijack replenished standby.
    const sec = makeLiveSetup(0);
    sec.pool.scheduleInitialWarmup();
    expect(await sec.pool.waitForReady(5_000)).toBe(true);
    const secDir = makeDir('ls-');
    expect((await bindCwd(sec.app, secDir)).status).toBe(200);
    await sec.registry.getByWorkspaceCwd(secDir)!.bridge.shutdown?.();
    await vi.waitFor(
      () => {
        expect(sec.pool.snapshot()).toMatchObject({
          state: 'ready',
          warmupsStarted: 2,
        });
      },
      { timeout: 5_000 },
    );
    const pCh = await sec.primaryFactory(sec.pDir);
    try {
      expect(sec.pool.snapshot()).toMatchObject({
        state: 'ready',
        lastClaimResult: 'miss_fingerprint',
        claimsSucceeded: 1,
        warmupsStarted: 2,
      });
      expect(sec.bindState?.isBoundWorkspaceCwd(secDir)).toBe(true);
      expect(sec.bindState?.isBoundWorkspaceCwd(sec.pDir)).toBe(false);
    } finally {
      await pCh.kill().catch(() => pCh.killSync());
    }
  });

  it('R5-1: primary runtime/ensure falls back to coordinator.ensure when standby pool cannot become ready, and keeps 503 while warming', async () => {
    // 1. standbyPool undefined (QWEN_SERVE_ACP_STANDBY=0 or whole-CLI sandbox):
    // status reports real cold state and both singular/qualified ensure cold-spawn cleanly.
    for (const url of [
      '/workspace/runtime/ensure',
      (d: string) => `/workspaces/${enc(d)}/runtime/ensure`,
    ]) {
      const pDir = makeDir('r5-nopool-');
      const { app, primary } = mkApp(pDir, { standbyPool: undefined });
      const statusBefore = await authed(
        app,
        'get',
        '/workspace/runtime/status',
      );
      expect(statusBefore.status).toBe(200);
      expect(statusBefore.body).toMatchObject({
        state: 'cold',
        runtimeLive: false,
      });
      const target = typeof url === 'function' ? url(pDir) : url;
      const ensured = await authed(app, 'post', target);
      expect(ensured.status).toBe(200);
      expect(ensured.body).toMatchObject({ state: 'idle', runtimeLive: true });
      expect(primary.bridge.preheat).toHaveBeenCalledTimes(1);
    }

    // 2. Pool permanently unable to become ready (circuitOpen, disposed, or idle after waitForReady -> false):
    for (const snap of [
      { state: 'idle', circuitOpen: true },
      { state: 'disposed', circuitOpen: false },
      { state: 'idle', circuitOpen: false },
    ] as const) {
      const pDir = makeDir('r5-unready-');
      const { app, primary } = mkApp(pDir, {
        standbyPool: {
          snapshot: () => snap,
          waitForReady: async () => false,
        } as unknown as StandbyChannelPool,
      });
      const ensured = await authed(
        app,
        'post',
        `/workspaces/${enc(pDir)}/runtime/ensure`,
      );
      expect(ensured.status).toBe(200);
      expect(ensured.body).toMatchObject({ state: 'idle', runtimeLive: true });
      expect(primary.bridge.preheat).toHaveBeenCalledTimes(1);
    }

    // 3. Control: actively warming pool whose waitForReady times out still answers 503 runtime_still_starting.
    const warmDir = makeDir('r5-warm-');
    const warming = mkApp(warmDir, {
      standbyPool: {
        snapshot: () => ({ state: 'warming', circuitOpen: false }),
        waitForReady: async () => false,
      } as unknown as StandbyChannelPool,
    });
    const warmStatus = await authed(
      warming.app,
      'get',
      `/workspaces/${enc(warmDir)}/runtime/status`,
    );
    expect(warmStatus.status).toBe(200);
    expect(warmStatus.body).toMatchObject({
      state: 'starting',
      runtimeLive: false,
    });
    const warmEnsure = await authed(
      warming.app,
      'post',
      `/workspaces/${enc(warmDir)}/runtime/ensure`,
    );
    expect(warmEnsure.status).toBe(503);
    expect(warmEnsure.body.code).toBe('runtime_still_starting');
    expect(warming.primary.bridge.preheat).not.toHaveBeenCalled();
  });
});
