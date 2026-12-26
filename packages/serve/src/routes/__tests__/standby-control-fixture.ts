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
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  ACP_STANDBY_BIND_MARKER,
  ACP_STANDBY_BOUND_MARKER,
  ACP_STANDBY_READY_MARKER,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import type { AcpSessionBridge } from '../../acp-session-bridge.js';
import type { WorkspaceRuntimeProvenance as Prov } from '../../managed-scratch-workspace.js';
import { createServeApp, type ServeAppDeps } from '../../server.js';
import { WorkspaceVoiceCoordinator } from '../../voice/workspace-voice-coordinator.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../../workspace-registry.js';
import { createDaemonWorkspaceService } from '../../workspace-service/index.js';
import type { StandbyBindStateReader } from '../standby-control.js';
import type { WorkspaceRuntimeRemovalController } from '../workspace-management.js';

export const STANDBY_TEST_TOKEN = 'secret-token-123';
const AUTH = {
  Host: '127.0.0.1:0',
  Origin: 'http://127.0.0.1:0',
  Authorization: `Bearer ${STANDBY_TEST_TOKEN}`,
};
type AppTarget = Application | http.Server;

export const deferred = () => {
  let resolve!: () => void;
  return { promise: new Promise<void>((r) => (resolve = r)), resolve };
};

export function createStandbyStubScript(dir: string): string {
  const [p, q] = [path.join(dir, 'standby-serve-stub.mjs'), JSON.stringify];
  fs.writeFileSync(
    p,
    `import rl from 'node:readline';
for (const s of ['SIGTERM','SIGINT']) process.on(s, () => process.exit(0));
const t=process.env[${q(PRIVATE_ACP_STANDBY_TOKEN_ENV)}]; delete process.env[${q(PRIVATE_ACP_STANDBY_TOKEN_ENV)}];
const out=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');
if(t){out({${q(ACP_STANDBY_READY_MARKER)}:1,pid:process.pid});const i=rl.createInterface({input:process.stdin,crlfDelay:Infinity});i.once('line',(l)=>{i.close();const m=JSON.parse(l);if(m[${q(ACP_STANDBY_BIND_MARKER)}]!==1||m.token!==t){out({${q(ACP_STANDBY_BOUND_MARKER)}:0,error:'unauthorized'});process.exit(1);}out({${q(ACP_STANDBY_BOUND_MARKER)}:1});});}
setInterval(()=>{},10_000);`,
  );
  return p;
}

type RuntimeOpts = {
  primary: boolean;
  pid?: number;
  trusted?: boolean;
  provenance?: Prov;
  preheatImpl?: (opts?: { keepAliveMs?: number }) => Promise<number | void>;
  shutdownImpl?: () => Promise<void>;
  onReloadDaemonEnv?: () => void;
};

export function makeStandbyRuntime(
  workspaceCwd: string,
  o: RuntimeOpts,
): WorkspaceRuntime {
  let [live, epoch, livePid] = [false, 0, undefined as number | undefined];
  const prov = o.provenance ?? (o.primary ? 'existing' : 'standby-bound');
  const clear = () => ((live = false), (livePid = undefined));
  const [guard, noop, trusted] = [
    createWorkspaceGenerationGuard(),
    vi.fn(),
    o.trusted ?? true,
  ];
  const env = { updatedKeys: [], removedKeys: [] };
  const bridge = {
    sessionCount: 0,
    permissionPolicy: 'first-responder',
    isChannelLive: () => live,
    preheat: vi.fn(async (po?: { keepAliveMs?: number }) => {
      const pid = await o.preheatImpl?.(po);
      livePid = typeof pid === 'number' ? pid : (o.pid ?? 4242);
      live = true;
      epoch += 1;
    }),
    shutdown: vi.fn(async () => (clear(), await o.shutdownImpl?.())),
    killAllSync: vi.fn(clear),
    getWorkspaceControlPid: () => livePid,
    getWorkspaceRuntimeLifecycleSnapshot: () => ({
      state: live ? 'idle' : 'cold',
      runtimeLive: live,
      runtimeEpoch: epoch,
      activeWork: false,
    }),
    publishWorkspaceEvent: noop,
  } as unknown as AcpSessionBridge;
  const workspaceService = createDaemonWorkspaceService({
    boundWorkspace: workspaceCwd,
    isWorkspaceTrusted: () => trusted,
    assertGenerationOpen: () => guard.assertOpen(),
    contextFilename: 'QWEN.md',
    isChannelLive: () => live,
    persistDisabledTools: noop,
    persistDisabledSkills: noop,
    persistDisabledSkillsBatch: noop,
    reloadDaemonEnv: async () => (
      o.onReloadDaemonEnv?.(),
      { ...env, runtimeEnvironmentApplied: true }
    ),
    queryWorkspaceStatus: noop,
    invokeWorkspaceCommand: (async () => {
      if (!live) throw new SessionNotFoundError('not running');
      return { env, changedKeys: [] };
    }) as AcpSessionBridge['invokeWorkspaceCommand'],
    publishWorkspaceEvent: noop,
  });
  return {
    workspaceId: `ws-${path.basename(workspaceCwd)}`,
    workspaceCwd,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.runtime'),
    primary: o.primary,
    trusted,
    trustMaterialization: String(trusted),
    provenance: prov,
    removable:
      !o.primary && !['live-conversation', 'standby-bound'].includes(prov),
    env: { mode: 'parent-process', overlayKeys: [] },
    generationGuard: guard,
    bridge,
    workspaceService,
    routeFileSystemFactory: { sshWorkspace: undefined },
    clientMcpSenderRegistry: {},
  } as unknown as WorkspaceRuntime;
}

