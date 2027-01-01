/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import express from 'express';
import request from 'supertest';
import { listenForRouteTest } from './loopback.test-helper.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { gzipJsonResponses } from '../gzip-response.js';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/environment.js';
import * as operatorSettings from '@qwen-code/settings/config/execution-sandbox-settings.js';
import {
  loadSettings,
  SETTINGS_VERSION,
} from '@qwen-code/settings/config/settings.js';
import { createAgentCollaborationSettingsReader } from '../server/agent-collaboration-settings.js';
import * as statCacheUtils from '../support/serve/stat-cache-utils.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerCapabilitiesRoutes } from './capabilities.js';
import { MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES } from '../workspace-route-runtime.js';

const mockShellConfiguration = vi.hoisted(() => ({
  value: undefined as
    | {
        shell: 'bash' | 'powershell' | 'cmd';
        executable: string;
        argsPrefix: string[];
      }
    | undefined,
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/shell-utils.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/shell-utils.js')
      >();
    return {
      ...actual,
      getShellConfiguration: () =>
        mockShellConfiguration.value ?? actual.getShellConfiguration(),
    };
  },
);

const globalLayersCapture = vi.hoisted(() => ({
  calls: 0,
  failures: 0,
  inCapture: 0,
  snapshots: [] as unknown[],
}));

// Count captures without replacing them: the reader only takes the snapshot
// path when its loader is the real `loadSettings`, so the wrapper must keep
// every other export (including that identity) intact.
vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: vi.fn(actual.loadSettings),
    readGlobalSettingsLayersSnapshot: () => {
      globalLayersCapture.calls += 1;
      if (globalLayersCapture.failures > 0) {
        globalLayersCapture.failures -= 1;
        throw new Error('synthetic global settings read failure');
      }
      globalLayersCapture.inCapture += 1;
      try {
        const snapshot = actual.readGlobalSettingsLayersSnapshot();
        globalLayersCapture.snapshots.push(snapshot);
        return snapshot;
      } finally {
        globalLayersCapture.inCapture -= 1;
      }
    },
  };
});

function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  primary: boolean,
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.runtime'),
    primary,
    trusted: true,
    removable: !primary,
    generationGuard: createWorkspaceGenerationGuard(),
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: {
      permissionPolicy: 'first-responder',
    } as unknown as AcpSessionBridge,
    workspaceService: {} as WorkspaceRuntime['workspaceService'],
    routeFileSystemFactory: {
      sshWorkspace: undefined,
    } as unknown as WorkspaceRuntime['routeFileSystemFactory'],
    clientMcpSenderRegistry: {} as WorkspaceRuntime['clientMcpSenderRegistry'],
    ...overrides,
  };
}

async function createCapabilitiesApp(options?: {
  workspaceCount?: number;
  workspaceCwds?: string[];
  features?: () => string[];
  generatedUiRoutesMounted?: boolean;
  prSettingsDisabled?: boolean;
  prSettingsMounted?: boolean;
  inboxPrTasksAvailable?: boolean;
  executionSandboxEnabled?: boolean;
  agentCollaborationEnabledFor?: ((cwd: string) => boolean) & {
    forPass?: () => (cwd: string) => boolean;
  };
}) {
  const cwds =
    options?.workspaceCwds ??
    Array.from(
      { length: options?.workspaceCount ?? 17 },
      (_, i) => `/tmp/qwen-cap-ws-${String(i + 1).padStart(2, '0')}`,
    );
  const runtimes = cwds.map((cwd, i) =>
    makeRuntime(`ws-${String(i + 1).padStart(2, '0')}`, cwd, i === 0),
  );
  const workspaceRegistry = createWorkspaceRegistry(runtimes);
  const currentServeFeatures = vi.fn(
    options?.features ??
      (() => [
        'workspace_session_live_state',
        'workspace_session_live_state_batch',
        'workspace_runtime_removal',
      ]),
  );
  const app = express();
  app.use(gzipJsonResponses());
  registerCapabilitiesRoutes(app, {
    qwenCodeVersion: '0.29.6',
    mode: 'http-bridge',
    currentServeFeatures: currentServeFeatures as never,
    boundWorkspace: runtimes[0]!.workspaceCwd,
    workspaceRegistry,
    permissionPolicy: 'first-responder',
    maxSessionsPerWorkspace: 32,
    maxRegisteredWorkspaces: 20,
    maxTotalSessions: undefined,
    maxPendingPromptsPerSession: 5,
    sessionRestoreTimeoutMs: 60_000,
    languageCodes: ['en', 'zh', 'auto'],
    daemonEnv: {},
    generatedUiRoutesMounted: options?.generatedUiRoutesMounted,
    prSettingsDisabled: options?.prSettingsDisabled,
    prSettingsMounted: options?.prSettingsMounted,
    inboxPrTasksAvailable: options?.inboxPrTasksAvailable,
    executionSandboxEnabled: options?.executionSandboxEnabled,
    agentCollaborationEnabledFor: options?.agentCollaborationEnabledFor,
  });
  return {
    app: await listenForRouteTest(app),
    workspaceRegistry,
    runtimes,
    currentServeFeatures,
  };
}

