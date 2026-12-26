/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import express, { type Request } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SessionNotFoundError,
  WorkspaceChangePartiallyAppliedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { AUTHENTICATED_REQUEST } from '../auth.js';
import { tagListener } from '../local-control/listener-identity.js';
import { setRequestOAuthSession } from '../remote-oauth/csrf.js';
import type { PendingDirectBindRequest } from '../routes/standby-control.js';
import {
  createTempDirTracker,
  makeStandbyRuntime,
  makeStandbyServeApp,
  postBind,
  runtimeFactory,
  STANDBY_TEST_TOKEN,
} from '../routes/__tests__/standby-control-fixture.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { registerCompiledIndexControlRoutes } from './compiled-index-control.js';

const [SHA_1, SHA_2] = ['1'.repeat(64), '2'.repeat(64)];

describe('POST /qwen/control/compiled-index/reload', () => {
  const { makeDir, cleanup } = createTempDirTracker();
  afterEach(cleanup);

  const postReload = (
    target: express.Application | http.Server,
    body: object,
    tok = STANDBY_TEST_TOKEN,
  ) => {
    const req = request(target)
      .post('/qwen/control/compiled-index/reload')
      .set('Host', '127.0.0.1:0');
    return (tok ? req.set('Authorization', `Bearer ${tok}`) : req).send(body);
  };

  function makeIndexFixture() {
    const [storeDir, casRoot] = [makeDir('ext-store-'), makeDir('ext-cas-')];
    const writeRev = (rev: string, sha256: string, linkCurrent = true) => {
      const casDir = path.join(casRoot, sha256);
      fs.mkdirSync(casDir, { recursive: true });
      fs.writeFileSync(
        path.join(casDir, 'qwen-extension.json'),
        JSON.stringify({ name: 'ext-a', version: '1.0.0' }),
      );
      const revFile = path.join(storeDir, `compiled-index.${rev}.json`);
      fs.writeFileSync(
        revFile,
        JSON.stringify({
          schemaVersion: 1,
          rev,
          generatedAt: '2026-12-26T00:00:00Z',
          extensions: [
            { name: 'ext-a', version: '1.0.0', sha256, casPath: casDir },
          ],
        }),
      );
      const current = path.join(storeDir, 'compiled-index.current.json');
      if (linkCurrent) {
        fs.rmSync(current, { force: true });
        fs.symlinkSync(path.basename(revFile), current);
      }
      return { revFile, current };
    };
    return {
      storeDir,
      catalogOptions: {
        allowedIndexRoots: [storeDir],
        allowedCasRoots: [casRoot],
      },
      writeRev,
    };
  }

  const makeRawApp = (mode: 'oauth' | 'nonPrimary' | 'closing') => {
    const primary = makeStandbyRuntime(makeDir('p-'), { primary: true });
    const app = express()
      .use(express.json())
      .use((req: Request, _res, next) => {
        (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
          AUTHENTICATED_REQUEST
        ] = true;
        if (mode === 'oauth')
          setRequestOAuthSession(req, { id: 'o1' } as never);
        next();
      });
    registerCompiledIndexControlRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([primary]),
      safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
      isClosing: mode === 'closing' ? () => true : undefined,
    });
    if (mode !== 'nonPrimary') return app;
    const srv = http.createServer(app);
    return (tagListener(srv, { kind: 'local-control' }), srv);
  };

  it('enforces auth, listener, closing, mode gate, body validation, and index validation without state mutation', async () => {
    const fx = makeIndexFixture();
    const { current } = fx.writeRev('rev1', SHA_1);
    const { app } = makeStandbyServeApp(makeDir('p-'), {
      compiledIndexCatalogOptions: fx.catalogOptions,
    });
    const noSb = makeStandbyServeApp(
      makeDir('p2-'),
      { compiledIndexCatalogOptions: fx.catalogOptions },
      { standbyOnly: false },
    ).app;
    const openLoopback = makeStandbyServeApp(
      makeDir('p3-'),
      { compiledIndexCatalogOptions: fx.catalogOptions },
      { token: undefined },
    ).app;

    const gateRes = await Promise.all([
      postReload(app, { compiledIndexPath: current }, ''),
      postReload(openLoopback, { compiledIndexPath: current }, ''),
      postReload(makeRawApp('oauth'), { compiledIndexPath: current }, ''),
      postReload(makeRawApp('nonPrimary'), { compiledIndexPath: current }, ''),
      postReload(makeRawApp('closing'), { compiledIndexPath: current }, ''),
      postReload(noSb, { compiledIndexPath: current }),
    ]);
    expect(gateRes.map((r) => r.status)).toEqual([
      401, 401, 401, 403, 503, 404,
    ]);

    for (const badBody of [
      {},
      { compiledIndexPath: '' },
      { compiledIndexPath: 'relative/path.json' },
      { compiledIndexPath: `${fx.storeDir}/../escape.json` },
      { compiledIndexPath: `${fx.storeDir}/a\0b.json` },
    ]) {
      const r = await postReload(app, badBody);
      expect([r.status, r.body.accepted]).toEqual([400, false]);
    }

    const ok = await postReload(app, { compiledIndexPath: current });
    expect([ok.status, ok.body]).toEqual([
      200,
      { accepted: true, rev: 'rev1' },
    ]);

    const outside = path.join(makeDir('out-'), 'bad.json');
    fs.writeFileSync(outside, '{}');
    const escRes = await postReload(app, { compiledIndexPath: outside });
    expect([escRes.status, escRes.body.accepted, escRes.body.code]).toEqual([
      422,
      false,
      'INDEX_CONTAINMENT_VIOLATION',
    ]);
    const badSchema = path.join(fx.storeDir, 'bad-schema.json');
    fs.writeFileSync(badSchema, JSON.stringify({ schemaVersion: 99 }));
    const sRes = await postReload(app, { compiledIndexPath: badSchema });
    expect([sRes.status, sRes.body.accepted, sRes.body.code]).toEqual([
      422,
      false,
      'INVALID_SCHEMA',
    ]);
  });

  it('fans out to live ACP children only, skips cold/standby, rolls back on failure, and inherits active index on standby/bind', async () => {
    const fx = makeIndexFixture();
    const r1 = fx.writeRev('rev1', SHA_1);
    const [liveA, liveB, cold, gone] = ['a', 'b', 'c', 'n'].map((k) =>
      makeStandbyRuntime(makeDir(`rt-${k}-`), { primary: false }),
    );
    await Promise.all([liveA!, liveB!, gone!].map((r) => r.bridge.preheat()));
    const callsA: Array<{ m: string; p: unknown }> = [];
    let failB = false;
    const setInv = (
      rt: ReturnType<typeof makeStandbyRuntime>,
      fn: (m: string, p: unknown) => Promise<unknown>,
    ) => {
      (rt.bridge as unknown as Record<string, unknown>)[
        'invokeWorkspaceCommand'
      ] = vi.fn(fn);
    };
    setInv(liveA!, async (m, p) => (callsA.push({ m, p }), { accepted: true }));
    setInv(liveB!, async () => {
      if (failB) throw Object.assign(new Error('bad'), { code: -32602 });
      return { accepted: true };
    });
    setInv(gone!, async () => {
      throw new SessionNotFoundError('exited');
    });
    const coldInvoke = vi.fn();
    setInv(cold!, coldInvoke);
    const standbyPool = {
      snapshot: () => ({ state: 'ready' }),
      tryClaim: vi.fn(),
    } as unknown as StandbyChannelPool;
    const pending: Array<{ cwd: string; req: PendingDirectBindRequest }> = [];
    const primary = makeStandbyRuntime(makeDir('p-'), { primary: true });
    const registry = createWorkspaceRegistry([
      primary,
      liveA!,
      liveB!,
      cold!,
      gone!,
    ]);
    const { app } = makeStandbyServeApp(primary.workspaceCwd, {
      workspaceRegistry: registry,
      standbyPool,
      compiledIndexCatalogOptions: fx.catalogOptions,
      createWorkspaceRuntime: runtimeFactory(undefined, 8888),
      registerPendingDirectBind: (cwd, req) => (
        pending.push({ cwd, req }),
        () => {}
      ),
    });

    const res1 = await postReload(app, { compiledIndexPath: r1.current });
    expect([res1.status, res1.body]).toEqual([
      200,
      { accepted: true, rev: 'rev1' },
    ]);
    const method = SERVE_CONTROL_EXT_METHODS.compiledIndexReload;
    expect(callsA).toEqual([
      { m: method, p: { compiledIndexPath: r1.current } },
    ]);
    expect(cold!.bridge.preheat).not.toHaveBeenCalled();
    expect(coldInvoke).not.toHaveBeenCalled();
    expect(standbyPool.tryClaim).not.toHaveBeenCalled();

    const r2 = fx.writeRev('rev2', SHA_2);
    failB = true;
    const res2 = await postReload(app, { compiledIndexPath: r2.current });
    expect([res2.status, res2.body.accepted, res2.body.code]).toEqual([
      422,
      false,
      'COMPILED_INDEX_RELOAD_FAILED',
    ]);
    expect(callsA[2]).toEqual({
      m: method,
      p: { compiledIndexPath: r1.revFile },
    });

    const bindDir = makeDir('bind-ws-');
    const pin = { name: 'ext-a', version: '1.0.0', sha256: SHA_1 };
    const bRes = await postBind(app, {
      workspaceCwd: bindDir,
      compiledIndexPath: '',
      extensionPins: [pin],
    });
    expect(bRes.status).toBe(200);
    expect(pending).toEqual([
      {
        cwd: bindDir,
        req: {
          standbyOnlyLightweightBootstrap: true,
          compiledIndexPath: r1.current,
          extensionPins: [pin],
        },
      },
    ]);

    // R1-S2: standby/bind rejects malformed, oversized, and proto-key extensionPins with 400.
    const badBindDir = makeDir('bad-pin-ws-');
    for (const badPins of [
      [{ name: '__proto__', version: '1.0.0', sha256: SHA_1 }],
      [{ name: 'a'.repeat(129), version: '1.0.0', sha256: SHA_1 }],
      [{ name: 'ext-a', version: '1.0.0', sha256: 'not-a-sha' }],
      [{ name: 'ext-a', version: 'v'.repeat(129), sha256: SHA_1 }],
    ]) {
      const badRes = await postBind(app, {
        workspaceCwd: badBindDir,
        extensionPins: badPins,
      });
      expect(badRes.status).toBe(400);
    }
  });

  it('handles first-reload restorePrevious, sharded partial-apply rollback, mid-fanout closing, concurrent bind+reload convergence, and composite sealAndWait', async () => {
    const fx = makeIndexFixture();
    const r1 = fx.writeRev('rev1', SHA_1);
    const method = SERVE_CONTROL_EXT_METHODS.compiledIndexReload;
    const defer = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      return { promise, resolve };
    };
    const setInv = (
      rt: ReturnType<typeof makeStandbyRuntime>,
      fn: (m: string, p: unknown) => Promise<unknown>,
    ) => {
      (rt.bridge as unknown as Record<string, unknown>)[
        'invokeWorkspaceCommand'
      ] = vi.fn(fn);
    };
    const makeAuthedApp = () =>
      express()
        .use(express.json())
        .use((req: Request, _res, next) => {
          (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
            AUTHENTICATED_REQUEST
          ] = true;
          next();
        });

    // C3: First daemon reload rollback + WorkspaceChangePartiallyAppliedError + failed-rollback diagnostic.
    const [rtOk, rtPartial] = ['ok', 'part'].map((k) =>
      makeStandbyRuntime(makeDir(`r-${k}-`), { primary: false }),
    );
    await Promise.all([rtOk!.bridge.preheat(), rtPartial!.bridge.preheat()]);
    const [callsOk, callsPartial, diagnostics] = [
      [] as unknown[],
      [] as unknown[],
      [] as string[],
    ];
    setInv(rtOk!, async (_m, p) => (callsOk.push(p), { accepted: true }));
    setInv(rtPartial!, async (_m, p) => {
      callsPartial.push(p);
      if ((p as { restorePrevious?: boolean }).restorePrevious)
        throw new Error('rollback boom');
      throw new WorkspaceChangePartiallyAppliedError(
        0,
        'compiledIndexReload',
        ['shard-2'],
        { accepted: true },
      );
    });
    const closingRef = { value: false };
    const appPartial = makeAuthedApp();
    registerCompiledIndexControlRoutes(appPartial, {
      workspaceRegistry: createWorkspaceRegistry([
        makeStandbyRuntime(makeDir('p-part-'), { primary: true }),
        rtOk!,
        rtPartial!,
      ]),
      safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
      isClosing: () => closingRef.value,
      onDiagnosticLine: (line) => diagnostics.push(line),
      catalogOptions: fx.catalogOptions,
    });
    const partRes = await postReload(
      appPartial,
      { compiledIndexPath: r1.current },
      '',
    );
    expect([partRes.status, partRes.body.accepted]).toEqual([500, false]);
    const expectRestore = [
      { compiledIndexPath: r1.current },
      { restorePrevious: true },
    ];
    expect([callsOk, callsPartial]).toEqual([expectRestore, expectRestore]);
    expect(diagnostics.some((d) => d.includes('rollback failed'))).toBe(true);

    // Mid-fanout closing rolls back touched child and returns 503.
    const rtClose = makeStandbyRuntime(makeDir('r-cl-'), { primary: false });
    await rtClose.bridge.preheat();
    const closeCalls: unknown[] = [];
    setInv(rtClose, async (_m, p) => {
      closeCalls.push(p);
      closingRef.value = true;
      return { accepted: true };
    });
    const appClose = makeAuthedApp();
    registerCompiledIndexControlRoutes(appClose, {
      workspaceRegistry: createWorkspaceRegistry([
        makeStandbyRuntime(makeDir('p-cl-'), { primary: true }),
        rtClose,
      ]),
      safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
      isClosing: () => closingRef.value,
      catalogOptions: fx.catalogOptions,
    });
    const clRes = await postReload(
      appClose,
      { compiledIndexPath: r1.current },
      '',
    );
    expect([clRes.status, clRes.body.code, closeCalls]).toEqual([
      503,
      'daemon_shutting_down',
      expectRestore,
    ]);

    // C2: concurrent standby/bind + compiled-index/reload converges to rev2.
    const r2 = fx.writeRev('rev2', SHA_2, false);
    const [bindGate, bindStarted] = [defer(), defer()];
    const boundCalls: Array<{ m: string; p: unknown }> = [];
    const primaryC = makeStandbyRuntime(makeDir('p-conc-'), { primary: true });
    const { app: appConc } = makeStandbyServeApp(primaryC.workspaceCwd, {
      compiledIndexCatalogOptions: fx.catalogOptions,
      createWorkspaceRuntime: async (cwd) => {
        const rt = makeStandbyRuntime(cwd, { primary: false, pid: 9090 });
        const origPreheat = rt.bridge.preheat;
        rt.bridge.preheat = vi.fn(async (opts) => {
          bindStarted.resolve();
          await bindGate.promise;
          await origPreheat(opts);
        });
        setInv(
          rt,
          async (m, p) => (boundCalls.push({ m, p }), { accepted: true }),
        );
        return rt;
      },
    });
    const bindReq = postBind(appConc, {
      workspaceCwd: makeDir('conc-ws-'),
      compiledIndexPath: r1.revFile,
    }).then((r) => r);
    await bindStarted.promise;
    const reloadReq = postReload(appConc, {
      compiledIndexPath: r2.revFile,
    }).then((r) => r);
    bindGate.resolve();
    const [bOut, rOut] = await Promise.all([bindReq, reloadReq]);
    expect([bOut.status, rOut.status, rOut.body, boundCalls]).toEqual([
      200,
      200,
      { accepted: true, rev: 'rev2' },
      [{ m: method, p: { compiledIndexPath: r2.revFile } }],
    ]);

    // C2 reverse interleaving: reload commits rev2 while bind is mid-preheat -> post-preheat reconciliation & failure rollback.
    const { registerStandbyControlRoutes } = await import(
      '../routes/standby-control.js'
    );
    for (const rejectSync of [false, true]) {
      let active:
        | {
            path: string;
            generation: number;
          }
        | undefined;
      const [syncCalls, disposed] = [[] as unknown[], [] as string[]];
      const appRev = makeAuthedApp();
      registerStandbyControlRoutes(appRev, {
        workspaceRegistry: createWorkspaceRegistry([
          makeStandbyRuntime(makeDir(`p-rev-${String(rejectSync)}-`), {
            primary: true,
          }),
        ]),
        safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
        getActiveCompiledIndexState: () => active,
        disposeUnpublishedRuntime: async (rt) =>
          void disposed.push(rt.workspaceCwd),
        createWorkspaceRuntime: async (cwd) => {
          const rt = makeStandbyRuntime(cwd, { primary: false, pid: 9191 });
          const origPreheat = rt.bridge.preheat;
          rt.bridge.preheat = vi.fn(async (opts) => {
            await origPreheat(opts);
            active = {
              path: r2.revFile,
              generation: 1,
            };
          });
          setInv(
            rt,
            async (_m, p) => (syncCalls.push(p), { accepted: !rejectSync }),
          );
          return rt;
        },
        publishStandbyBoundRuntime: async (_cwd, create) => create(),
      });
      const revDir = makeDir(`rev-ws-${String(rejectSync)}-`);
      const resRev = await postBind(
        appRev,
        { workspaceCwd: revDir, compiledIndexPath: r1.revFile },
        '',
      );
      expect(syncCalls).toEqual([{ compiledIndexPath: r2.revFile }]);
      expect(
        rejectSync
          ? [resRev.status, resRev.body.code, disposed]
          : [resRev.status, disposed],
      ).toEqual(
        rejectSync ? [503, 'COMPILED_INDEX_SYNC_FAILED', [revDir]] : [200, []],
      );
    }

    // R2-S2: app.locals.standbyBindHandle.sealAndWait() drains an in-flight compiled-index/reload.
    const [reloadGate, reloadEntered] = [defer(), defer()];
    const liveDrain = makeStandbyRuntime(makeDir('drain-rt-'), {
      primary: false,
    });
    await liveDrain.bridge.preheat();
    setInv(liveDrain, async () => {
      reloadEntered.resolve();
      await reloadGate.promise;
      return { accepted: true };
    });
    const pDrain = makeStandbyRuntime(makeDir('p-drain-'), { primary: true });
    const { app: appDrain } = makeStandbyServeApp(pDrain.workspaceCwd, {
      workspaceRegistry: createWorkspaceRegistry([pDrain, liveDrain]),
      compiledIndexCatalogOptions: fx.catalogOptions,
    });
    const inflightReload = postReload(appDrain, {
      compiledIndexPath: r1.revFile,
    }).then((r) => r);
    await reloadEntered.promise;
    let drained = false;
    const handle = appDrain.locals['standbyBindHandle'] as {
      sealAndWait: () => Promise<void>;
    };
    const drainPromise = handle.sealAndWait().then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 15));
    expect(drained).toBe(false);
    reloadGate.resolve();
    await Promise.all([drainPromise, inflightReload]);
    expect(drained).toBe(true);
  });
});