export const createTempDirTracker = () => {
  const dirs: string[] = [];
  const makeDir = (p: string) => {
    const c = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));
    return (dirs.push(c), c);
  };
  const cleanup = () => {
    for (const d of dirs.splice(0))
      fs.rmSync(d, { recursive: true, force: true });
  };
  return { makeDir, cleanup };
};
type RFactory = NonNullable<ServeAppDeps['createWorkspaceRuntime']>;
export const runtimeFactory =
  (
    preheatImpl?: (
      cwd: string,
      o: { provenance: Prov; trusted?: boolean },
    ) => Promise<number | void>,
    pid?: number,
  ): RFactory =>
  async (cwd, o) =>
    makeStandbyRuntime(cwd, {
      primary: false,
      pid,
      trusted: o.trusted ?? true,
      provenance: o.provenance,
      preheatImpl: preheatImpl ? () => preheatImpl(cwd, o) : undefined,
    });
export const makeRemovalDeps = (reg: WorkspaceRegistry, dispose = vi.fn()) => {
  const fn = vi.fn();
  const act = { pendingSessionStarts: 0, channelWorkers: 0, voiceSessions: 0 };
  const workspaceRuntimeRemoval: WorkspaceRuntimeRemovalController = {
    beginDrain: fn,
    cancelDrain: fn,
    completeDrain: vi.fn(() => ({ discoveryRecordUpdated: true })),
    getActivity: () => act,
    disposeRuntime: dispose,
  };
  return {
    workspaceRuntimeRemoval,
    voiceCoordinator: new WorkspaceVoiceCoordinator(),
    getSessionBridges: () => reg.listManaged().map((r) => r.bridge),
  };
};
export const makeStandbyServeApp = (
  primaryDir: string,
  deps: ServeAppDeps = {},
  extraOpts: Partial<Parameters<typeof createServeApp>[0]> = {},
) => {
  const pRt = makeStandbyRuntime(primaryDir, { primary: true, pid: 1111 });
  const registry = deps.workspaceRegistry ?? createWorkspaceRegistry([pRt]);
  let bindState: StandbyBindStateReader | undefined;
  const base = {
    hostname: '127.0.0.1',
    port: 0,
    mode: 'http-bridge' as const,
    token: STANDBY_TEST_TOKEN,
    workspace: primaryDir,
    standbyOnly: true,
    ...extraOpts,
  };
  const app = createServeApp(base, () => 0, {
    workspaceRegistry: registry,
    ...deps,
    onStandbyBindStateReady: (r) => (
      (bindState = r),
      deps.onStandbyBindStateReady?.(r)
    ),
  });
  return { app, registry, primary: registry.primary, bindState };
};
export const postBind = (t: AppTarget, b: object, tok = STANDBY_TEST_TOKEN) => {
  const r = request(t)
    .post('/qwen/control/standby/bind')
    .set('Host', AUTH.Host);
  return (tok ? r.set('Authorization', `Bearer ${tok}`) : r).send(b);
};
export const bindCwd = (t: AppTarget, cwd: string) =>
  postBind(t, { workspaceCwd: cwd });
export const bindCode = async (t: AppTarget, cwd: string) =>
  (await bindCwd(t, cwd)).body.code;
export const authed = (
  app: Application,
  m: 'get' | 'post' | 'delete',
  u: string,
  body?: object,
) => {
  const req = request(app)[m](u).set(AUTH);
  return body ? req.send(body) : req;
};
