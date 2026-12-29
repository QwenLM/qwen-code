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
  AgentSideConnection,
  PROTOCOL_VERSION,
  type Agent,
} from '@agentclientprotocol/sdk';
import {
  SessionNotFoundError,
  WorkspaceChangePartiallyAppliedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type { AcpChannel } from '@qwen-code/acp-bridge/channel';
import { createInMemoryChannel } from '@qwen-code/acp-bridge/inMemoryChannel';
import type { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  SharedCompiledExtensionCatalog,
  type CompiledExtensionCatalogSnapshot,
} from '@qwen-code/qwen-code-core/extension/compiled-extension-catalog.js';
import { createAcpSessionBridge } from '../acp-session-bridge.js';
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
import { createServeStandbyRuntimeBridge } from './run-serve-helpers.js';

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
    const revFor = (p: unknown): string | undefined => {
      const f = (p as { compiledIndexPath?: string } | undefined)
        ?.compiledIndexPath;
      return f
        ? (JSON.parse(fs.readFileSync(f, 'utf8')) as { rev?: string }).rev
        : undefined;
    };
    let liveACurRev: string | undefined;
    let liveAPrevRev: string | undefined;
    setInv(liveA!, async (m, p) => {
      callsA.push({ m, p });
      if ((p as { restorePrevious?: boolean })?.restorePrevious === true) {
        const restored = liveAPrevRev;
        liveACurRev = restored;
        liveAPrevRev = undefined;
        return { accepted: true, restored: true, rev: restored };
      }
      const nextRev = revFor(p);
      liveAPrevRev = liveACurRev;
      liveACurRev = nextRev;
      return { accepted: true, rev: nextRev };
    });
    setInv(liveB!, async (_m, p) => {
      if (failB) throw Object.assign(new Error('bad'), { code: -32602 });
      return { accepted: true, rev: revFor(p) };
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
      { m: method, p: { compiledIndexPath: r1.revFile } },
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
      p: { restorePrevious: true },
    });
    expect(liveACurRev).toBe('rev1');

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
          compiledIndexPath: r1.revFile,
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
    setInv(
      rtOk!,
      async (_m, p) => (callsOk.push(p), { accepted: true, rev: 'rev1' }),
    );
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
      { compiledIndexPath: r1.revFile },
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
      return { accepted: true, rev: 'rev1' };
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
          async (m, p) => (
            boundCalls.push({ m, p }),
            { accepted: true, rev: 'rev2' }
          ),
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
      return { accepted: true, rev: 'rev1' };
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

  it('pins validated immutable index path across symlink retargeting and rolls back children returning a mismatched rev', async () => {
    const fx = makeIndexFixture();
    const rA = fx.writeRev('revA', SHA_1, true);
    const rB = fx.writeRev('revB', SHA_2, false);
    const method = SERVE_CONTROL_EXT_METHODS.compiledIndexReload;
    const setInv = (
      rt: ReturnType<typeof makeStandbyRuntime>,
      fn: (m: string, p: unknown) => Promise<unknown>,
    ) => {
      (rt.bridge as unknown as Record<string, unknown>)[
        'invokeWorkspaceCommand'
      ] = vi.fn(fn);
    };

    const [liveGood, liveMismatch] = ['good', 'mismatch'].map((k) =>
      makeStandbyRuntime(makeDir(`toctou-${k}-`), { primary: false }),
    );
    await Promise.all([
      liveGood!.bridge.preheat(),
      liveMismatch!.bridge.preheat(),
    ]);

    const goodCalls: Array<{ m: string; p: unknown }> = [];
    const mismatchCalls: Array<{ m: string; p: unknown }> = [];
    let forceBadRev = false;
    const readRev = (p: unknown) => {
      const f = (p as { compiledIndexPath?: string })?.compiledIndexPath;
      return f
        ? (JSON.parse(fs.readFileSync(f, 'utf8')) as { rev?: string }).rev
        : undefined;
    };
    let goodCurRev: string | undefined;
    let goodPrevRev: string | undefined;
    let mismatchCurRev: string | undefined;
    let mismatchPrevRev: string | undefined;
    setInv(liveGood!, async (m, p) => {
      goodCalls.push({ m, p });
      if ((p as { restorePrevious?: boolean })?.restorePrevious === true) {
        const restored = goodPrevRev;
        goodCurRev = restored;
        goodPrevRev = undefined;
        return { accepted: true, restored: true, rev: restored };
      }
      const nextRev = readRev(p);
      goodPrevRev = goodCurRev;
      goodCurRev = nextRev;
      return { accepted: true, rev: nextRev };
    });
    setInv(liveMismatch!, async (m, p) => {
      mismatchCalls.push({ m, p });
      if ((p as { restorePrevious?: boolean })?.restorePrevious === true) {
        const restored = mismatchPrevRev;
        mismatchCurRev = restored;
        mismatchPrevRev = undefined;
        return { accepted: true, restored: true, rev: restored };
      }
      const actualRev = readRev(p);
      mismatchPrevRev = mismatchCurRev;
      mismatchCurRev = actualRev;
      return {
        accepted: true,
        rev: forceBadRev && actualRev === 'revB' ? 'revA' : actualRev,
      };
    });

    const primary = makeStandbyRuntime(makeDir('p-toctou-'), { primary: true });
    const registry = createWorkspaceRegistry([
      primary,
      liveGood!,
      liveMismatch!,
    ]);
    let retargetOnce = true;
    const app = express()
      .use(express.json())
      .use((req: Request, _res, next) => {
        (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
          AUTHENTICATED_REQUEST
        ] = true;
        next();
      });
    const handle = registerCompiledIndexControlRoutes(app, {
      workspaceRegistry: registry,
      safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
      catalogOptions: fx.catalogOptions,
      waitForInFlightBind: async () => {
        if (retargetOnce) {
          retargetOnce = false;
          // Move mutable symlink from revA -> revB AFTER daemon validated revA
          // and BEFORE children receive compiledIndexReload RPC.
          fs.rmSync(rA.current, { force: true });
          fs.symlinkSync(path.basename(rB.revFile), rA.current);
        }
        return true;
      },
    });

    const resA = await postReload(app, { compiledIndexPath: rA.current }, '');
    expect([resA.status, resA.body]).toEqual([
      200,
      { accepted: true, rev: 'revA' },
    ]);
    expect(goodCalls).toEqual([
      { m: method, p: { compiledIndexPath: rA.revFile } },
    ]);
    expect(mismatchCalls).toEqual([
      { m: method, p: { compiledIndexPath: rA.revFile } },
    ]);
    // Subsequent binds inherit the immutable revA path, NOT the retargeted symlink.
    expect(handle.getActiveCompiledIndexState()).toEqual({
      path: rA.revFile,
      generation: 1,
      rev: 'revA',
    });

    // Now trigger revB reload where liveMismatch reports wrong rev despite accepted: true.
    forceBadRev = true;
    const resB = await postReload(app, { compiledIndexPath: rA.current }, '');
    expect([resB.status, resB.body.accepted, resB.body.code]).toEqual([
      500,
      false,
      'COMPILED_INDEX_RELOAD_FAILED',
    ]);
    // Both children (including the rev-mismatch child) must roll back via restorePrevious.
    expect(goodCalls.slice(1)).toEqual([
      { m: method, p: { compiledIndexPath: rB.revFile } },
      { m: method, p: { restorePrevious: true } },
    ]);
    expect(mismatchCalls.slice(1)).toEqual([
      { m: method, p: { compiledIndexPath: rB.revFile } },
      { m: method, p: { restorePrevious: true } },
    ]);
    expect([goodCurRev, mismatchCurRev]).toEqual(['revA', 'revA']);
    expect(handle.getActiveCompiledIndexState()).toEqual({
      path: rA.revFile,
      generation: 1,
      rev: 'revA',
    });
  });

  it.each([
    ['mismatched rev', { accepted: true, rev: 'revB' }],
    ['not accepted', { accepted: false }],
  ] as const)(
    'rolls back sharded children and returns 500 without committing when sibling replies %s',
    async (_label, siblingReply) => {
      const fx = makeIndexFixture();
      const rA = fx.writeRev('revA', SHA_1, true);
      const workspaceCwd = makeDir('sharded-ws-');
      const primaryCalls: Array<Record<string, unknown>> = [];
      const siblingCalls: Array<Record<string, unknown>> = [];
      let nextShard = 0;

      const makeShardChannel = (shardIndex: number): AcpChannel => {
        const { clientStream, agentStream, abort } = createInMemoryChannel();
        let sessSeq = 0;
        const agent = {
          initialize: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentInfo: { name: `shard-${shardIndex}`, version: '0' },
            authMethods: [],
            agentCapabilities: {},
          }),
          newSession: async () => ({
            sessionId: `shard-${shardIndex}-s-${++sessSeq}`,
          }),
          authenticate: async () => {},
          prompt: async () => ({ stopReason: 'end_turn' as const }),
          cancel: async () => {},
          extMethod: async (
            method: string,
            params: Record<string, unknown>,
          ) => {
            if (method === SERVE_CONTROL_EXT_METHODS.compiledIndexReload) {
              if (shardIndex === 0) {
                primaryCalls.push(params);
                return params['restorePrevious']
                  ? { accepted: true, restored: true }
                  : { accepted: true, rev: 'revA' };
              }
              siblingCalls.push(params);
              return params['restorePrevious']
                ? { accepted: true, restored: true }
                : { ...siblingReply };
            }
            return {};
          },
        };
        new AgentSideConnection(() => agent as unknown as Agent, agentStream);
        let exit!: () => void;
        const exited = new Promise<undefined>((resolve) => {
          exit = () => resolve(undefined);
        });
        const stop = () => {
          abort();
          exit();
        };
        return {
          stream: clientStream,
          exited,
          kill: async () => stop(),
          killSync: stop,
        };
      };

      const bridge = createAcpSessionBridge({
        boundWorkspace: workspaceCwd,
        sessionScope: 'thread',
        maxSessions: 4,
        maxSessionsPerChild: 1,
        channelFactory: async () => makeShardChannel(nextShard++),
      });
      try {
        await bridge.spawnOrAttach({ workspaceCwd });
        await bridge.spawnOrAttach({ workspaceCwd });
        expect(bridge.liveChannelCount).toBe(2);

        const primary = makeStandbyRuntime(makeDir('p-shard-'), {
          primary: true,
        });
        const shardedRuntime = {
          ...makeStandbyRuntime(workspaceCwd, { primary: false }),
          bridge,
        };
        const app = express()
          .use(express.json())
          .use((req: Request, _res, next) => {
            (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
              AUTHENTICATED_REQUEST
            ] = true;
            next();
          });
        const handle = registerCompiledIndexControlRoutes(app, {
          workspaceRegistry: createWorkspaceRegistry([primary, shardedRuntime]),
          safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
          catalogOptions: fx.catalogOptions,
        });

        const res = await postReload(
          app,
          { compiledIndexPath: rA.revFile },
          '',
        );
        expect([res.status, res.body.accepted, res.body.code]).toEqual([
          500,
          false,
          'COMPILED_INDEX_RELOAD_FAILED',
        ]);
        expect(primaryCalls).toEqual([
          { compiledIndexPath: rA.revFile },
          { restorePrevious: true },
        ]);
        expect(siblingCalls).toEqual([{ compiledIndexPath: rA.revFile }]);
        expect(handle.getActiveCompiledIndexState()).toBeUndefined();
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('retains consumeDirectBindRequest when standbyPool is undefined (QWEN_SERVE_ACP_STANDBY=0)', () => {
    const bridge = createServeStandbyRuntimeBridge(true);
    const deps = bridge.getServeAppDeps(undefined, async () => {});
    const factoryOptions = bridge.getChannelFactoryOptions(undefined);
    expect(factoryOptions.standbyPool).toBeUndefined();
    expect(factoryOptions.consumeDirectBindRequest).toBeTypeOf('function');

    const pin = { name: 'ext-a', version: '1.0.0', sha256: SHA_1 };
    const release = deps.registerPendingDirectBind('/ws/nopool', {
      standbyOnlyLightweightBootstrap: true,
      compiledIndexPath: '/store/compiled-index.revA.json',
      extensionPins: [pin],
    });
    expect(factoryOptions.consumeDirectBindRequest?.('/ws/nopool')).toEqual({
      standbyOnlyLightweightBootstrap: true,
      compiledIndexPath: '/store/compiled-index.revA.json',
      extensionPins: [pin],
    });
    expect(
      factoryOptions.consumeDirectBindRequest?.('/ws/nopool'),
    ).toBeUndefined();
    release();
  });

  it('rolls back via restorePrevious when a regular compiled-index file is overwritten in place and verifies rollback rev', async () => {
    const fx = makeIndexFixture();
    const cas1 = path.join(fx.catalogOptions.allowedCasRoots[0]!, SHA_1);
    const cas2 = path.join(fx.catalogOptions.allowedCasRoots[0]!, SHA_2);
    for (const casDir of [cas1, cas2]) {
      fs.mkdirSync(casDir, { recursive: true });
      fs.writeFileSync(
        path.join(casDir, 'qwen-extension.json'),
        JSON.stringify({ name: 'ext-a', version: '1.0.0' }),
      );
    }
    const stableFile = path.join(fx.storeDir, 'compiled-index.current.json');
    const writeInPlace = (rev: string, sha256: string, casPath: string) => {
      fs.writeFileSync(
        stableFile,
        JSON.stringify({
          schemaVersion: 1,
          rev,
          generatedAt: '2026-12-26T00:00:00Z',
          extensions: [{ name: 'ext-a', version: '1.0.0', sha256, casPath }],
        }),
      );
    };
    writeInPlace('rev1', SHA_1, cas1);

    const workspaceCwd = makeDir('inplace-ws-');
    const primaryCalls: Array<Record<string, unknown>> = [];
    const diagnostics: string[] = [];
    let primaryRev: string | undefined;
    let primaryPrevRev: string | undefined;
    let failSibling = false;
    let corruptRollbackRev = false;
    let nextShard = 0;

    const makeShardChannel = (shardIndex: number): AcpChannel => {
      const { clientStream, agentStream, abort } = createInMemoryChannel();
      let sessSeq = 0;
      const agent = {
        initialize: async () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: `inplace-${shardIndex}`, version: '0' },
          authMethods: [],
          agentCapabilities: {},
        }),
        newSession: async () => ({
          sessionId: `inplace-${shardIndex}-s-${++sessSeq}`,
        }),
        authenticate: async () => {},
        prompt: async () => ({ stopReason: 'end_turn' as const }),
        cancel: async () => {},
        extMethod: async (method: string, params: Record<string, unknown>) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.compiledIndexReload) {
            return {};
          }
          if (shardIndex === 0) {
            primaryCalls.push(params);
            if (params['restorePrevious'] === true) {
              const restored = primaryPrevRev;
              primaryRev = restored;
              primaryPrevRev = undefined;
              return {
                accepted: true,
                restored: true,
                rev: corruptRollbackRev ? 'rev2' : restored,
              };
            }
            const loadedRev = (
              JSON.parse(
                fs.readFileSync(String(params['compiledIndexPath']), 'utf8'),
              ) as { rev: string }
            ).rev;
            primaryPrevRev = primaryRev;
            primaryRev = loadedRev;
            return { accepted: true, rev: loadedRev };
          }
          if (failSibling) return { accepted: false };
          const loadedRev = (
            JSON.parse(
              fs.readFileSync(String(params['compiledIndexPath']), 'utf8'),
            ) as { rev: string }
          ).rev;
          return { accepted: true, rev: loadedRev };
        },
      };
      new AgentSideConnection(() => agent as unknown as Agent, agentStream);
      let exit!: () => void;
      const exited = new Promise<undefined>((resolve) => {
        exit = () => resolve(undefined);
      });
      const stop = () => {
        abort();
        exit();
      };
      return {
        stream: clientStream,
        exited,
        kill: async () => stop(),
        killSync: stop,
      };
    };

    const bridge = createAcpSessionBridge({
      boundWorkspace: workspaceCwd,
      sessionScope: 'thread',
      maxSessions: 4,
      maxSessionsPerChild: 1,
      channelFactory: async () => makeShardChannel(nextShard++),
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd });
      await bridge.spawnOrAttach({ workspaceCwd });
      const primary = makeStandbyRuntime(makeDir('p-inplace-'), {
        primary: true,
      });
      const runtime = {
        ...makeStandbyRuntime(workspaceCwd, { primary: false }),
        bridge,
      };
      const app = express()
        .use(express.json())
        .use((req: Request, _res, next) => {
          (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
            AUTHENTICATED_REQUEST
          ] = true;
          next();
        });
      const handle = registerCompiledIndexControlRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([primary, runtime]),
        safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
        catalogOptions: fx.catalogOptions,
        onDiagnosticLine: (line) => diagnostics.push(line),
      });

      const res1 = await postReload(app, { compiledIndexPath: stableFile }, '');
      expect([res1.status, res1.body]).toEqual([
        200,
        { accepted: true, rev: 'rev1' },
      ]);
      expect(primaryRev).toBe('rev1');

      // Overwrite the regular file in place with rev2 and fail sibling shard.
      writeInPlace('rev2', SHA_2, cas2);
      failSibling = true;
      const res2 = await postReload(app, { compiledIndexPath: stableFile }, '');
      expect([res2.status, res2.body.accepted, res2.body.code]).toEqual([
        500,
        false,
        'COMPILED_INDEX_RELOAD_FAILED',
      ]);
      expect(primaryCalls).toEqual([
        { compiledIndexPath: stableFile },
        { compiledIndexPath: stableFile },
        { restorePrevious: true },
      ]);
      expect(primaryRev).toBe('rev1');
      expect(diagnostics.some((line) => line.includes('rollback'))).toBe(false);
      expect(handle.getActiveCompiledIndexState()).toEqual({
        path: stableFile,
        generation: 1,
        rev: 'rev1',
      });

      // Verify rollback ack rev mismatch is surfaced in diagnostics.
      await bridge.spawnOrAttach({ workspaceCwd });
      corruptRollbackRev = true;
      const res3 = await postReload(app, { compiledIndexPath: stableFile }, '');
      expect(res3.status).toBe(500);
      expect(
        diagnostics.some(
          (line) => line.includes('rollback') && line.includes('rev2'),
        ),
      ).toBe(true);
    } finally {
      await bridge.shutdown();
    }
  });

  it('restores prior in-memory snapshots via restorePrevious when old index file is pruned or a child is bound to a custom index', async () => {
    const fx = makeIndexFixture();
    const SHA_3 = '3'.repeat(64);
    const rA = fx.writeRev('revA', SHA_1, false);
    const rB = fx.writeRev('revB', SHA_2, false);
    const rX = fx.writeRev('revX', SHA_3, false);

    const makeCatalogChild = (initialPath?: string) => {
      const cat = new SharedCompiledExtensionCatalog();
      if (initialPath) cat.reload(initialPath, fx.catalogOptions);
      let prev: CompiledExtensionCatalogSnapshot | undefined;
      let hasPrev = false;
      const calls: Array<Record<string, unknown>> = [];
      const rt = makeStandbyRuntime(makeDir('child-'), { primary: false });
      (rt.bridge as unknown as Record<string, unknown>)[
        'invokeWorkspaceCommand'
      ] = vi.fn(async (_m: string, raw: unknown) => {
        const p = raw as Record<string, unknown>;
        calls.push(p);
        if (p['restorePrevious'] === true) {
          if (!hasPrev) return { accepted: true, restored: false };
          const restored = prev;
          cat.restoreSnapshot(restored);
          prev = undefined;
          hasPrev = false;
          return {
            accepted: true,
            restored: true,
            ...(restored ? { rev: restored.rev } : {}),
          };
        }
        const prior = cat.getSnapshot();
        const next = cat.reload(
          String(p['compiledIndexPath']),
          fx.catalogOptions,
        );
        prev = prior;
        hasPrev = true;
        return { accepted: true, rev: next.rev };
      });
      return { rt, cat, calls };
    };

    const childA = makeCatalogChild();
    const childFail = makeStandbyRuntime(makeDir('child-fail-'), {
      primary: false,
    });
    let shouldFail = false;
    (childFail.bridge as unknown as Record<string, unknown>)[
      'invokeWorkspaceCommand'
    ] = vi.fn(async () => {
      if (shouldFail) throw new Error('sibling reload failed');
      return { accepted: true, rev: 'revA' };
    });
    await Promise.all([childA.rt.bridge.preheat(), childFail.bridge.preheat()]);

    const diagnostics: string[] = [];
    const registry = createWorkspaceRegistry([
      makeStandbyRuntime(makeDir('p-rb-'), { primary: true }),
      childA.rt,
      childFail,
    ]);
    const app = express()
      .use(express.json())
      .use((req: Request, _res, next) => {
        (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
          AUTHENTICATED_REQUEST
        ] = true;
        next();
      });
    registerCompiledIndexControlRoutes(app, {
      workspaceRegistry: registry,
      safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
      catalogOptions: fx.catalogOptions,
      onDiagnosticLine: (line) => diagnostics.push(line),
    });

    // 1. Cross-path A -> B after pruning A.json from disk: rollback restores A from memory.
    expect(
      (await postReload(app, { compiledIndexPath: rA.revFile }, '')).status,
    ).toBe(200);
    expect(childA.cat.getSnapshot()?.rev).toBe('revA');
    fs.rmSync(rA.revFile, { force: true });
    expect(fs.existsSync(rA.revFile)).toBe(false);

    // 2. Child explicitly bound to custom index X (distinct from daemon global active A).
    const childX = makeCatalogChild(rX.revFile);
    await childX.rt.bridge.preheat();
    registry.add(childX.rt);
    expect(childX.cat.getSnapshot()?.rev).toBe('revX');

    shouldFail = true;
    const failedB = await postReload(
      app,
      { compiledIndexPath: rB.revFile },
      '',
    );
    expect([failedB.status, failedB.body.code]).toEqual([
      500,
      'COMPILED_INDEX_RELOAD_FAILED',
    ]);
    expect(childA.calls.slice(-2)).toEqual([
      { compiledIndexPath: rB.revFile },
      { restorePrevious: true },
    ]);
    expect(childX.calls).toEqual([
      { compiledIndexPath: rB.revFile },
      { restorePrevious: true },
    ]);
    expect(childA.cat.getSnapshot()?.rev).toBe('revA');
    expect(childX.cat.getSnapshot()?.rev).toBe('revX');
    expect(diagnostics.some((line) => line.includes('rollback'))).toBe(false);
  });
});
