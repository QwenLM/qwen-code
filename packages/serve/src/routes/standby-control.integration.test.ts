/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createSpawnChannelFactory } from '@qwen-code/acp-bridge/spawnChannel';
import { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import { WorkspaceVoiceCoordinator } from '../voice/workspace-voice-coordinator.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceRuntimeRemovalController } from './workspace-management.js';
import type {
  PendingDirectBindRequest,
  StandbyBindStateReader,
} from './standby-control.js';
import {
  bindCwd,
  createStandbyStubScript,
  createTempDirTracker,
  deferred,
  getAuthed,
  makeStandbyRuntime,
  makeStandbyServeApp,
  postWorkspace,
  runtimeFactory,
  STANDBY_TEST_TOKEN,
} from './__tests__/standby-control-fixture.js';

describe('createServeApp({ standbyOnly: true }) integration regressions', () => {
  const { makeDir, cleanup } = createTempDirTracker();
  const pools: StandbyChannelPool[] = [];
  const registries: ProcessRegistry[] = [];

  afterEach(async () => {
    for (const p of pools.splice(0)) await p.shutdown();
    for (const r of registries.splice(0)) {
      await r.shutdown().catch(() => r.killAllSync());
    }
    cleanup();
  });

  it('C1: blocks duplicate replenish during slow ACP initialize (> replenishDelayMs), and warms cleanly on early bind + retry', async () => {
    const setup = (cfg: {
      replenishDelayMs: number;
      failCwd?: string;
      initDelayMs?: number;
    }) => {
      const pDir = makeDir('c1-p-');
      const sDir = makeDir('c1-s-');
      const script = createStandbyStubScript(sDir);
      const procReg = new ProcessRegistry();
      registries.push(procReg);
      const wsReg = createWorkspaceRegistry([
        makeStandbyRuntime(pDir, { primary: true }),
      ]);
      const pending = new Map<string, PendingDirectBindRequest>();
      let bindState: StandbyBindStateReader | undefined;
      const env: NodeJS.ProcessEnv = { ...process.env, QWEN_CLI_ENTRY: script };
      const pool: StandbyChannelPool = new StandbyChannelPool({
        processRegistry: procReg,
        resolveLaunchSpec: () => ({
          execPath: process.execPath,
          cliEntry: script,
          nodeArgs: [],
          cliArgs: ['--acp'],
          childEnv: env,
          standbyCwd: sDir,
        }),
        initialWarmupDelayMs: 0,
        replenishDelayMs: cfg.replenishDelayMs,
        idleTtlMs: 0,
        replenishMode: 'idle',
        hasLiveBoundChild: () =>
          procReg.committedProcessCount > pool.standbyOwnedProcessCount ||
          bindState?.isBound() === true ||
          wsReg.listManaged().some((r) => r.bridge.isChannelLive?.() === true),
      });
      pools.push(pool);
      const factory = createSpawnChannelFactory({
        sourceEnv: env,
        processRegistry: procReg,
        standbyPool: pool,
        consumeDirectBindRequest: (cwd) => {
          const r = pending.get(cwd);
          if (r) pending.delete(cwd);
          return r;
        },
      });
      const { app } = makeStandbyServeApp(pDir, {
        workspaceRegistry: wsReg,
        standbyPool: pool,
        registerPendingDirectBind: (cwd, req) => {
          pending.set(cwd, req);
          return () => {
            if (pending.get(cwd) === req) pending.delete(cwd);
          };
        },
        onStandbyBindStateReady: (r) => (bindState = r),
        createWorkspaceRuntime: async (cwd, o) => {
          let ch: Awaited<ReturnType<typeof factory>> | undefined;
          return makeStandbyRuntime(cwd, {
            primary: false,
            trusted: o.trusted,
            provenance: o.provenance,
            preheatImpl: async () => {
              ch = await factory(cwd);
              if (cfg.initDelayMs) {
                await new Promise((r) => setTimeout(r, cfg.initDelayMs));
              }
              if (cwd === cfg.failCwd) throw new Error('post-claim fail');
              return ch.pid;
            },
            shutdownImpl: async () => {
              await ch?.kill();
              ch = undefined;
            },
          });
        },
      });
      return { app, pool, getState: () => bindState };
    };

    const slow = setup({ replenishDelayMs: 25, initDelayMs: 80 });
    slow.pool.scheduleInitialWarmup();
    expect(await slow.pool.waitForReady(5_000)).toBe(true);
    expect((await bindCwd(slow.app, makeDir('c1-slow-'))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));
    expect(slow.pool.snapshot()).toMatchObject({
      warmupsStarted: 1,
      claimsSucceeded: 1,
      state: 'idle',
    });

    const failDir = makeDir('c1-fail-');
    const early = setup({ replenishDelayMs: 0, failCwd: failDir });
    early.pool.scheduleInitialWarmup();
    expect((await bindCwd(early.app, failDir)).status).toBe(500);
    expect(early.pool.snapshot().claimsSucceeded).toBe(1);
    expect(early.getState()?.isBound()).toBe(false);

    const retry = await bindCwd(early.app, makeDir('c1-ok-'));
    expect(retry.status).toBe(200);
    expect(retry.body.acpPid).toBeGreaterThan(0);
    expect(early.pool.snapshot().claimsSucceeded).toBe(2);
    expect(early.getState()?.isBound()).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(early.pool.snapshot().warmupsStarted).toBe(2);
  });

  it('C2: rejects existing live-conversation (409), closed guard (409), and untrusted workspace (403)', async () => {
    const pDir = makeDir('c2-p-');
    const liveDir = makeDir('c2-l-');
    const untrustedDir = makeDir('c2-u-');
    const closedDir = makeDir('c2-c-');
    const closedRt = makeStandbyRuntime(closedDir, {
      primary: false,
      provenance: 'existing',
    });
    closedRt.generationGuard!.close();
    const { app } = makeStandbyServeApp(pDir, {
      workspaceRegistry: createWorkspaceRegistry([
        makeStandbyRuntime(pDir, { primary: true }),
        makeStandbyRuntime(liveDir, {
          primary: false,
          provenance: 'live-conversation',
        }),
        makeStandbyRuntime(untrustedDir, {
          primary: false,
          trusted: false,
          provenance: 'existing',
        }),
        closedRt,
      ]),
    });

    expect((await bindCwd(app, liveDir)).body.code).toBe(
      'conversation_workspace_reserved',
    );
    expect((await bindCwd(app, closedDir)).body.code).toBe(
      'WORKSPACE_UNAVAILABLE',
    );
    const uRes = await bindCwd(app, untrustedDir);
    expect([uRes.status, uRes.body.code]).toEqual([403, 'untrusted_workspace']);
  });

  it('C3: pins standby-bound removable=false, isolates unpublished rollback, and drains on shutdown', async () => {
    const pDir = makeDir('c3-p-');
    const failDir = makeDir('c3-f-');
    const boundDir = makeDir('c3-b-');
    const reg = createWorkspaceRegistry([
      makeStandbyRuntime(pDir, { primary: true }),
    ]);
    const disposeRuntime = vi.fn(async () => {});
    const disposeUnpublished = vi.fn(async (rt: WorkspaceRuntime) => {
      rt.generationGuard?.close();
      await rt.bridge.shutdown?.({ reason: 'workspace_removed' });
    });
    const created = new Map<string, WorkspaceRuntime>();
    const { app } = makeStandbyServeApp(pDir, {
      workspaceRegistry: reg,
      workspaceRuntimeRemoval: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        completeDrain: vi.fn(() => ({ discoveryRecordUpdated: true })),
        getActivity: () => ({
          pendingSessionStarts: 0,
          channelWorkers: 0,
          voiceSessions: 0,
        }),
        disposeRuntime,
      } satisfies WorkspaceRuntimeRemovalController,
      disposeUnpublishedWorkspaceRuntime: disposeUnpublished,
      voiceCoordinator: new WorkspaceVoiceCoordinator(),
      getSessionBridges: () => reg.listManaged().map((r) => r.bridge),
      createWorkspaceRuntime: async (cwd, o) => {
        const rt = makeStandbyRuntime(cwd, {
          primary: false,
          trusted: o.trusted,
          provenance: o.provenance,
          preheatImpl: async () => {
            if (cwd === failDir) throw new Error('fail');
            return 7171;
          },
        });
        created.set(cwd, rt);
        return rt;
      },
    });

    expect((await bindCwd(app, failDir)).status).toBe(500);
    expect(created.get(failDir)?.generationGuard?.closed).toBe(true);
    expect(disposeUnpublished).toHaveBeenCalledTimes(1);
    expect(disposeRuntime).not.toHaveBeenCalled();

    expect((await bindCwd(app, boundDir)).status).toBe(200);
    expect(reg.getByWorkspaceCwd(boundDir)?.removable).toBe(false);
    const del = await request(app)
      .delete(`/workspaces/${encodeURIComponent(boundDir)}`)
      .set('Host', '127.0.0.1:0')
      .set('Origin', 'http://127.0.0.1:0')
      .set('Authorization', `Bearer ${STANDBY_TEST_TOKEN}`);
    expect([del.status, del.body.code]).toEqual([
      409,
      'static_workspace_removal_forbidden',
    ]);

    const dT = makeDir('c3-dt-');
    const started = deferred();
    const gate = deferred();
    let drainRt: WorkspaceRuntime | undefined;
    const { app: dApp, registry: dReg } = makeStandbyServeApp(
      makeDir('c3-dp-'),
      {
        createWorkspaceRuntime: async (cwd, o) =>
          (drainRt = makeStandbyRuntime(cwd, {
            primary: false,
            trusted: o.trusted,
            provenance: o.provenance,
            preheatImpl: async () => {
              started.resolve();
              await gate.promise;
              return 8282;
            },
          })),
      },
    );
    const lc = getServeAppLifecycle(dApp);
    lc.bindListenerless();
    const inFlight = bindCwd(dApp, dT).then((r) => r);
    await started.promise;
    const closing = lc.close();
    gate.resolve();
    const [bRes] = await Promise.all([inFlight, closing]);
    expect([bRes.status, bRes.body.code]).toEqual([
      503,
      'daemon_shutting_down',
    ]);
    expect(dReg.getByWorkspaceCwd(dT)).toBeUndefined();
    expect(drainRt?.generationGuard?.closed).toBe(true);
  });

  it('C4: serializes concurrent POST /workspaces vs POST /qwen/control/standby/bind against duplicates, nesting, and capacity', async () => {
    const dirA = makeDir('c4-a-');
    const childA = path.join(dirA, 'child');
    fs.mkdirSync(childA);
    const dirB = makeDir('c4-b-');

    const s1 = deferred();
    const g1 = deferred();
    const { app: a1, registry: r1 } = makeStandbyServeApp(
      makeDir('c4-p1-'),
      {
        createWorkspaceRuntime: runtimeFactory(async () => {
          s1.resolve();
          await g1.promise;
          throw new Error('rollback');
        }),
      },
      { maxRegisteredWorkspaces: 2 },
    );
    const bind1 = bindCwd(a1, dirA).then((r) => r);
    await s1.promise;
    expect((await postWorkspace(a1, { cwd: dirA })).body.code).toBe(
      'workspace_exists',
    );
    expect((await postWorkspace(a1, { cwd: childA })).body.code).toBe(
      'workspace_nested',
    );
    expect((await postWorkspace(a1, { cwd: dirB })).body.code).toBe(
      'workspace_limit_reached',
    );
    g1.resolve();
    expect((await bind1).status).toBe(500);
    expect(r1.listManaged()).toHaveLength(1);

    const s2 = deferred();
    const g2 = deferred();
    const { app: a2, registry: r2 } = makeStandbyServeApp(
      makeDir('c4-p2-'),
      {
        createWorkspaceRuntime: async (cwd, o) => {
          if (o.provenance === 'existing') {
            s2.resolve();
            await g2.promise;
          }
          return makeStandbyRuntime(cwd, {
            primary: false,
            trusted: o.trusted ?? true,
            provenance: o.provenance,
            pid: 9494,
          });
        },
      },
      { maxRegisteredWorkspaces: 2 },
    );
    const post2 = postWorkspace(a2, { cwd: dirA }).then((r) => r);
    await s2.promise;
    expect((await bindCwd(a2, dirA)).body.code).toBe(
      'workspace_registration_in_progress',
    );
    expect((await bindCwd(a2, childA)).body.code).toBe('workspace_nested');
    expect((await bindCwd(a2, dirB)).body.code).toBe('workspace_limit_reached');
    g2.resolve();
    expect((await post2).status).toBe(201);
    expect(r2.listManaged()).toHaveLength(2);
  });

  it('M1: primary virtual readiness does NOT permanently latch during a failed bind before standby warms', async () => {
    const pDir = makeDir('m1-p-');
    const procReg = new ProcessRegistry();
    registries.push(procReg);
    const pool = new StandbyChannelPool({
      processRegistry: procReg,
      resolveLaunchSpec: () => undefined,
      replenishMode: 'never',
    });
    pools.push(pool);
    const started = deferred();
    const gate = deferred();
    const { app } = makeStandbyServeApp(pDir, {
      standbyPool: pool,
      createWorkspaceRuntime: runtimeFactory(async () => {
        started.resolve();
        await gate.promise;
        throw new Error('fail');
      }),
    });
    const stUrl = `/workspaces/${encodeURIComponent(pDir)}/runtime/status`;
    const cold = { state: 'starting', runtimeLive: false, runtimeEpoch: 0 };
    const live = { state: 'live', runtimeLive: true, runtimeEpoch: 1 };
    expect((await getAuthed(app, stUrl)).body).toMatchObject(cold);
    const req = bindCwd(app, makeDir('m1-f-')).then((r) => r);
    await started.promise;
    expect((await getAuthed(app, stUrl)).body).toMatchObject(live);
    gate.resolve();
    expect((await req).status).toBe(500);
    expect((await getAuthed(app, stUrl)).body).toMatchObject(cold);
  });
});
