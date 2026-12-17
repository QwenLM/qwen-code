/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { gzipJsonResponses } from '../gzip-response.js';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/environment.js';
import {
  loadSettings,
  SETTINGS_VERSION,
} from '@qwen-code/settings/config/settings.js';
import { createAgentCollaborationSettingsReader } from '../server/agent-collaboration-settings.js';
import {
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

function createCapabilitiesApp(options?: {
  workspaceCount?: number;
  features?: () => string[];
  agentCollaborationEnabledFor?: (cwd: string) => boolean;
}) {
  const count = options?.workspaceCount ?? 17;
  const runtimes = Array.from({ length: count }, (_, i) =>
    makeRuntime(
      `ws-${String(i + 1).padStart(2, '0')}`,
      `/tmp/qwen-cap-ws-${String(i + 1).padStart(2, '0')}`,
      i === 0,
    ),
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
    agentCollaborationEnabledFor: options?.agentCollaborationEnabledFor,
  });
  return { app, workspaceRegistry, runtimes, currentServeFeatures };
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
    const { app, runtimes } = createCapabilitiesApp({ workspaceCount: 1 });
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
    const { app, runtimes } = createCapabilitiesApp({ workspaceCount: 2 });
    Object.assign(runtimes[0]!, { sessionRuntimeBaseDir: home });
    const res = await request(app).get('/capabilities').expect(200);
    expect(res.body.firstTaskAvailable).toBeUndefined();
  });

  it('keeps first tasks while the only other workspace is a live conversation', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'first-task-'));
    tmpDirs.push(home);
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(home);
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(home);
    const { app, runtimes } = createCapabilitiesApp({ workspaceCount: 2 });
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

  it('preserves weak ETag and serves 304 Not Modified on both gzip and identity paths', async () => {
    const { app } = createCapabilitiesApp({ workspaceCount: 17 });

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

    const res = await request(app).get('/capabilities');
    expect(res.status).toBe(200);
    expect(res.headers['vary']).toContain('Origin');
    expect(res.headers['vary']).toContain('Accept-Encoding');
  });

  it('supports HEAD /capabilities without a response body on both identity and gzip paths', async () => {
    const { app } = createCapabilitiesApp({ workspaceCount: 17 });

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
    const { app, workspaceRegistry, runtimes } = createCapabilitiesApp({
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
    const { app } = createCapabilitiesApp({ workspaceCount: 17 });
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

    const res = await request(app).get('/capabilities');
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
    const withBatch = createCapabilitiesApp({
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

    const withoutBatch = createCapabilitiesApp({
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
      const { app } = createCapabilitiesApp();
      const res = await request(app).get('/capabilities');
      expect(res.status).toBe(200);
      expect(res.body.shell).toBe('cmd');
    } finally {
      mockShellConfiguration.value = undefined;
    }
  });
});
