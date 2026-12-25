/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as http from 'node:http';
import type { Application } from 'express';
import request from 'supertest';
import { vi } from 'vitest';
import {
  ACP_STANDBY_BIND_MARKER,
  ACP_STANDBY_BOUND_MARKER,
  ACP_STANDBY_READY_MARKER,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import type {
  AcpSessionBridge,
  BridgeWorkspaceRuntimeLifecycleSnapshot,
} from '../../acp-session-bridge.js';
import type { WorkspaceRuntimeProvenance } from '../../managed-scratch-workspace.js';
import { createServeApp, type ServeAppDeps } from '../../server.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../../workspace-registry.js';

export const STANDBY_TEST_TOKEN = 'secret-token-123';
const HOST = '127.0.0.1:0';
const AUTH = `Bearer ${STANDBY_TEST_TOKEN}`;

export function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((r) => (resolve = r)), resolve };
}

export function createStandbyStubScript(dir: string): string {
  const p = path.join(dir, 'standby-serve-stub.mjs');
  const T = JSON.stringify(PRIVATE_ACP_STANDBY_TOKEN_ENV);
  const R = JSON.stringify(ACP_STANDBY_READY_MARKER);
  const B = JSON.stringify(ACP_STANDBY_BIND_MARKER);
  const D = JSON.stringify(ACP_STANDBY_BOUND_MARKER);
  fs.writeFileSync(
    p,
    `import rl from 'node:readline';
for (const s of ['SIGTERM','SIGINT']) process.on(s, () => process.exit(0));
const tok = process.env[${T}]; delete process.env[${T}];
const out = (o) => process.stdout.write(JSON.stringify(o)+'\\n');
if (tok) { out({ ${R}: 1, pid: process.pid }); const i = rl.createInterface({ input: process.stdin, crlfDelay: Infinity });
  i.once('line', (l) => { i.close(); const m = JSON.parse(l); if (m[${B}] !== 1 || m.token !== tok) { out({ ${D}: 0, error: 'unauthorized' }); process.exit(1); } out({ ${D}: 1 }); }); }
setInterval(() => {}, 10_000);`,
    'utf8',
  );
  return p;
}

export function makeStandbyRuntime(
  workspaceCwd: string,
  o: {
    primary: boolean;
    pid?: number;
    trusted?: boolean;
    provenance?: WorkspaceRuntimeProvenance;
    preheatImpl?: (opts?: { keepAliveMs?: number }) => Promise<number | void>;
    shutdownImpl?: () => Promise<void>;
  },
): WorkspaceRuntime {
  let snap: BridgeWorkspaceRuntimeLifecycleSnapshot = {
    state: 'cold',
    runtimeLive: false,
    runtimeEpoch: 0,
    activeWork: false,
  };
  let livePid: number | undefined;
  let live = false;
  const prov = o.provenance ?? (o.primary ? 'existing' : 'standby-bound');
  const clear = () => {
    live = false;
    livePid = undefined;
  };
  return {
    workspaceId: `ws-${path.basename(workspaceCwd)}`,
    workspaceCwd,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.runtime'),
    primary: o.primary,
    trusted: o.trusted ?? true,
    trustMaterialization: String(o.trusted ?? true),
    provenance: prov,
    removable:
      !o.primary && prov !== 'live-conversation' && prov !== 'standby-bound',
    env: { mode: 'parent-process', overlayKeys: [] },
    generationGuard: createWorkspaceGenerationGuard(),
    bridge: {
      sessionCount: 0,
      permissionPolicy: 'first-responder',
      isChannelLive: () => live,
      preheat: vi.fn(async (po?: { keepAliveMs?: number }) => {
        const pid = await o.preheatImpl?.(po);
        livePid = typeof pid === 'number' ? pid : (o.pid ?? 4242);
        live = true;
        snap = {
          state: 'idle',
          runtimeLive: true,
          runtimeEpoch: snap.runtimeEpoch + 1,
          activeWork: false,
        };
      }),
      shutdown: vi.fn(async () => {
        clear();
        await o.shutdownImpl?.();
      }),
      killAllSync: vi.fn(clear),
      getWorkspaceControlPid: () => livePid,
      getWorkspaceRuntimeLifecycleSnapshot: () => snap,
      publishWorkspaceEvent: vi.fn(),
    } as unknown as AcpSessionBridge,
    workspaceService: {},
    routeFileSystemFactory: { sshWorkspace: undefined },
    clientMcpSenderRegistry: {},
  } as unknown as WorkspaceRuntime;
}

export function createTempDirTracker() {
  const dirs: string[] = [];
  return {
    makeDir: (prefix: string) => {
      const c = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), prefix)),
      );
      dirs.push(c);
      return c;
    },
    cleanup: () =>
      dirs
        .splice(0)
        .forEach((d) => fs.rmSync(d, { recursive: true, force: true })),
  };
}

export const runtimeFactory =
  (
    preheatImpl?: (
      cwd: string,
      o: { provenance: WorkspaceRuntimeProvenance; trusted?: boolean },
    ) => Promise<number | void>,
    pid?: number,
  ): NonNullable<ServeAppDeps['createWorkspaceRuntime']> =>
  async (cwd, o) =>
    makeStandbyRuntime(cwd, {
      primary: false,
      pid,
      trusted: o.trusted ?? true,
      provenance: o.provenance,
      preheatImpl: preheatImpl ? () => preheatImpl(cwd, o) : undefined,
    });

export function makeStandbyServeApp(
  primaryDir: string,
  deps: ServeAppDeps = {},
  extraOpts: Partial<Parameters<typeof createServeApp>[0]> = {},
) {
  const registry =
    deps.workspaceRegistry ??
    createWorkspaceRegistry([
      makeStandbyRuntime(primaryDir, { primary: true, pid: 1111 }),
    ]);
  const app = createServeApp(
    {
      hostname: '127.0.0.1',
      port: 0,
      mode: 'http-bridge',
      token: STANDBY_TEST_TOKEN,
      workspace: primaryDir,
      standbyOnly: true,
      ...extraOpts,
    },
    () => 0,
    { workspaceRegistry: registry, ...deps },
  );
  return { app, registry, primary: registry.primary };
}

export const postBind = (
  target: Application | http.Server,
  body: object,
  token = STANDBY_TEST_TOKEN,
) => {
  const r = request(target)
    .post('/qwen/control/standby/bind')
    .set('Host', HOST);
  if (token) r.set('Authorization', `Bearer ${token}`);
  return r.send(body);
};

export const bindCwd = (target: Application | http.Server, cwd: string) =>
  postBind(target, { workspaceCwd: cwd });

export const postWorkspace = (app: Application, body: object) =>
  request(app)
    .post('/workspaces')
    .set('Host', HOST)
    .set('Origin', `http://${HOST}`)
    .set('Authorization', AUTH)
    .send(body);

export const getAuthed = (app: Application, url: string) =>
  request(app).get(url).set('Host', HOST).set('Authorization', AUTH);
