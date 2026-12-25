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
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';
import type { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import { TrustLevel } from '@qwen-code/settings/config/trustedFolders.js';
import { AUTHENTICATED_REQUEST, bearerAuth } from '../auth.js';
import { tagListener } from '../local-control/listener-identity.js';
import { setRequestOAuthSession } from '../remote-oauth/csrf.js';
import type { ServeAppDeps } from '../server.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceTrustReconciler } from '../workspace-trust-reconciler.js';
import {
  registerStandbyControlRoutes,
  type PendingDirectBindRequest,
} from './standby-control.js';
import {
  bindCwd,
  createTempDirTracker,
  deferred,
  getAuthed,
  makeStandbyRuntime,
  makeStandbyServeApp,
  postBind,
  postWorkspace,
  runtimeFactory,
  STANDBY_TEST_TOKEN,
} from './__tests__/standby-control-fixture.js';

describe('POST /qwen/control/standby/bind & standby-only primary runtime readiness', () => {
  const { makeDir, cleanup } = createTempDirTracker();
  afterEach(cleanup);

  const buildApp = (
    deps: Partial<ServeAppDeps> = {},
    extraOpts: Parameters<typeof makeStandbyServeApp>[2] = {},
  ) =>
    makeStandbyServeApp(
      makeDir('primary-'),
      { createWorkspaceRuntime: runtimeFactory(undefined, 9001), ...deps },
      extraOpts,
    );

  it('enforces real bearerAuth, rejects open loopback, OAuth cookies, non-primary listeners, and non-standby-only mode', async () => {
    const dir = makeDir('bind-auth-');
    const now = Date.now();
    const makeRaw = (opts: {
      bearer?: string;
      oauth?: boolean;
      nonPrimary?: boolean;
    }) => {
      const reg = createWorkspaceRegistry([
        makeStandbyRuntime(makeDir('p-'), { primary: true }),
      ]);
      const app = express().use(express.json());
      if (opts.bearer !== undefined) app.use(bearerAuth(opts.bearer));
      else {
        app.use((req: Request, _res, next) => {
          (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
            AUTHENTICATED_REQUEST
          ] = true;
          if (opts.oauth) {
            setRequestOAuthSession(req, {
              id: 'o1',
              providerId: 'github',
              providerType: 'github',
              subject: 'u1',
              displayName: 'T',
              createdAt: now,
              lastSeenAt: now,
              expiresAt: now + 60_000,
              idleExpiresAt: now + 60_000,
            });
          }
          next();
        });
      }
      registerStandbyControlRoutes(app, {
        workspaceRegistry: reg,
        safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
        createWorkspaceRuntime: runtimeFactory(undefined, 9001),
      });
      if (!opts.nonPrimary) return app;
      const srv = http.createServer(app);
      tagListener(srv, { kind: 'local-control' });
      return srv;
    };

    const body = { workspaceCwd: dir };
    expect((await postBind(makeRaw({ bearer: '' }), body, '')).status).toBe(
      401,
    );
    const withBearer = makeRaw({ bearer: STANDBY_TEST_TOKEN });
    expect((await postBind(withBearer, body, '')).status).toBe(401);
    const ok = await postBind(withBearer, body);
    expect([ok.status, ok.body.bound]).toEqual([200, true]);
    expect((await postBind(makeRaw({ oauth: true }), body, '')).status).toBe(
      401,
    );
    expect(
      (await postBind(makeRaw({ nonPrimary: true }), body, '')).status,
    ).toBe(403);
    expect(
      (await bindCwd(buildApp({}, { standbyOnly: false }).app, dir)).status,
    ).toBe(404);
  });

  it('validates workspaceCwd, metadata, nesting, reserved roots, capacity, and shutdown', async () => {
    const dir = makeDir('bind-valid-');
    const reserved = makeDir('bind-res-');
    const file = path.join(dir, 'f.txt');
    fs.writeFileSync(file, 'hi');
    const { app, primary } = buildApp({
      liveConversationWorkspace: {
        rootPath: reserved,
        ensureReady: async () => ({ ok: true, canonicalPath: reserved }),
      } as unknown as ServeAppDeps['liveConversationWorkspace'],
    });
    const nested = path.join(primary.workspaceCwd, 'sub');
    fs.mkdirSync(nested);

    for (const bad of [
      {},
      { workspaceCwd: 'relative/path' },
      { workspaceCwd: '/tmp/has\0null' },
      { workspaceCwd: `/${'a'.repeat(MAX_WORKSPACE_PATH_LENGTH)}` },
      { workspaceCwd: `${dir}/../other` },
      { workspaceCwd: path.join(dir, 'missing') },
      { workspaceCwd: file },
      { workspaceCwd: dir, compiledIndexPath: 123 },
      { workspaceCwd: dir, extensionPins: 'bad' },
      { workspaceCwd: dir, extensionPins: [{ name: 'a' }] },
      { workspaceCwd: dir, modelSpec: 'bad' },
      { workspaceCwd: dir, modelSpec: { model: 42 } },
      { workspaceCwd: dir, deferMcpDiscovery: 'yes' },
    ]) {
      expect((await postBind(app, bad)).status).toBe(400);
    }

    expect((await bindCwd(app, nested)).body.code).toBe('workspace_nested');
    expect((await bindCwd(app, reserved)).body.code).toBe(
      'conversation_workspace_reserved',
    );
    const capped = buildApp({}, { maxRegisteredWorkspaces: 1 }).app;
    expect((await bindCwd(capped, dir)).body.code).toBe(
      'workspace_limit_reached',
    );

    const closingApp = express();
    closingApp.use(express.json(), bearerAuth(STANDBY_TEST_TOKEN));
    registerStandbyControlRoutes(closingApp, {
      workspaceRegistry: createWorkspaceRegistry([
        makeStandbyRuntime(makeDir('cp-'), { primary: true }),
      ]),
      safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
      isClosing: () => true,
    });
    const cRes = await bindCwd(closingApp, dir);
    expect([cRes.status, cRes.body.code]).toEqual([
      503,
      'daemon_shutting_down',
    ]);
  });

  it('registers standby-bound workspace, supports idempotent persist, trust stability, and symlink idempotency', async () => {
    const dir = makeDir('bind-target-');
    const other = makeDir('bind-other-');
    const link = path.join(makeDir('bind-link-'), 'alias');
    fs.symlinkSync(dir, link);
    const pending: Array<{ cwd: string; req: PendingDirectBindRequest }> = [];
    const created: WorkspaceRuntime[] = [];
    const { app, registry } = buildApp({
      workspaceRegistrationStore: new WorkspaceRegistrationStore(
        path.join(makeDir('store-'), 'ws.json'),
      ),
      createWorkspaceRuntime: async (cwd, o) => {
        expect(o).toEqual({ provenance: 'standby-bound', trusted: true });
        const rt = makeStandbyRuntime(cwd, {
          primary: false,
          pid: 7777,
          provenance: o.provenance,
        });
        created.push(rt);
        return rt;
      },
      registerPendingDirectBind: (cwd, req) => {
        pending.push({ cwd, req });
        return () => {};
      },
    });

    const rev0 = registry.revision ?? 0;
    const first = await postBind(app, {
      workspaceCwd: dir,
      compiledIndexPath: '',
      extensionPins: null,
      modelSpec: { provider: 'openai', model: 'qwen-max', mode: 'default' },
      deferMcpDiscovery: true,
    });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      bound: true,
      workspaceCwd: dir,
      acpPid: 7777,
    });
    expect(Number.isInteger(first.body.bindMs) && first.body.bindMs >= 0).toBe(
      true,
    );
    expect(registry.revision).toBeGreaterThan(rev0);
    expect(registry.getByWorkspaceCwd(dir)).toMatchObject({
      trusted: true,
      provenance: 'standby-bound',
    });
    expect(created[0]!.bridge.preheat).toHaveBeenCalledWith({
      keepAliveMs: 600_000,
    });
    expect(pending).toEqual([
      { cwd: dir, req: { standbyOnlyLightweightBootstrap: true } },
    ]);

    const pRes = await postWorkspace(app, { cwd: dir, persist: true });
    expect(pRes.status).toBe(200);
    expect(pRes.body).toMatchObject({
      cwd: dir,
      primary: false,
      trusted: true,
      persisted: true,
    });
    const dRes = await postWorkspace(app, { cwd: dir });
    expect([dRes.status, dRes.body.code]).toEqual([409, 'workspace_exists']);

    const drain = vi.fn(async () => {});
    const dispose = vi.fn(async () => {});
    const build = vi.fn(async () => {
      throw new Error('should not rebuild');
    });
    const snap = {
      revision: 'rev-2',
      folderTrustEnabled: true,
      ideTrust: undefined,
      trustedFolders: {
        [registry.primary.workspaceCwd]: TrustLevel.TRUST_FOLDER,
        [dir]: TrustLevel.DO_NOT_TRUST,
      },
    };
    await createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => snap,
      buildRuntime: build,
      drainRuntime: drain,
      disposeRuntime: dispose,
    }).reconcile(snap);
    expect([drain, dispose, build].map((fn) => fn.mock.calls.length)).toEqual([
      0, 0, 0,
    ]);
    expect(registry.getByWorkspaceCwd(dir)).toBe(created[0]);

    expect((await bindCwd(app, link)).body).toEqual({
      bound: true,
      workspaceCwd: link,
      acpPid: 7777,
      bindMs: 0,
    });
    expect(created[0]!.bridge.preheat).toHaveBeenCalledTimes(1);
    const conflict = await bindCwd(app, other);
    expect([conflict.status, conflict.body.code]).toEqual([
      409,
      'STANDBY_ALREADY_BOUND',
    ]);
  });

  it('rolls back on bind failure, allows retry, and serializes concurrent binds', async () => {
    const dirA = makeDir('bind-fa-');
    const dirB = makeDir('bind-ok-');
    const other = makeDir('bind-ot-');
    const disposed: string[] = [];
    let gate = deferred();
    let started = deferred();
    let shouldFail = true;
    const { app, registry } = buildApp({
      createWorkspaceRuntime: runtimeFactory(async () => {
        started.resolve();
        await gate.promise;
        if (shouldFail) throw new Error('preheat fail');
      }, 5555),
      disposeUnpublishedWorkspaceRuntime: async (rt) => {
        disposed.push(rt.workspaceCwd);
      },
    });

    const rev0 = registry.revision;
    const first = bindCwd(app, dirA).then((r) => r);
    await started.promise;
    const otherRes = await bindCwd(app, other);
    expect([otherRes.status, otherRes.body.code]).toEqual([
      409,
      'STANDBY_ALREADY_BOUND',
    ]);

    gate.resolve();
    expect((await first).status).toBe(500);
    expect(disposed).toEqual([dirA]);
    expect(registry.getByWorkspaceCwd(dirA)).toBeUndefined();
    expect(registry.revision).toBe(rev0);

    shouldFail = false;
    gate = deferred();
    started = deferred();
    const rA = bindCwd(app, dirB).then((r) => r);
    await started.promise;
    const rB = bindCwd(app, dirB).then((r) => r);
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    const [a, b] = await Promise.all([rA, rB]);
    expect([a.status, b.status, a.body.acpPid, b.body.acpPid]).toEqual([
      200, 200, 5555, 5555,
    ]);
    expect(registry.getByWorkspaceCwd(dirB)).toBeDefined();
  });

  it('keeps primary runtime virtual-ready latched across bind and failed bind without consuming standby', async () => {
    const failDir = makeDir('bind-vf-');
    const targetDir = makeDir('bind-vt-');
    let poolReady = false;
    const started = deferred();
    const gate = deferred();
    const { app, primary } = buildApp({
      standbyPool: {
        snapshot: () => ({ state: poolReady ? 'ready' : 'idle' }),
        waitForReady: async () => {
          poolReady = true;
          return true;
        },
      } as unknown as StandbyChannelPool,
      createWorkspaceRuntime: runtimeFactory(async (cwd) => {
        if (cwd === failDir) {
          poolReady = false;
          throw new Error('fail');
        }
        started.resolve();
        await gate.promise;
      }, 8888),
    });

    const enc = encodeURIComponent(primary.workspaceCwd);
    const stUrl = `/workspaces/${enc}/runtime/status`;
    const liveObj = { state: 'live', runtimeLive: true, runtimeEpoch: 1 };
    expect((await getAuthed(app, stUrl)).body).toMatchObject({
      state: 'starting',
      runtimeLive: false,
      runtimeEpoch: 0,
    });
    const res = await request(app)
      .post(`/workspaces/${enc}/runtime/ensure`)
      .set('Host', '127.0.0.1:0')
      .set('Origin', 'http://127.0.0.1:0')
      .set('Authorization', `Bearer ${STANDBY_TEST_TOKEN}`);
    expect(res.body).toEqual({
      v: 1,
      workspaceCwd: primary.workspaceCwd,
      ...liveObj,
      capabilities: {
        mcp: { state: 'ready', revision: 1, runtimeEpoch: 1 },
        skills: { state: 'ready', revision: 1, runtimeEpoch: 1 },
      },
    });
    expect(primary.bridge.preheat).not.toHaveBeenCalled();

    expect((await bindCwd(app, failDir)).status).toBe(500);
    expect((await getAuthed(app, stUrl)).body).toMatchObject(liveObj);

    const req = bindCwd(app, targetDir).then((r) => r);
    await started.promise;
    poolReady = false;
    expect(
      (await getAuthed(app, '/workspace/runtime/status')).body,
    ).toMatchObject(liveObj);
    gate.resolve();
    expect((await req).status).toBe(200);
    expect((await getAuthed(app, stUrl)).body).toMatchObject(liveObj);
    expect(primary.bridge.preheat).not.toHaveBeenCalled();
  });
});
