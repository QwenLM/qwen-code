/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import express, { type Request } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  _setSandboxMountExistsForTest,
  MAX_WORKSPACE_PATH_LENGTH,
} from '@qwen-code/acp-bridge/workspacePaths';
import { AUTHENTICATED_REQUEST } from '../auth.js';
import { tagListener } from '../local-control/listener-identity.js';
import { setRequestOAuthSession } from '../remote-oauth/csrf.js';
import type { ServeAppDeps } from '../server.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  registerStandbyControlRoutes,
  type PendingDirectBindRequest,
} from './standby-control.js';
import {
  authed,
  bindCode,
  bindCwd,
  createTempDirTracker,
  deferred,
  makeStandbyRuntime,
  makeStandbyServeApp,
  postBind,
  runtimeFactory,
} from './__tests__/standby-control-fixture.js';

describe('POST /qwen/control/standby/bind', () => {
  const { makeDir, cleanup } = createTempDirTracker();
  afterEach(cleanup);

  const buildApp = (
    deps: Partial<ServeAppDeps> = {},
    extra: Parameters<typeof makeStandbyServeApp>[2] = {},
  ) =>
    makeStandbyServeApp(
      makeDir('p-'),
      { createWorkspaceRuntime: runtimeFactory(undefined, 9001), ...deps },
      extra,
    );

  const makeRaw = (mode: 'oauth' | 'nonPrimary' | 'closing') => {
    const p = makeStandbyRuntime(makeDir('p-'), { primary: true });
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
    registerStandbyControlRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([p]),
      safeBody: (r) => (r.body ?? {}) as Record<string, unknown>,
      isClosing: mode === 'closing' ? () => true : undefined,
    });
    if (mode !== 'nonPrimary') return app;
    const srv = http.createServer(app);
    return (tagListener(srv, { kind: 'local-control' }), srv);
  };

  it('enforces auth, listener, validation, nesting, capacity, shutdown, and sandbox paths', async () => {
    const [dir, resDir] = [makeDir('v-'), makeDir('r-')];
    const file = path.join(dir, 'f.txt');
    fs.writeFileSync(file, 'hi');
    const lcw = {
      rootPath: resDir,
      ensureReady: async () => ({ ok: true, canonicalPath: resDir }),
    } as unknown as ServeAppDeps['liveConversationWorkspace'];
    const { app, primary } = buildApp({ liveConversationWorkspace: lcw });
    const nested = path.join(primary.workspaceCwd, 'sub');
    fs.mkdirSync(nested);

    const raw = { workspaceCwd: dir };
    const noTok = buildApp({}, { token: '' }).app;
    const noSb = buildApp({}, { standbyOnly: false }).app;
    const authRes = await Promise.all([
      postBind(noTok, raw, ''),
      postBind(app, raw, ''),
      postBind(makeRaw('oauth'), raw, ''),
      postBind(makeRaw('nonPrimary'), raw, ''),
      bindCwd(noSb, dir),
    ]);
    expect(authRes.map((r) => r.status)).toEqual([401, 401, 401, 403, 404]);
    const long = `/${'a'.repeat(MAX_WORKSPACE_PATH_LENGTH)}`;
    const badCwds = [
      '',
      ...'rel /tmp/a\0b //'.split(' '),
      long,
      `${dir}/../o`,
      `${dir}//`,
      `${dir}/no`,
      file,
    ];
    const bads: object[] = [
      ...badCwds.map((c) => (c ? { workspaceCwd: c } : {})),
      { ...raw, compiledIndexPath: 123 },
      { ...raw, extensionPins: [{ name: 'a' }] },
      { ...raw, modelSpec: { model: 42 } },
      { ...raw, deferMcpDiscovery: 'yes' },
    ];
    for (const b of bads) expect((await postBind(app, b)).status).toBe(400);
    const cap1 = buildApp({}, { maxRegisteredWorkspaces: 1 }).app;
    expect(await bindCode(app, nested)).toBe('workspace_nested');
    expect(await bindCode(app, resDir)).toBe('conversation_workspace_reserved');
    expect(await bindCode(cap1, dir)).toBe('workspace_limit_reached');
    const cl = await postBind(makeRaw('closing'), raw, '');
    expect(cl.body.code).toBe('daemon_shutting_down');
    const prev = process.env['SANDBOX'];
    try {
      delete process.env['SANDBOX'];
      const r1 = await bindCode(app, 'C:\\work\\proj');
      process.env['SANDBOX'] = 'docker';
      _setSandboxMountExistsForTest((p) => p === '/c/work/proj');
      const r2 = await bindCode(app, 'C:\\work\\proj');
      expect([r1, r2]).toEqual([
        process.platform === 'win32'
          ? 'INVALID_WORKSPACE_CWD'
          : 'INVALID_REQUEST',
        'INVALID_WORKSPACE_CWD',
      ]);
    } finally {
      _setSandboxMountExistsForTest(undefined);
      if (prev === undefined) delete process.env['SANDBOX'];
      else process.env['SANDBOX'] = prev;
    }
  });

  it('registers standby-bound workspace, supports idempotent persist/symlink, sanitized 500 rollback, and coalescing', async () => {
    const [dir, other, dirA, dirB] = 'toab'.split('').map((k) => makeDir(k));
    const link = path.join(makeDir('lnk-'), 'alias');
    fs.symlinkSync(dir!, link);
    const pending: Array<{ cwd: string; req: PendingDirectBindRequest }> = [];
    const store = new WorkspaceRegistrationStore(
      path.join(makeDir('st-'), 'ws.json'),
    );
    const { app, registry } = buildApp({
      workspaceRegistrationStore: store,
      createWorkspaceRuntime: runtimeFactory(async (_c, o) => {
        expect(o).toEqual({ provenance: 'standby-bound', trusted: true });
        return 7777;
      }),
      registerPendingDirectBind: (cwd, req) => (
        pending.push({ cwd, req }),
        () => {}
      ),
    });

    const rev0 = registry.revision ?? 0;
    const withSep = `${dir!}${path.sep}`;
    const first = await postBind(app, {
      workspaceCwd: withSep,
      compiledIndexPath: '',
      extensionPins: null,
      modelSpec: { provider: 'openai', model: 'qwen-max', mode: 'default' },
      deferMcpDiscovery: true,
    });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      bound: true,
      workspaceCwd: withSep,
      acpPid: 7777,
    });
    expect(first.body.bindMs).toBeGreaterThanOrEqual(0);
    expect(registry.revision).toBeGreaterThan(rev0);
    const preheat = registry.getByWorkspaceCwd(dir!)?.bridge.preheat;
    expect(preheat).toHaveBeenCalledWith({ keepAliveMs: 600_000 });
    expect(pending).toEqual([
      {
        cwd: dir,
        req: {
          standbyOnlyLightweightBootstrap: true,
          modelSpec: { provider: 'openai', model: 'qwen-max', mode: 'default' },
        },
      },
    ]);
    const pRes = await authed(app, 'post', '/workspaces', {
      cwd: dir,
      persist: true,
    });
    const dup = await authed(app, 'post', '/workspaces', { cwd: dir });
    const alias = await bindCwd(app, link);
    expect([pRes.status, pRes.body.persisted]).toEqual([200, true]);
    expect(dup.body.code).toBe('workspace_exists');
    expect(alias.body).toEqual({
      bound: true,
      workspaceCwd: link,
      acpPid: 7777,
      bindMs: 0,
    });
    expect(await bindCode(app, other!)).toBe('STANDBY_ALREADY_BOUND');
    const disposed: string[] = [];
    let [gate, started, shouldFail] = [deferred(), deferred(), true];
    const { app: rApp, registry: rReg } = buildApp({
      createWorkspaceRuntime: runtimeFactory(async () => {
        started.resolve();
        await gate.promise;
        if (shouldFail) throw new Error('secret-preheat-fail');
      }, 5555),
      disposeUnpublishedWorkspaceRuntime: async (rt) => {
        disposed.push(rt.workspaceCwd);
      },
    });
    const revStart = rReg.revision;
    const fReq = bindCwd(rApp, dirA!).then((r) => r);
    await started.promise;
    expect(await bindCode(rApp, other!)).toBe('STANDBY_ALREADY_BOUND');
    gate.resolve();
    const failRes = await fReq;
    expect(failRes.status).toBe(500);
    expect(failRes.body).toEqual({
      code: 'STANDBY_BIND_FAILED',
      error: 'Failed to bind standby ACP.',
    });
    expect(disposed).toEqual([dirA]);
    expect(rReg.getByWorkspaceCwd(dirA!)).toBeUndefined();
    expect(rReg.revision).toBe(revStart);
    [shouldFail, gate, started] = [false, deferred(), deferred()];
    const rA = bindCwd(rApp, dirB!).then((r) => r);
    await started.promise;
    const rB = bindCwd(rApp, dirB!).then((r) => r);
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    const [a, b] = await Promise.all([rA, rB]);
    expect([a.status, b.status, a.body.acpPid, b.body.acpPid]).toEqual([
      200, 200, 5555, 5555,
    ]);
  });

  it('rejects malformed modelSpec and non-boolean deferMcpDiscovery with 400', async () => {
    const dir = makeDir('standby-val-');
    const { app } = buildApp();
    for (const bad of [
      { workspaceCwd: dir, deferMcpDiscovery: 'yes' },
      { workspaceCwd: dir, modelSpec: 'openai' },
      { workspaceCwd: dir, modelSpec: { provider: 42 } },
      { workspaceCwd: dir, modelSpec: { model: 'x'.repeat(257) } },
    ]) {
      const res = await postBind(app, bad);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_REQUEST');
    }
  });
});