describe('GET /capabilities caching and ETag / 304', () => {
  const tmpDirs: string[] = [];
  const previousQwenHome = process.env['QWEN_HOME'];

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = previousQwenHome;
    }
    resetHomeEnvBootstrapForTesting();
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('retires first tasks across projects and invalidates the welcome ETag', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'first-task-'));
    tmpDirs.push(home);
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(home);
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(home);
    const { app, runtimes } = await createCapabilitiesApp({
      workspaceCount: 1,
    });
    const primary = runtimes[0]!;
    expect(
      (await request(app).get('/capabilities')).body.firstTaskAvailable,
    ).toBeUndefined();
    Object.assign(primary, { sessionRuntimeBaseDir: home, trusted: false });
    expect(
      (await request(app).get('/capabilities')).body.firstTaskAvailable,
    ).toBeUndefined();
    Object.assign(primary, { trusted: true });
    const first = await request(app).get('/capabilities').expect(200);
    expect(first.body.firstTaskAvailable).toBe(true);
    expect(first.body.sessionCloseRequireIdle).toBe(true);
    fs.mkdirSync(path.join(home, 'projects', 'other'), { recursive: true });
    const next = await request(app)
      .get('/capabilities')
      .set('If-None-Match', first.headers['etag'] as string)
      .expect(200);
    expect(next.body.firstTaskAvailable).toBeUndefined();
    fs.renameSync(path.join(home, 'projects'), path.join(home, 'old'));
    expect(
      (await request(app).get('/capabilities')).body.firstTaskAvailable,
    ).toBeUndefined();
  });

  it('hides first tasks while another non-live workspace is registered', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'first-task-'));
    tmpDirs.push(home);
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(home);
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(home);
    const { app, runtimes } = await createCapabilitiesApp({
      workspaceCount: 2,
    });
    Object.assign(runtimes[0]!, { sessionRuntimeBaseDir: home });
    const res = await request(app).get('/capabilities').expect(200);
    expect(res.body.firstTaskAvailable).toBeUndefined();
  });

  it('keeps first tasks while the only other workspace is a live conversation', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'first-task-'));
    tmpDirs.push(home);
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(home);
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(home);
    const { app, runtimes } = await createCapabilitiesApp({
      workspaceCount: 2,
    });
    Object.assign(runtimes[0]!, { sessionRuntimeBaseDir: home });
    Object.assign(runtimes[1]!, { provenance: 'live-conversation' as const });
    const live = await request(app).get('/capabilities').expect(200);
    expect(live.body.firstTaskAvailable).toBe(true);
    Object.assign(runtimes[1]!, { provenance: undefined });
    const persistent = await request(app)
      .get('/capabilities')
      .set('If-None-Match', live.headers['etag'] as string)
      .expect(200);
    expect(persistent.body.firstTaskAvailable).toBeUndefined();
    expect(persistent.headers['etag']).not.toBe(live.headers['etag']);
  });

  it('advertises reference search only on eligible bound runtimes and invalidates its ETag', async () => {
    const { app, runtimes } = await createCapabilitiesApp({
      workspaceCount: 3,
    });
    Object.assign(runtimes[0]!, { crossWorkspaceSessionReferences: true });
    Object.assign(runtimes[1]!, {
      crossWorkspaceSessionReferences: true,
      trusted: false,
    });
    const first = await request(app).get('/capabilities').expect(200);
    const rows = first.body.workspaces;
    expect(rows[0].crossWorkspaceSessionReferences).toBe(true);
    expect(rows[0].generatedUiAvailable).toBeUndefined();
    expect(rows[1].generatedUiAvailable).toBe(false);
    expect(rows[1].crossWorkspaceSessionReferences).toBeUndefined();
    expect(rows[2].crossWorkspaceSessionReferences).toBeUndefined();
    Object.assign(runtimes[0]!, {
      provenance: 'managed-scratch',
      generationGuard: { id: 'gen' } as never,
    });
    const next = await request(app)
      .get('/capabilities')
      .set('If-None-Match', first.headers['etag'] as string)
      .expect(200);
    expect(
      next.body.workspaces[0].crossWorkspaceSessionReferences,
    ).toBeUndefined();
    expect(next.body.workspaces[0].generatedUiAvailable).toBe(false);
    expect(next.headers['etag']).not.toBe(first.headers['etag']);
  });

  it('marks Generated UI unavailable when routes are not mounted or the environment is blocked', async () => {
    const hidden = await createCapabilitiesApp({
      workspaceCount: 2,
      generatedUiRoutesMounted: false,
    });
    Object.assign(hidden.runtimes[0]!, {
      generationGuard: { id: 'gen' } as never,
    });
    const unmounted = await request(hidden.app)
      .get('/capabilities')
      .expect(200);
    expect(unmounted.body.workspaces[0].generatedUiAvailable).toBe(false);
    expect(unmounted.body.workspaces[1].generatedUiAvailable).toBe(false);

    const blocked = await createCapabilitiesApp({ workspaceCount: 1 });
    Object.assign(blocked.runtimes[0]!, {
      generationGuard: { id: 'gen' } as never,
      env: {
        mode: 'runtime-overlay' as const,
        overlayKeys: ['QWEN_CODE_SAFE_MODE'],
        effectiveEnv: { QWEN_CODE_SAFE_MODE: '1' },
      },
    });
    const envDenied = await request(blocked.app)
      .get('/capabilities')
      .expect(200);
    expect(envDenied.body.workspaces[0].generatedUiAvailable).toBe(false);
  });

  it('marks active but structurally ineligible workspaces as unavailable', async () => {
    const { app, runtimes } = await createCapabilitiesApp({
      workspaceCount: 3,
    });
    Object.assign(runtimes[0]!, { trusted: false });
    Object.assign(runtimes[1]!.routeFileSystemFactory, {
      sshWorkspace: { host: 'remote', directory: '/' },
    });
    Object.assign(runtimes[2]!, { provenance: 'live-conversation' });
    const res = await request(app).get('/capabilities').expect(200);
    expect(
      res.body.workspaces.map(
        (row: { generatedUiAvailable?: boolean }) => row.generatedUiAvailable,
      ),
    ).toEqual([false, false, false]);
    expect(
      res.body.workspaces.map(
        (row: { inboxPrEligible?: boolean }) => row.inboxPrEligible,
      ),
    ).toEqual([false, false, false]);
    expect(res.body.workspaces[2].kind).toBe('live');
  });

  it('advertises inboxPrEligible only when the workspace is PR-eligible', async () => {
    const { app, runtimes } = await createCapabilitiesApp({
      workspaceCount: 2,
    });
    const first = await request(app).get('/capabilities').expect(200);
    expect(first.body.workspaces[0].inboxPrEligible).toBeUndefined();
    expect(first.body.workspaces[1].inboxPrEligible).toBeUndefined();
    Object.assign(runtimes[0]!, { provenance: 'managed-scratch' });
    const second = await request(app).get('/capabilities').expect(200);
    expect(second.body.workspaces[0].inboxPrEligible).toBe(false);
    expect(second.body.workspaces[1].inboxPrEligible).toBeUndefined();
    Object.assign(runtimes[0]!, { provenance: 'existing' });
    const accepted = await request(app).get('/capabilities').expect(200);
    expect(accepted.body.workspaces[0].inboxPrEligible).toBeUndefined();
    Object.assign(runtimes[0]!, { provenance: 'live-conversation' });
    const live = await request(app).get('/capabilities').expect(200);
    expect(live.body.workspaces[0].inboxPrEligible).toBe(false);
  });

  it('marks workspaces ineligible when PR settings routes are disabled', async () => {
    const { app } = await createCapabilitiesApp({
      workspaceCount: 2,
      prSettingsDisabled: true,
    });
    const res = await request(app).get('/capabilities').expect(200);
    expect(
      res.body.workspaces.map(
        (row: { inboxPrEligible?: boolean }) => row.inboxPrEligible,
      ),
    ).toEqual([false, false]);
  });

  it('marks workspaces ineligible when PR settings routes are not mounted', async () => {
    const { app } = await createCapabilitiesApp({
      workspaceCount: 1,
      prSettingsMounted: false,
    });
    const res = await request(app).get('/capabilities').expect(200);
    expect(res.body.workspaces[0].inboxPrEligible).toBe(false);
  });

  it('advertises task-route availability separately from workspace eligibility', async () => {
    const unavailable = await createCapabilitiesApp({
      workspaceCount: 1,
      inboxPrTasksAvailable: false,
    });
    const unavailableRes = await request(unavailable.app)
      .get('/capabilities')
      .expect(200);
    expect(unavailableRes.body.workspaces[0].inboxPrEligible).toBeUndefined();
    expect(unavailableRes.body.inboxPrTasksAvailable).toBe(false);

    const available = await createCapabilitiesApp({
      workspaceCount: 1,
      inboxPrTasksAvailable: true,
    });
    const availableRes = await request(available.app)
      .get('/capabilities')
      .expect(200);
    expect(availableRes.body.workspaces[0].inboxPrEligible).toBeUndefined();
    expect(availableRes.body.inboxPrTasksAvailable).toBe(true);
  });

  it('marks workspaces ineligible when execution sandbox is enabled', async () => {
    const { app } = await createCapabilitiesApp({
      workspaceCount: 1,
      executionSandboxEnabled: true,
    });
    const res = await request(app).get('/capabilities').expect(200);
    expect(res.body.workspaces[0].inboxPrEligible).toBe(false);
  });

  it('invalidates inboxPrEligible and its ETag when the generation guard closes', async () => {
    const { app, runtimes } = await createCapabilitiesApp({
      workspaceCount: 1,
    });
    const first = await request(app).get('/capabilities').expect(200);
    expect(first.body.workspaces[0].inboxPrEligible).toBeUndefined();
    const etag = first.headers['etag'] as string;
    runtimes[0]!.generationGuard!.close();
    const closed = await request(app).get('/capabilities').expect(200);
    expect(closed.body.workspaces[0].inboxPrEligible).toBe(false);
    expect(closed.headers['etag']).not.toBe(etag);
  });

  it('preserves weak ETag and serves 304 Not Modified on both gzip and identity paths', async () => {
    const { app } = await createCapabilitiesApp({ workspaceCount: 17 });

    const gzipFirst = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'gzip');
    expect(gzipFirst.status).toBe(200);
    expect(gzipFirst.headers['content-encoding']).toBe('gzip');
    expect(gzipFirst.headers['etag']).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(gzipFirst.headers['cache-control']).toBe('no-cache');
    expect(gzipFirst.headers['vary']).toContain('Accept-Encoding');
    expect(gzipFirst.body.workspaces).toHaveLength(17);
    expect(gzipFirst.body.shell).toBe(getShellConfiguration().shell);

    const etag = gzipFirst.headers['etag'] as string;

    const gzip304 = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag);
    expect(gzip304.status).toBe(304);
    expect(gzip304.headers['etag']).toBe(etag);
    expect(gzip304.text).toBe('');

    const identityFirst = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'identity');
    expect(identityFirst.status).toBe(200);
    expect(identityFirst.headers['content-encoding']).toBeUndefined();
    expect(identityFirst.headers['etag']).toBe(etag);
    expect(identityFirst.body).toEqual(gzipFirst.body);

    const identity304 = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'identity')
      .set('If-None-Match', etag);
    expect(identity304.status).toBe(304);

    // Weak comparison also matches strong-formatted tag and wildcard.
    const strongTag = etag.slice(2);
    const strongMatch = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', `"other", ${strongTag}`);
    expect(strongMatch.status).toBe(304);

    const wildcardMatch = await request(app)
      .get('/capabilities')
      .set('If-None-Match', '*');
    expect(wildcardMatch.status).toBe(304);

    // RFC 9110 §8.8.3 forbids whitespace between `W/` and opaque-tag.
    const spacedWeak = await request(app)
      .get('/capabilities')
      .set('If-None-Match', `W/ ${strongTag}`);
    expect(spacedWeak.status).toBe(200);

    // Quoted tags containing `,*,` must not be split into a wildcard match.
    const quotedCommaWildcard = await request(app)
      .get('/capabilities')
      .set('If-None-Match', '"a,*,b"');
    expect(quotedCommaWildcard.status).toBe(200);
  });

  it('appends Accept-Encoding to Vary without clobbering an existing Vary header', async () => {
    const app = express();
    app.use((_req, res, next) => {
      res.setHeader('Vary', 'Origin');
      next();
    });
    app.use(gzipJsonResponses());
    const runtime = makeRuntime('ws-01', '/tmp/qwen-cap-vary', true);
    registerCapabilitiesRoutes(app, {
      qwenCodeVersion: '0.29.6',
      mode: 'http-bridge',
      currentServeFeatures: (() => ['workspace_session_live_state']) as never,
      boundWorkspace: runtime.workspaceCwd,
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      permissionPolicy: 'first-responder',
      maxSessionsPerWorkspace: 32,
      maxRegisteredWorkspaces: 20,
      maxTotalSessions: undefined,
      maxPendingPromptsPerSession: 5,
      sessionRestoreTimeoutMs: 60_000,
      languageCodes: ['en'],
      daemonEnv: {},
    });

    const res = await request(await listenForRouteTest(app)).get(
      '/capabilities',
    );
    expect(res.status).toBe(200);
    expect(res.headers['vary']).toContain('Origin');
    expect(res.headers['vary']).toContain('Accept-Encoding');
  });

  it('supports HEAD /capabilities without a response body on both identity and gzip paths', async () => {
    const { app } = await createCapabilitiesApp({ workspaceCount: 17 });

    const headRes = await request(app)
      .head('/capabilities')
      .set('Accept-Encoding', 'identity');
    expect(headRes.status).toBe(200);
    expect(headRes.headers['etag']).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(Number(headRes.headers['content-length'])).toBeGreaterThan(0);
    expect(headRes.text).toBeUndefined();

    const headGzipRes = await request(app)
      .head('/capabilities')
      .set('Accept-Encoding', 'gzip');
    expect(headGzipRes.status).toBe(200);
    expect(headGzipRes.headers['content-encoding']).toBe('gzip');
    expect(headGzipRes.headers['etag']).toBe(headRes.headers['etag']);
    expect(Number(headGzipRes.headers['content-length'])).toBeGreaterThan(0);
    expect(Number(headGzipRes.headers['content-length'])).toBeLessThan(
      Number(headRes.headers['content-length']),
    );
    expect(headGzipRes.text).toBeUndefined();

    const head304 = await request(app)
      .head('/capabilities')
      .set('If-None-Match', headRes.headers['etag'] as string);
    expect(head304.status).toBe(304);
  });

  it('invalidates the cache and updates ETag when workspace registrations, metadata, or features change', async () => {
    let featureList = [
      'workspace_session_live_state',
      'workspace_runtime_removal',
    ];
    let collabEnabled = false;
    const { app, workspaceRegistry, runtimes } = await createCapabilitiesApp({
      workspaceCount: 2,
      features: () => [...featureList],
      agentCollaborationEnabledFor: () => collabEnabled,
    });

    const initial = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'gzip');
    const etag1 = initial.headers['etag'] as string;
    const rev0 = workspaceRegistry.revision!;

    // 1. Registering a new workspace advances revision and changes ETag.
    const extra = makeRuntime('ws-03', '/tmp/qwen-cap-ws-03', false);
    workspaceRegistry.add(extra);
    expect(workspaceRegistry.revision).toBeGreaterThan(rev0);

    const afterAdd = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag1);
    expect(afterAdd.status).toBe(200);
    expect(afterAdd.body.workspaces).toHaveLength(3);
    const etag2 = afterAdd.headers['etag'] as string;
    expect(etag2).not.toBe(etag1);

    // 2. Updating displayName via syncRuntimeMetadata changes ETag.
    const rev1 = workspaceRegistry.revision!;
    runtimes[1]!.displayName = 'Renamed Workspace';
    workspaceRegistry.syncRuntimeMetadata(runtimes[1]!);
    expect(workspaceRegistry.revision).toBeGreaterThan(rev1);

    const afterRename = await request(app)
      .get('/capabilities')
      .set('If-None-Match', etag2);
    expect(afterRename.status).toBe(200);
    expect(
      afterRename.body.workspaces.find((w: { id: string }) => w.id === 'ws-02')
        ?.displayName,
    ).toBe('Renamed Workspace');
    const etag3 = afterRename.headers['etag'] as string;
    expect(etag3).not.toBe(etag2);

    // 3. Dynamic feature / agentCollaboration toggle changes ETag.
    featureList = [...featureList, 'agent_collaboration_v1'];
    collabEnabled = true;
    const afterFeature = await request(app)
      .get('/capabilities')
      .set('If-None-Match', etag3);
    expect(afterFeature.status).toBe(200);
    expect(afterFeature.body.features).toContain('agent_collaboration_v1');
    expect(afterFeature.body.workspaces[0].agentCollaborationEnabled).toBe(
      true,
    );
    expect(afterFeature.headers['etag']).not.toBe(etag3);

    // 4. Draining and removing a workspace advances revision and updates ETag.
    const rev2 = workspaceRegistry.revision!;
    workspaceRegistry.beginDrain(extra);
    workspaceRegistry.completeDrain(extra);
    expect(workspaceRegistry.revision).toBeGreaterThan(rev2);

    const afterRemove = await request(app)
      .get('/capabilities')
      .set('If-None-Match', afterFeature.headers['etag'] as string);
    expect(afterRemove.status).toBe(200);
    expect(afterRemove.body.workspaces).toHaveLength(2);
  });

  it('avoids re-serializing cached payload on repeated requests', async () => {
    const { app } = await createCapabilitiesApp({ workspaceCount: 17 });
    const first = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'gzip');
    const etag = first.headers['etag'] as string;

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const hit304 = await request(app)
      .get('/capabilities')
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag);
    expect(hit304.status).toBe(304);
    // Only the lightweight cacheKey tuple is stringified, not the full envelope.
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    const serialized = stringifySpy.mock.results[0]?.value as string;
    expect(serialized).not.toContain('supportedLanguages');
  });

  it('caches agentCollaboration settings by file stat and reflects on-disk edits while surviving malformed JSON', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-collab-cache-'));
    tmpDirs.push(root);
    const home = path.join(root, 'home');
    const ws = path.join(root, 'workspace');
    const wsSettings = path.join(ws, '.qwen', 'settings.json');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.dirname(wsSettings), { recursive: true });
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();

    fs.writeFileSync(
      wsSettings,
      JSON.stringify({
        $version: SETTINGS_VERSION,
        experimental: { agentCollaboration: true },
      }),
    );

    const loaderSpy = vi.fn(loadSettings);
    const readCollab = createAgentCollaborationSettingsReader(loaderSpy);

    expect(readCollab(ws)).toBe(true);
    expect(loaderSpy).toHaveBeenCalledTimes(1);

    // Repeated call with unchanged files hits the stat cache without re-reading disk.
    expect(readCollab(ws)).toBe(true);
    expect(loaderSpy).toHaveBeenCalledTimes(1);

    // Mid-edit malformed JSON invalidates stat cache and preserves last valid true.
    fs.writeFileSync(wsSettings, '{');
    expect(readCollab(ws)).toBe(true);
    expect(loaderSpy).toHaveBeenCalledTimes(2);

    // Explicit opt-out is picked up immediately once written.
    fs.writeFileSync(
      wsSettings,
      JSON.stringify({
        $version: SETTINGS_VERSION,
        experimental: { agentCollaboration: false },
      }),
    );
    expect(readCollab(ws)).toBe(false);
    expect(loaderSpy).toHaveBeenCalledTimes(3);

    // Updating trustedFolders.json invalidates the fingerprint immediately.
    const trustedPath = path.join(home, 'trustedFolders.json');
    fs.writeFileSync(trustedPath, JSON.stringify({ [ws]: 'TRUST_FOLDER' }));
    expect(readCollab(ws)).toBe(false);
    expect(loaderSpy).toHaveBeenCalledTimes(4);

    // Transient load errors must NOT be locked into the cache.
    let failOnce = true;
    const flakyLoader = vi.fn((...args: Parameters<typeof loadSettings>) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('EBUSY');
      }
      return loadSettings(...args);
    });
    const flakyReader = createAgentCollaborationSettingsReader(flakyLoader);
    expect(flakyReader(ws)).toBe(false);
    expect(flakyLoader).toHaveBeenCalledTimes(1);
    // Next call retries even though no files changed, then caches the result.
    expect(flakyReader(ws)).toBe(false);
    expect(flakyLoader).toHaveBeenCalledTimes(2);
    expect(flakyReader(ws)).toBe(false);
    expect(flakyLoader).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached global layers across workspaces when user settings change', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qws-collab-global-'));
    const home = path.join(tmp, 'home');
    const wsA = path.join(tmp, 'ws-a');
    const wsB = path.join(tmp, 'ws-b');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    const userSettings = path.join(home, 'settings.json');
    fs.writeFileSync(
      userSettings,
      JSON.stringify({
        $version: SETTINGS_VERSION,
        experimental: { agentCollaboration: false },
      }),
    );

    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
    try {
      const readCollab = createAgentCollaborationSettingsReader();
      expect(readCollab(wsA)).toBe(false);
      expect(readCollab(wsB)).toBe(false);

      // Update global user settings and bump mtime so statSig changes cleanly.
      fs.writeFileSync(
        userSettings,
        JSON.stringify({
          $version: SETTINGS_VERSION,
          experimental: { agentCollaboration: true },
        }),
      );
      const future = new Date(Date.now() + 2_000);
      fs.utimesSync(userSettings, future, future);

      expect(readCollab(wsA)).toBe(true);
      expect(readCollab(wsB)).toBe(true);
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('invalidates the cached global layers when any operator policy file changes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qws-collab-operator-'));
    const home = path.join(tmp, 'home');
    const ws = path.join(tmp, 'ws');
    const sysDir = path.join(tmp, 'system');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.join(ws, '.qwen'), { recursive: true });
    fs.mkdirSync(sysDir, { recursive: true });
    const wsSettings = path.join(ws, '.qwen', 'settings.json');
    fs.writeFileSync(
      wsSettings,
      JSON.stringify({
        $version: SETTINGS_VERSION,
        experimental: { agentCollaboration: true },
      }),
    );

    const saved = {
      qwenHome: process.env['QWEN_HOME'],
      system: process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'],
      defaults: process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'],
    };
    process.env['QWEN_HOME'] = home;
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
      sysDir,
      'settings.json',
    );
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
      sysDir,
      'system-defaults.json',
    );
    resetHomeEnvBootstrapForTesting();

    try {
      const operatorPolicy = path.join(tmp, 'operator-policy.json');
      vi.spyOn(operatorSettings, 'getOperatorSettingsPaths').mockReturnValue([
        operatorPolicy,
      ]);
      globalLayersCapture.calls = 0;
      const readCollab = createAgentCollaborationSettingsReader();
      expect(readCollab(ws)).toBe(true);
      expect(globalLayersCapture.calls).toBe(1);
      expect(readCollab(ws)).toBe(true);
      expect(globalLayersCapture.calls).toBe(1);

      // Use a distinct operator path so this does not merely restat the
      // ordinary global layer. The real capture must also accept the policy;
      // a last-known collaboration answer cannot mask a reload failure.
      const operatorPaths = operatorSettings.getOperatorSettingsPaths();
      expect(operatorPaths).toEqual([operatorPolicy]);
      let expectedCalls = 1;
      for (const file of operatorPaths) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          JSON.stringify({
            $version: SETTINGS_VERSION,
            tools: {
              executionSandbox: {
                filesystem: 'workspace-write',
                network: 'closed',
              },
            },
          }),
        );
        const future = new Date(Date.now() + 2_000 + expectedCalls * 1_000);
        fs.utimesSync(file, future, future);
        expectedCalls += 1;
        expect(readCollab(ws)).toBe(true);
        expect(globalLayersCapture.calls).toBe(expectedCalls);
        expect(
          (
            globalLayersCapture.snapshots.at(-1) as
              | { errors: unknown[] }
              | undefined
          )?.errors,
        ).toEqual([]);
      }
    } finally {
      for (const [key, value] of [
        ['QWEN_HOME', saved.qwenHome],
        ['QWEN_CODE_SYSTEM_SETTINGS_PATH', saved.system],
        ['QWEN_CODE_SYSTEM_DEFAULTS_PATH', saved.defaults],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetHomeEnvBootstrapForTesting();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reuses one global layers capture across workspaces until a global file changes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qws-collab-reuse-'));
    const home = path.join(tmp, 'home');
    const wsA = path.join(tmp, 'ws-a');
    const wsB = path.join(tmp, 'ws-b');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    const userSettings = path.join(home, 'settings.json');
    const writeCollab = (enabled: boolean) => {
      fs.writeFileSync(
        userSettings,
        JSON.stringify({
          $version: SETTINGS_VERSION,
          experimental: { agentCollaboration: enabled },
        }),
      );
      const future = new Date(Date.now() + 2_000);
      fs.utimesSync(userSettings, future, future);
    };
    writeCollab(false);

    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();
    try {
      // Default loader: this is the only arm that exercises the snapshot path.
      const readCollab = createAgentCollaborationSettingsReader();
      const loaderSpy = vi.mocked(loadSettings);
      loaderSpy.mockClear();
      globalLayersCapture.calls = 0;
      globalLayersCapture.snapshots.length = 0;
      expect(readCollab(wsA)).toBe(false);
      expect(globalLayersCapture.calls).toBe(1);
      expect(globalLayersCapture.snapshots).toHaveLength(1);
      const options = loaderSpy.mock.calls.find(
        ([, candidate]) =>
          typeof candidate === 'object' &&
          candidate !== null &&
          candidate.globalLayersSnapshot !== undefined,
      )?.[1];
      expect(
        options && typeof options !== 'boolean'
          ? options.globalLayersSnapshot
          : undefined,
      ).toBe(globalLayersCapture.snapshots[0]);

      expect(readCollab(wsB)).toBe(false);
      expect(globalLayersCapture.calls).toBe(1);
      expect(loaderSpy).toHaveBeenLastCalledWith(
        wsB,
        expect.objectContaining({
          globalLayersSnapshot: globalLayersCapture.snapshots[0],
        }),
      );

      writeCollab(true);
      expect(readCollab(wsA)).toBe(true);
      expect(globalLayersCapture.calls).toBe(2);
      expect(readCollab(wsB)).toBe(true);
      expect(globalLayersCapture.calls).toBe(2);
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      resetHomeEnvBootstrapForTesting();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('hoists the global stat fingerprint to once per pass while keeping per-workspace and next-pass invalidation immediate', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qws-collab-pass-'));
    const home = path.join(tmp, 'home');
    const wsDirs = ['ws-a', 'ws-b', 'ws-c'].map((name) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(path.join(dir, '.qwen'), { recursive: true });
      return dir;
    });
    fs.mkdirSync(home, { recursive: true });
    const userSettings = path.join(home, 'settings.json');
    let mtimeStep = 2_000;
    const writeJson = (file: string, obj: unknown) => {
      fs.writeFileSync(file, JSON.stringify(obj));
      mtimeStep += 2_000;
      const t = new Date(Date.now() + mtimeStep);
      fs.utimesSync(file, t, t);
    };
    writeJson(userSettings, {
      $version: SETTINGS_VERSION,
      experimental: { agentCollaboration: false },
    });
    const trusted: Record<string, string> = {};
    for (const dir of wsDirs) trusted[dir] = 'TRUST_FOLDER';
    const trustedPath = path.join(home, 'trustedFolders.json');
    writeJson(trustedPath, trusted);

    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();
    const actualStatSig = statCacheUtils.statSig;
    const statSpy = vi
      .spyOn(statCacheUtils, 'statSig')
      .mockImplementation((target) =>
        target === trustedPath
          ? 'cached-folder-signature'
          : actualStatSig(target),
      );
    const realpathSpy = vi.spyOn(statCacheUtils, 'realpathOr');
    const countStat = (target: string) =>
      statSpy.mock.calls.filter(([p]) => p === target).length;
    const countRealpath = (target: string) =>
      realpathSpy.mock.calls.filter(([p]) => p === target).length;

    try {
      const readCollab = createAgentCollaborationSettingsReader();

      // An unused pass (e.g. zero trusted workspaces) must perform zero stats.
      statSpy.mockClear();
      realpathSpy.mockClear();
      readCollab.forPass();
      expect(statSpy).not.toHaveBeenCalled();
      expect(realpathSpy).not.toHaveBeenCalled();

      // Cold pass across 3 workspaces: global fingerprint computed once.
      globalLayersCapture.calls = 0;
      const pass1 = readCollab.forPass();
      expect(wsDirs.map((d) => pass1(d))).toEqual([false, false, false]);
      expect(countStat(userSettings)).toBe(1);
      expect(countStat(trustedPath)).toBe(1);
      expect(countRealpath(os.homedir())).toBe(1);
      expect(
        statSpy.mock.calls.some(([p]) => p === path.join(os.homedir(), '.env')),
      ).toBe(false);
      for (const dir of wsDirs) {
        expect(countStat(path.join(dir, '.qwen', 'settings.json'))).toBe(1);
      }
      expect(globalLayersCapture.calls).toBe(1);

      // Warm pass: one global stat plus only the per-workspace checks.
      statSpy.mockClear();
      realpathSpy.mockClear();
      vi.mocked(loadSettings).mockClear();
      const pass2 = readCollab.forPass();
      expect(wsDirs.map((d) => pass2(d))).toEqual([false, false, false]);
      expect(countStat(userSettings)).toBe(1);
      expect(countStat(trustedPath)).toBe(1);
      expect(countRealpath(os.homedir())).toBe(1);
      expect(globalLayersCapture.calls).toBe(1);
      expect(vi.mocked(loadSettings)).not.toHaveBeenCalled();

      // Per-workspace edit is observed on the very next pass (same tick).
      writeJson(path.join(wsDirs[1]!, '.qwen', 'settings.json'), {
        $version: SETTINGS_VERSION,
        experimental: { agentCollaboration: true },
      });
      const pass3 = readCollab.forPass();
      expect(wsDirs.map((d) => pass3(d))).toEqual([false, true, false]);

      // Global edit is observed on the very next pass (same tick).
      writeJson(userSettings, {
        $version: SETTINGS_VERSION,
        experimental: { agentCollaboration: true },
      });
      const pass4 = readCollab.forPass();
      expect(wsDirs.map((d) => pass4(d))).toEqual([true, true, true]);
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      resetHomeEnvBootstrapForTesting();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('GET /capabilities stats global settings once per request across multiple trusted workspaces', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qws-cap-pass-'));
    const home = path.join(tmp, 'home');
    const wsDirs = ['ws-1', 'ws-2', 'ws-3'].map((name) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(path.join(dir, '.qwen'), { recursive: true });
      return dir;
    });
    fs.mkdirSync(home, { recursive: true });
    const userSettings = path.join(home, 'settings.json');
    let mtimeStep = 2_000;
    const writeUser = (enabled: boolean) => {
      fs.writeFileSync(
        userSettings,
        JSON.stringify({
          $version: SETTINGS_VERSION,
          experimental: { agentCollaboration: enabled },
        }),
      );
      mtimeStep += 2_000;
      const t = new Date(Date.now() + mtimeStep);
      fs.utimesSync(userSettings, t, t);
    };
    writeUser(false);

    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();
    const statSpy = vi.spyOn(statCacheUtils, 'statSig');
    const countUserStats = () =>
      statSpy.mock.calls.filter(([p]) => p === userSettings).length;

    try {
      const { app } = await createCapabilitiesApp({
        workspaceCwds: wsDirs,
        features: () => ['agent_collaboration_v1'],
        agentCollaborationEnabledFor: createAgentCollaborationSettingsReader(),
      });

      // Cold request across 3 trusted workspaces: 1 global stat, not 3.
      statSpy.mockClear();
      const res1 = await request(app).get('/capabilities');
      expect(res1.status).toBe(200);
      expect(
        res1.body.workspaces.map(
          (w: { agentCollaborationEnabled?: boolean }) =>
            w.agentCollaborationEnabled,
        ),
      ).toEqual([false, false, false]);
      expect(countUserStats()).toBe(1);

      // Warm cache-hit request across 3 trusted workspaces: still 1 global stat.
      statSpy.mockClear();
      const res2 = await request(app).get('/capabilities');
      expect(res2.status).toBe(200);
      expect(res2.headers['etag']).toBe(res1.headers['etag']);
      expect(countUserStats()).toBe(1);

      // Global on-disk edit invalidates on the immediately following request.
      writeUser(true);
      statSpy.mockClear();
      const res3 = await request(app).get('/capabilities');
      expect(res3.status).toBe(200);
      expect(res3.headers['etag']).not.toBe(res1.headers['etag']);
      expect(
        res3.body.workspaces.map(
          (w: { agentCollaborationEnabled?: boolean }) =>
            w.agentCollaborationEnabled,
        ),
      ).toEqual([true, true, true]);
      expect(countUserStats()).toBe(1);
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      resetHomeEnvBootstrapForTesting();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps shared global layers when workspace-local parses fail within one pass', () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qws-collab-local-error-'),
    );
    const home = path.join(tmp, 'home');
    const goodA = path.join(tmp, 'good-a');
    const goodB = path.join(tmp, 'good-b');
    const badA = path.join(tmp, 'bad-a');
    const badB = path.join(tmp, 'bad-b');
    const goodSettings = path.join(goodB, '.qwen', 'settings.json');
    const badSettings = path.join(badA, '.qwen', 'settings.json');
    fs.mkdirSync(home, { recursive: true });
    const trusted: Record<string, string> = {};
    for (const dir of [goodA, goodB, badA, badB]) trusted[dir] = 'TRUST_FOLDER';
    fs.writeFileSync(
      path.join(home, 'trustedFolders.json'),
      JSON.stringify(trusted),
    );
    for (const dir of [goodA, goodB]) {
      const file = path.join(dir, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          $version: SETTINGS_VERSION,
          experimental: { agentCollaboration: true },
        }),
      );
    }
    for (const dir of [badA, badB]) {
      const file = path.join(dir, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{');
    }

    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();
    try {
      const readCollab = createAgentCollaborationSettingsReader();
      // The reader is cold; reset only the instrumentation baseline.
      globalLayersCapture.calls = 0;
      const mixedPass = readCollab.forPass();
      expect(mixedPass(badA)).toBe(false);
      expect(mixedPass(goodB)).toBe(true);
      expect(globalLayersCapture.calls).toBe(1);

      globalLayersCapture.calls = 0;
      const consecutiveFailures = readCollab.forPass();
      expect(consecutiveFailures(badA)).toBe(false);
      expect(consecutiveFailures(badB)).toBe(false);
      expect(consecutiveFailures(goodA)).toBe(true);
      expect(globalLayersCapture.calls).toBe(0);

      fs.writeFileSync(badSettings, fs.readFileSync(goodSettings, 'utf8'));
      globalLayersCapture.calls = 0;
      const repairedPass = readCollab.forPass();
      expect(repairedPass(badA)).toBe(true);
      expect(globalLayersCapture.calls).toBe(0);
    } finally {
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      resetHomeEnvBootstrapForTesting();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stats the workspace-invariant trust store once per evaluation pass', () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qws-collab-trust-stat-'),
    );
    const home = path.join(tmp, 'home');
    const workspaces = ['a', 'b', 'c'].map((id) => path.join(tmp, id));
    const trusted: Record<string, string> = {};
    fs.mkdirSync(home, { recursive: true });
    for (const workspace of workspaces) {
      const file = path.join(workspace, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          $version: SETTINGS_VERSION,
          experimental: { agentCollaboration: true },
        }),
      );
      trusted[workspace] = 'TRUST_FOLDER';
    }
    const trustedFile = path.join(home, 'trustedFolders.json');
    fs.writeFileSync(trustedFile, JSON.stringify(trusted));

    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();
    const statSpy = vi.spyOn(fs, 'statSync');
    const statCount = () =>
      statSpy.mock.calls.filter(([target]) => target === trustedFile).length;
    try {
      const readCollab = createAgentCollaborationSettingsReader();
      for (let passNumber = 0; passNumber < 2; passNumber++) {
        statSpy.mockClear();
        const pass = readCollab.forPass();
        for (const workspace of workspaces) expect(pass(workspace)).toBe(true);
        expect(statCount()).toBe(1);
      }
    } finally {
      statSpy.mockRestore();
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      resetHomeEnvBootstrapForTesting();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retries global captures after a global read failure instead of caching the fallback', () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qws-collab-global-error-'),
    );
    const home = path.join(tmp, 'home');
    const workspace = path.join(tmp, 'workspace');
    const otherWorkspace = path.join(tmp, 'other-workspace');
    const trusted: Record<string, string> = {};
    fs.mkdirSync(home, { recursive: true });
    for (const dir of [workspace, otherWorkspace]) {
      const file = path.join(dir, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          $version: SETTINGS_VERSION,
          experimental: { agentCollaboration: true },
        }),
      );
      trusted[dir] = 'TRUST_FOLDER';
    }
    fs.writeFileSync(
      path.join(home, 'trustedFolders.json'),
      JSON.stringify(trusted),
    );

    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();
    try {
      const readCollab = createAgentCollaborationSettingsReader();
      globalLayersCapture.calls = 0;
      globalLayersCapture.failures = 2;
      const pass = readCollab.forPass();
      expect(pass(workspace)).toBe(false);
      expect(pass(otherWorkspace)).toBe(false);
      expect(globalLayersCapture.calls).toBe(2);

      expect(pass(workspace)).toBe(true);
      expect(globalLayersCapture.calls).toBe(3);
    } finally {
      globalLayersCapture.failures = 0;
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      resetHomeEnvBootstrapForTesting();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retries capture-returned global errors instead of caching that snapshot', () => {
    const tmp = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qws-collab-capture-errors-'),
    );
    const home = path.join(tmp, 'home');
    const workspace = path.join(tmp, 'workspace');
    const userSettingsFile = path.join(home, 'settings.json');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      userSettingsFile,
      JSON.stringify({
        $version: SETTINGS_VERSION,
        experimental: { agentCollaboration: true },
      }),
    );
    fs.writeFileSync(
      path.join(home, 'trustedFolders.json'),
      JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
    );

    const prevQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = home;
    resetHomeEnvBootstrapForTesting();
    let injectedReadFailure = false;
    const operatorSpy = vi
      .spyOn(operatorSettings, 'readOperatorSandboxSettings')
      .mockReturnValue({});
    const actualReadFileSync = fs.readFileSync;
    const readFileSpy = vi
      .spyOn(fs, 'readFileSync')
      .mockImplementation((target, options) => {
        if (
          String(target) === userSettingsFile &&
          globalLayersCapture.inCapture > 0 &&
          !injectedReadFailure
        ) {
          injectedReadFailure = true;
          throw Object.assign(
            new Error('transient capture-time global read failure'),
            { code: 'EIO' },
          );
        }
        return actualReadFileSync(target, options);
      });
    // Named builtin-FS imports observe the module-object change after sync.
    syncBuiltinESMExports();
    try {
      const readCollab = createAgentCollaborationSettingsReader();
      globalLayersCapture.calls = 0;
      globalLayersCapture.snapshots.length = 0;
      const first = readCollab(workspace);
      expect(injectedReadFailure).toBe(true);
      expect(globalLayersCapture.snapshots.at(-1)).toMatchObject({
        errors: [{ message: 'transient capture-time global read failure' }],
      });
      expect(first).toBe(false);
      expect(globalLayersCapture.calls).toBe(1);

      expect(readCollab(workspace)).toBe(true);
      expect(globalLayersCapture.calls).toBe(2);
      expect(readCollab(workspace)).toBe(true);
      expect(globalLayersCapture.calls).toBe(2);
    } finally {
      operatorSpy.mockRestore();
      readFileSpy.mockRestore();
      syncBuiltinESMExports();
      if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prevQwenHome;
      resetHomeEnvBootstrapForTesting();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('advertises startup: true only for workspaces flagged as startup', async () => {
    const runtimes = [
      makeRuntime('ws-primary', '/tmp/cap-primary', true, {
        removable: false,
        startup: true,
      }),
      makeRuntime('ws-startup', '/tmp/cap-startup', false, {
        removable: true,
        startup: true,
      }),
      makeRuntime('ws-dynamic', '/tmp/cap-dynamic', false, {
        removable: true,
      }),
    ];
    const app = express();
    registerCapabilitiesRoutes(app, {
      mode: 'http-bridge',
      currentServeFeatures: () => ['workspace_runtime_removal'],
      boundWorkspace: '/tmp/cap-primary',
      workspaceRegistry: createWorkspaceRegistry(runtimes),
      permissionPolicy: 'first-responder',
      maxSessionsPerWorkspace: 4,
      maxRegisteredWorkspaces: 24,
      maxTotalSessions: 32,
      maxPendingPromptsPerSession: 4,
      sessionRestoreTimeoutMs: 60_000,
      languageCodes: ['en'],
      daemonEnv: {},
    });

    const res = await request(await listenForRouteTest(app)).get(
      '/capabilities',
    );
    expect(res.status).toBe(200);
    expect(res.body.workspaces).toEqual([
      expect.objectContaining({
        id: 'ws-primary',
        primary: true,
        removable: false,
        startup: true,
      }),
      expect.objectContaining({
        id: 'ws-startup',
        primary: false,
        removable: true,
        startup: true,
      }),
      expect.objectContaining({
        id: 'ws-dynamic',
        primary: false,
        removable: true,
      }),
    ]);
    expect(res.body.workspaces[2]).not.toHaveProperty('startup');
  });

  it('advertises limits.maxSessionLiveStateBatchWorkspaces only when workspace_session_live_state_batch is enabled', async () => {
    const withBatch = await createCapabilitiesApp({
      features: () => [
        'workspace_session_live_state',
        'workspace_session_live_state_batch',
      ],
    });
    const resWith = await request(withBatch.app).get('/capabilities');
    expect(resWith.status).toBe(200);
    expect(resWith.body.limits?.maxSessionLiveStateBatchWorkspaces).toBe(
      MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES,
    );

    const withoutBatch = await createCapabilitiesApp({
      features: () => ['workspace_session_live_state'],
    });
    const resWithout = await request(withoutBatch.app).get('/capabilities');
    expect(resWithout.status).toBe(200);
    expect(
      resWithout.body.limits?.maxSessionLiveStateBatchWorkspaces,
    ).toBeUndefined();
  });

  it('advertises the configured host shell instead of a hardcoded default', async () => {
    mockShellConfiguration.value = {
      shell: 'cmd',
      executable: 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c'],
    };
    try {
      const { app } = await createCapabilitiesApp();
      const res = await request(app).get('/capabilities');
      expect(res.status).toBe(200);
      expect(res.body.shell).toBe('cmd');
    } finally {
      mockShellConfiguration.value = undefined;
    }
  });

  it('suppresses workspace scopedFiles when executionSandboxEnabled is true', async () => {
    const runtime = makeRuntime('ws-01', '/tmp/qwen-cap-sandbox', true, {
      generationGuard: { id: 'gen-1', assertOpen: () => {} } as never,
      routeFileSystemFactory: {
        sshWorkspace: undefined,
        forFileScope: () => ({}),
      } as never,
    });
    const makeApp = (executionSandboxEnabled: boolean) => {
      const app = express();
      registerCapabilitiesRoutes(app, {
        qwenCodeVersion: '0.31.0',
        mode: 'http-bridge',
        currentServeFeatures: (() => ['workspace_file_write']) as never,
        boundWorkspace: runtime.workspaceCwd,
        workspaceRegistry: createWorkspaceRegistry([runtime]),
        permissionPolicy: 'first-responder',
        maxSessionsPerWorkspace: 32,
        maxRegisteredWorkspaces: 20,
        maxTotalSessions: undefined,
        maxPendingPromptsPerSession: 5,
        sessionRestoreTimeoutMs: 60_000,
        languageCodes: ['en'],
        daemonEnv: {},
        executionSandboxEnabled,
      });
      return listenForRouteTest(app);
    };
    const open = await request(await makeApp(false)).get('/capabilities');
    expect(open.body.workspaces[0].scopedFiles).toBe(true);
    const sandboxed = await request(await makeApp(true)).get('/capabilities');
    expect(sandboxed.body.workspaces[0].scopedFiles).toBeUndefined();
  });
});
