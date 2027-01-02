/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  restoreEnv,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  mockWt,
  exportSessionTranscriptSpy,
  baseOpts,
  WS_BOUND,
  type FakeBridgeOpts,
} from './__tests__/server-test-fixture.js';
import { realpathSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import supertest from 'supertest';
import type { WebSocket } from 'ws';
import {
  SessionIdCaseConflictError,
  SessionService,
} from '@qwen-code/qwen-code-core';
import * as qwenCore from '@qwen-code/qwen-code-core';
import {
  InvalidClientIdError,
  SessionNotFoundError,
  type BridgeRestoreSessionRequest,
  type BridgeSessionSummary,
} from './acp-session-bridge.js';
import { type ServeOptions } from './types.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import { createVirtualSubagentSessionId } from './virtual-subagent-sessions.js';
import type { ConversationWorkspace } from './conversations/conversation-workspace.js';
import { LiveHostCoordinator } from './live/live-host-coordinator.js';
import type { LiveSessionCoordinator } from './live/live-session-coordinator.js';
import { WorkspaceVoiceCoordinator } from './voice/workspace-voice-coordinator.js';
import { FakeLiveHostSocket } from './__tests__/fake-live-host-socket.js';

describe('Live conversation runtime lifecycle', () => {
  async function enableLiveVoiceAtBoot() {
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-runtime-boot-'),
    );
    const qwenHome = path.join(tmp, 'qwen-home');
    await fsp.mkdir(qwenHome, { recursive: true });
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: { enabled: true, apiKey: 'test-realtime-key' },
        },
      }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    return async () => {
      restoreEnv('QWEN_HOME', previousQwenHome);
      resetHomeEnvBootstrapForTesting();
      await fsp.rm(tmp, { recursive: true, force: true });
    };
  }

  async function disableLiveVoiceAtBoot() {
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-runtime-disabled-'),
    );
    const qwenHome = path.join(tmp, 'qwen-home');
    await fsp.mkdir(qwenHome, { recursive: true });
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ experimental: { liveVoice: { enabled: false } } }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    return async () => {
      restoreEnv('QWEN_HOME', previousQwenHome);
      resetHomeEnvBootstrapForTesting();
      await fsp.rm(tmp, { recursive: true, force: true });
    };
  }

  function setupLiveRuntime(
    liveBridgeOptions: FakeBridgeOpts = {},
    rootOverrides: Partial<{
      configuredRoot: string;
      canonicalRoot: string;
      device: number;
      inode: number;
      inodeVerifiable: boolean;
    }> = {},
    serveOverrides: Partial<ServeOptions> = {},
    daemonEnvOverrides: NodeJS.ProcessEnv = {},
  ) {
    const primaryBridge = fakeBridge();
    const registry = createWorkspaceRegistry([
      makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-live-test',
        workspaceCwd: '/work/live-primary',
        primary: true,
        bridge: primaryBridge,
      }),
    ]);
    // The Live catalog routes prove an exact root with
    // `path.resolve(selector) === selector`, which only holds in the host's
    // native path shape — build it the way the WS_BOUND fixtures above do,
    // so it round-trips through `path.resolve` on every platform.
    const liveConversationsRoot = path.resolve(
      path.sep,
      'work',
      'live-conversations',
    );
    const root = {
      configuredRoot: liveConversationsRoot,
      canonicalRoot: liveConversationsRoot,
      device: 1,
      inode: 2,
      inodeVerifiable: true,
      ...rootOverrides,
    };
    const conversationWorkspace = {
      rootPath: root.configuredRoot,
      revalidate: vi.fn(async () => root),
      assertExactRoot: vi.fn(async () => root),
      materializeConversationDirectory: vi.fn(
        async (sessionId: string) =>
          `${root.canonicalRoot}/conversation-${sessionId}`,
      ),
      prepareStandaloneDirectory: vi.fn(async (sessionId: string) => ({
        created: true,
        identity: {
          root,
          storageSessionId: sessionId,
          name: `conversation-${sessionId}`,
          canonicalPath: `${root.canonicalRoot}/conversation-${sessionId}`,
          device: 1,
          inode: 3,
        },
      })),
      inspectStandaloneDirectory: vi.fn(async (sessionId: string) => ({
        status: 'ready' as const,
        identity: {
          root,
          storageSessionId: sessionId,
          name: `conversation-${sessionId}`,
          canonicalPath: `${root.canonicalRoot}/conversation-${sessionId}`,
          device: 1,
          inode: 3,
        },
      })),
      ensureStandaloneDirectory: vi.fn(async (sessionId: string) => ({
        status: 'recreated' as const,
        identity: {
          root,
          storageSessionId: sessionId,
          name: `conversation-${sessionId}`,
          canonicalPath: `${root.canonicalRoot}/conversation-${sessionId}`,
          device: 1,
          inode: 3,
        },
      })),
    } as unknown as ConversationWorkspace;
    const liveBridge = fakeBridge(liveBridgeOptions);
    const liveRuntime: WorkspaceRuntime = {
      ...makeWorkspaceRuntimeForTest({
        workspaceId: 'live-conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        bridge: liveBridge,
      }),
      displayName: 'Conversations',
      provenance: 'live-conversation',
      removable: false,
    };
    let resolveCreation: ((runtime: WorkspaceRuntime) => void) | undefined;
    let rejectCreation: ((error: Error) => void) | undefined;
    const createWorkspaceRuntime = vi.fn(
      () =>
        new Promise<WorkspaceRuntime>((resolve, reject) => {
          resolveCreation = resolve;
          rejectCreation = reject;
        }),
    );
    const workspaceRuntimeRemoval = {
      beginDrain: vi.fn(),
      cancelDrain: vi.fn(),
      completeDrain: vi.fn(),
      getActivity: vi.fn(() => ({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })),
      disposeRuntime: vi.fn(async () => undefined),
    };
    const app = createServeApp({ ...baseOpts, ...serveOverrides }, undefined, {
      bridge: primaryBridge,
      workspaceRegistry: registry,
      createWorkspaceRuntime,
      liveConversationWorkspace: conversationWorkspace,
      workspaceRuntimeRemoval,
      voiceCoordinator: new WorkspaceVoiceCoordinator(),
      getSessionBridges: () =>
        registry.listManaged().map((runtime) => runtime.bridge),
      daemonEnv: { QWEN_SERVE_ACP_HTTP: '1', ...daemonEnvOverrides },
      runtimePlatform: 'darwin',
      webShellDir: path.join(os.tmpdir(), 'qwen-live-web-shell'),
    } as Parameters<typeof createServeApp>[2]);
    const coordinator = app.locals['liveSessionCoordinator'] as {
      start(call: {
        epoch: number;
        callId: string;
        mode: 'resume' | 'new';
      }): Promise<void>;
      stop(call: { epoch: number; callId: string }): void;
    };
    return {
      app,
      coordinator,
      registry,
      root,
      primaryBridge,
      liveRuntime,
      liveBridge,
      conversationWorkspace,
      createWorkspaceRuntime,
      workspaceRuntimeRemoval,
      resolveCreation: () => {
        if (!resolveCreation) throw new Error('Runtime creation did not start');
        resolveCreation(liveRuntime);
      },
      rejectCreation: (error: Error) => {
        if (!rejectCreation) throw new Error('Runtime creation did not start');
        rejectCreation(error);
      },
    };
  }

  it.each([
    ['desktop', { QWEN_CODE_DESKTOP: '1' }],
    ['daemon', {}],
  ] as const)(
    'passes the boot-resolved export channel (%s) into the standalone service',
    async (expectedChannel, daemonEnvOverrides) => {
      // Pins the createServeApp -> StandaloneSessionService wiring: dropping
      // exportChannel from that construction, or hardcoding it to 'daemon',
      // must red this case, not just the service-level one (which builds its
      // own harness).
      const setup = setupLiveRuntime({}, {}, {}, daemonEnvOverrides);
      const sid = '22222222-2222-4222-8222-222222222222';
      vi.spyOn(
        SessionService.prototype,
        'findSessionIdIgnoringCase',
      ).mockResolvedValue(sid);
      vi.spyOn(
        SessionService.prototype,
        'getSessionLocation',
      ).mockResolvedValue('active');
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockResolvedValue({ sourceType: 'standalone' });
      exportSessionTranscriptSpy.mockResolvedValueOnce({
        format: 'json',
        mimeType: 'application/json',
        filename: 'session.json',
        content: '{}',
        metadata: {},
      });
      const pending = request(setup.app)
        .get(`/standalone/sessions/${sid}/export?format=json`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      setup.resolveCreation();
      const res = await pending;
      expect(res.status).toBe(200);
      const call = exportSessionTranscriptSpy.mock.calls.at(-1)?.[0] as {
        config?: { getChannel?: () => string | undefined };
      };
      expect(call?.config?.getChannel?.()).toBe(expectedChannel);
    },
  );

  it.each([
    ['qwen3.8-max(qwen-subscription)', 'standalone-client', 200],
    ['qwen3.8-max(qwen-subscription)', 'unregistered-client', 400],
    ['existing(openai)', 'standalone-client', 200],
  ] as const)(
    'switches standalone model %s through its owner for %s',
    async (modelId, clientId, expectedStatus) => {
      const sessionId = 'standalone-subscription';
      const reloadModelProviders = vi.fn(async () => ({ status: 'failed' }));
      const setup = setupLiveRuntime({
        summaryImpl: (id) => ({
          sessionId: id,
          workspaceCwd: setup.root.canonicalRoot,
          createdAt: '2026-11-06T00:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        }),
        setModelImpl: async (id, _params, context) => {
          expect(id).toBe(sessionId);
          expect(context?.clientId).toBe(clientId);
          if (context?.clientId !== 'standalone-client') {
            throw new InvalidClientIdError(id, clientId);
          }
          return {};
        },
      });
      Object.assign(setup.liveRuntime.workspaceService, {
        reloadModelProviders,
      });
      setup.registry.add(setup.liveRuntime);

      const response = await request(setup.app)
        .post(`/session/${sessionId}/model`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', clientId)
        .send({ modelId });

      expect(response.status).toBe(expectedStatus);
      if (expectedStatus === 400)
        expect(response.body.code).toBe('invalid_client_id');
      expect(reloadModelProviders).not.toHaveBeenCalled();
      expect(setup.liveBridge.setModelCalls).toHaveLength(1);
      expect(setup.primaryBridge.setModelCalls).toHaveLength(0);
    },
  );

  it('mounts and advertises standalone sessions only with complete runtime dependencies', async () => {
    const partial = createServeApp(baseOpts, undefined, {
      bridge: fakeBridge(),
    });
    const partialRoute = await request(partial)
      .get('/standalone/sessions?cwd=/tmp')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    const partialCapabilities = await request(partial)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);

    expect(partialRoute.status).toBe(404);
    expect(partialCapabilities.body.features).not.toContain(
      'standalone_sessions_v1',
    );
    expect(partialCapabilities.body.features).not.toContain(
      'standalone_session_options_v1',
    );

    const complete = setupLiveRuntime();
    const completeRoute = await supertest(complete.app)
      .get('/standalone/sessions?cwd=/tmp')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    const completeCapabilities = await supertest(complete.app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);

    expect(completeRoute.status).toBe(400);
    expect(completeCapabilities.body.features).toContain(
      'standalone_sessions_v1',
    );
    expect(completeCapabilities.body.features).toContain(
      'standalone_session_options_v1',
    );
  });

  it.each([
    { clientCount: 1, hasActivePrompt: false },
    { clientCount: 0, hasActivePrompt: true },
  ])(
    'does not grant Live call protection to client-declared source metadata %j',
    async (activity) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440211';
      const summary: BridgeSessionSummary = {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        sourceType: 'qwen-live',
        ...activity,
      };
      const bridge = fakeBridge({
        listImpl: () => [summary],
        summaryImpl: (id) => {
          if (id !== sessionId) throw new SessionNotFoundError(id);
          return summary;
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        {
          bridge,
          boundWorkspace: WS_BOUND,
          workspaceRegistry: createWorkspaceRegistry([
            makeWorkspaceRuntimeForTest({
              workspaceId: 'live-source-test',
              workspaceCwd: WS_BOUND,
              primary: true,
              bridge,
            }),
          ]),
        },
      );
      const workspaceId = encodeURIComponent(WS_BOUND);
      const responses = [
        await request(app)
          .delete('/session/' + sessionId)
          .set('Host', '127.0.0.1:' + baseOpts.port),
      ];
      for (const prefix of ['', '/workspaces/' + workspaceId]) {
        for (const action of ['delete', 'archive']) {
          responses.push(
            await request(app)
              .post(prefix + '/sessions/' + action)
              .set('Host', '127.0.0.1:' + baseOpts.port)
              .send({ sessionIds: [sessionId] }),
          );
        }
      }
      expect(responses.map((response) => response.status)).toEqual([
        204, 200, 200, 200, 200,
      ]);
      expect(bridge.closeCalls.length).toBeGreaterThan(0);
    },
  );

  it('blocks REST close and archive for active Live sessions until the call stops', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const bridge = fakeBridge();
    const liveCoordinator = new LiveHostCoordinator({
      daemonInstanceNonce: 'daemon_live_mutation_guard_nonce',
      getProviderReadiness: () => ({ state: 'ready' }),
    });
    const liveSessionCoordinator = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      pushAudio: vi.fn(() => true),
      probeProvider: vi.fn(async () => undefined),
      dispose: vi.fn(),
    } as unknown as LiveSessionCoordinator;
    try {
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        liveCoordinator,
        liveSessionCoordinator,
      });
      liveCoordinator.setAppshotReadiness({ state: 'ready' });
      const socket = new FakeLiveHostSocket();
      liveCoordinator.attachHost(
        socket as unknown as WebSocket,
        liveCoordinator.daemonInstanceNonce,
      );
      socket.hello('host_live_mutation_guard_nonce');
      const call = liveCoordinator.start('new');
      expect(
        liveCoordinator.setCoordinator(call.epoch, {
          workspaceCwd: '/work/live-conversations',
          sessionId: 'active-live-coordinator',
        }),
      ).toBe(true);
      expect(
        liveCoordinator.setWorkers(call.epoch, [
          {
            workspaceCwd: '/work/live-conversations',
            sessionId: 'active-live-worker',
          },
        ]),
      ).toBe(true);
      expect(liveCoordinator.isActiveSession('active-live-coordinator')).toBe(
        true,
      );

      const closeCoordinator = await request(app)
        .delete('/session/active-live-coordinator')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(closeCoordinator.status).toBe(409);
      expect(closeCoordinator.body).toMatchObject({
        code: 'live_session_active',
        sessionId: 'active-live-coordinator',
      });

      const archiveWorker = await request(app)
        .post('/sessions/archive')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: ['active-live-worker'] });
      expect(archiveWorker.status).toBe(409);
      expect(archiveWorker.body).toMatchObject({
        code: 'live_session_active',
        sessionId: 'active-live-worker',
      });
      expect(bridge.closeCalls).toHaveLength(0);

      liveCoordinator.stop();
      await vi.waitFor(() =>
        expect(liveCoordinator.getStatus()).toMatchObject({ state: 'idle' }),
      );
      const closeAfterStop = await request(app)
        .delete('/session/active-live-coordinator')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(closeAfterStop.status).toBe(204);
      expect(bridge.closeCalls).toHaveLength(1);
    } finally {
      liveCoordinator.dispose();
      await restoreLiveSettings();
    }
  });

  it('publishes Conversations at boot without preheating Host dependencies', async () => {
    const restoreLiveSettings = await enableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    const preheat = vi.spyOn(setup.liveBridge, 'preheat');
    try {
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      expect(setup.app.locals['liveVoiceEnabled']).toBe(true);
      expect(
        (setup.app.locals['liveCoordinator'] as LiveHostCoordinator).getStatus()
          .host,
      ).toBeUndefined();
      expect(preheat).not.toHaveBeenCalled();
      expect(setup.liveBridge.workspaceToolsCalls).toBe(0);

      const capabilitiesRequest = request(setup.app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      let capabilitiesSettled = false;
      const capabilitiesPromise = capabilitiesRequest.then((response) => {
        capabilitiesSettled = true;
        return response;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(capabilitiesSettled).toBe(false);

      setup.resolveCreation();
      const capabilities = await capabilitiesPromise;
      expect(
        setup.registry.getManagedByWorkspaceCwd(setup.root.canonicalRoot),
      ).toBe(setup.liveRuntime);
      expect(capabilities.body.features).toContain('realtime_voice_web');
      expect(capabilities.body.workspaces).toContainEqual(
        expect.objectContaining({
          id: 'live-conversations',
          cwd: setup.root.canonicalRoot,
          displayName: 'Conversations',
          primary: false,
          trusted: true,
        }),
      );
      expect(preheat).not.toHaveBeenCalled();
      expect(setup.liveBridge.workspaceToolsCalls).toBe(0);
    } finally {
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
      await restoreLiveSettings();
    }
  });

  it('boots only an exact default-source Conversations catalog request', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    const rootSelector = encodeURIComponent(setup.root.configuredRoot);
    try {
      const arbitrary = await request(setup.app)
        .get('/workspaces/not-conversations/sessions?sourceType=default')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(arbitrary.status).toBe(400);

      const unfiltered = await request(setup.app)
        .get(`/workspaces/${rootSelector}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(unfiltered.status).toBe(400);

      const sourceId = await request(setup.app)
        .get(
          `/workspaces/${rootSelector}/sessions?sourceType=default&sourceId=unexpected`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(sourceId.status).toBe(400);
      expect(setup.createWorkspaceRuntime).not.toHaveBeenCalled();

      const catalogPromise = request(setup.app)
        .get(`/workspaces/${rootSelector}/sessions?sourceType=default`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      setup.resolveCreation();

      const catalog = await catalogPromise;
      expect(catalog.status).toBe(200);
      expect(catalog.body.sessions).toEqual([]);
      expect(setup.registry.getByWorkspaceCwd(setup.root.canonicalRoot)).toBe(
        undefined,
      );
      expect(
        setup.registry.getManagedByWorkspaceCwd(setup.root.canonicalRoot),
      ).toBe(setup.liveRuntime);
    } finally {
      await restoreLiveSettings();
    }
  });

  it('boots the singular Conversations catalog under exact default-source proof', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    const rootSelector = encodeURIComponent(setup.root.configuredRoot);
    try {
      const unfiltered = await request(setup.app)
        .get(`/workspace/${rootSelector}/sessions`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(unfiltered.status).toBe(400);
      const sourceId = await request(setup.app)
        .get(
          `/workspace/${rootSelector}/sessions?sourceType=default&sourceId=unexpected`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(sourceId.status).toBe(400);
      expect(setup.createWorkspaceRuntime).not.toHaveBeenCalled();

      const catalogPromise = request(setup.app)
        .get(`/workspace/${rootSelector}/sessions?sourceType=default`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      setup.resolveCreation();

      const catalog = await catalogPromise;
      expect(catalog.status).toBe(200);
      expect(catalog.body.sessions).toEqual([]);
      expect(
        setup.registry.getManagedByWorkspaceCwd(setup.root.canonicalRoot),
      ).toBe(setup.liveRuntime);
    } finally {
      await restoreLiveSettings();
    }
  });

  it('classifies post-publication root revalidation failure as terminal', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    vi.mocked(setup.conversationWorkspace.revalidate)
      .mockResolvedValueOnce(setup.root)
      .mockRejectedValueOnce(new Error('/private/root changed'));
    const rootSelector = encodeURIComponent(setup.root.configuredRoot);
    try {
      const catalogPromise = request(setup.app)
        .get(`/workspaces/${rootSelector}/sessions?sourceType=default`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      setup.resolveCreation();

      const catalog = await catalogPromise;
      expect(catalog.status).toBe(503);
      expect(catalog.body).toEqual({
        error: 'The Conversations root could not be verified.',
        code: 'conversation_root_compromised',
        retryable: false,
      });
      expect(JSON.stringify(catalog.body)).not.toContain('/private/root');
      expect(
        setup.registry.getManagedByWorkspaceCwd(setup.root.canonicalRoot),
      ).toBeUndefined();
    } finally {
      await restoreLiveSettings();
    }
  });

  it('serializes catalog boot failure and allows an explicit retry', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    const onConversationRuntimeReady = vi.fn();
    setup.app.locals['onConversationRuntimeReady'] = onConversationRuntimeReady;
    const route = `/workspaces/${encodeURIComponent(
      setup.root.configuredRoot,
    )}/sessions?sourceType=default`;
    try {
      const failedPromise = request(setup.app)
        .get(route)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      setup.rejectCreation(new Error('/private/runtime publication failed'));

      const failed = await failedPromise;
      expect(failed.status).toBe(503);
      expect(failed.body).toEqual({
        error: 'The Conversations runtime is temporarily unavailable.',
        code: 'conversation_runtime_unavailable',
        retryable: true,
      });
      expect(JSON.stringify(failed.body)).not.toContain('/private/runtime');
      expect(onConversationRuntimeReady).not.toHaveBeenCalled();

      const retryPromise = request(setup.app)
        .get(route)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledTimes(2);
      });
      setup.resolveCreation();
      await expect(retryPromise).resolves.toMatchObject({ status: 200 });
      expect(onConversationRuntimeReady).toHaveBeenCalledOnce();
    } finally {
      await restoreLiveSettings();
    }
  });

  it('logs a boot failure once per episode with the full cause chain', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    let captured = '';
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: unknown,
    ) => {
      captured += String(chunk);
      return true;
    }) as unknown as typeof process.stderr.write);
    const route = `/workspaces/${encodeURIComponent(
      setup.root.configuredRoot,
    )}/sessions?sourceType=default`;
    const driveBoot = async (settle: () => void) => {
      const before = setup.createWorkspaceRuntime.mock.calls.length;
      const promise = request(setup.app)
        .get(route)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime.mock.calls.length).toBeGreaterThan(
          before,
        );
      });
      settle();
      return promise;
    };
    try {
      const first = await driveBoot(() =>
        setup.rejectCreation(
          new Error('WRAPPED-BOOT-FAILURE-ONE', {
            cause: new Error('ROOT-CAUSE-ONE EACCES'),
          }),
        ),
      );
      expect(first.status).toBe(503);

      const second = await driveBoot(() =>
        setup.rejectCreation(
          new Error('WRAPPED-BOOT-FAILURE-TWO', {
            cause: new Error('ROOT-CAUSE-TWO'),
          }),
        ),
      );
      expect(second.status).toBe(503);
      const firstEpisode = captured;
      expect(firstEpisode).toContain(
        'qwen serve: Conversations runtime boot failed:',
      );
      expect(firstEpisode).toContain('WRAPPED-BOOT-FAILURE-ONE');
      expect(firstEpisode).toContain('ROOT-CAUSE-ONE');
      expect(firstEpisode).not.toContain('WRAPPED-BOOT-FAILURE-TWO');
      expect(firstEpisode).not.toContain('ROOT-CAUSE-TWO');

      const recovered = await driveBoot(() => setup.resolveCreation());
      expect(recovered.status).toBe(200);

      vi.mocked(setup.conversationWorkspace.revalidate).mockRejectedValueOnce(
        new Error('ROOT-CAUSE-THREE ENOENT'),
      );
      const third = await request(setup.app)
        .get(route)
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(third.status).toBe(503);
      expect(captured).toContain('ROOT-CAUSE-THREE');
      const episodeLines = captured
        .split('\n')
        .filter((line) =>
          line.includes('qwen serve: Conversations runtime boot failed:'),
        );
      expect(episodeLines).toHaveLength(2);
    } finally {
      stderrSpy.mockRestore();
      await restoreLiveSettings();
    }
  });

  it('keeps the classified boot rejection when the stderr write itself fails', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    let writeAttempts = 0;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: unknown,
    ) => {
      if (String(chunk).includes('qwen serve: Conversations runtime boot')) {
        writeAttempts += 1;
        throw new Error('EPIPE dead stderr');
      }
      return true;
    }) as unknown as typeof process.stderr.write);
    const route = `/workspaces/${encodeURIComponent(
      setup.root.configuredRoot,
    )}/sessions?sourceType=default`;
    const failBootOnce = async (message: string) => {
      const before = setup.createWorkspaceRuntime.mock.calls.length;
      const promise = request(setup.app)
        .get(route)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime.mock.calls.length).toBeGreaterThan(
          before,
        );
      });
      setup.rejectCreation(new Error(message));
      return promise;
    };
    try {
      const first = await failBootOnce('SENTINEL-BOOT-FAILURE-ONE');
      expect(first.status).toBe(503);
      expect(first.body.code).toBe('conversation_runtime_unavailable');

      const second = await failBootOnce('SENTINEL-BOOT-FAILURE-TWO');
      expect(second.status).toBe(503);
      expect(second.body.code).toBe('conversation_runtime_unavailable');
      expect(writeAttempts).toBe(1);
    } finally {
      stderrSpy.mockRestore();
      await restoreLiveSettings();
    }
  });

  it('boots an exact Conversations restore target before source proof', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    const findSessionId = vi
      .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValue(undefined);
    mockWt.realpath = (candidate) => candidate;
    try {
      const restorePromise = request(setup.app)
        .post('/session/live-cold-session/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.configuredRoot })
        .then((response) => response);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      setup.resolveCreation();

      const response = await restorePromise;
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('session_not_found');
      expect(setup.liveBridge.loadCalls).toHaveLength(0);
      expect(findSessionId).toHaveBeenCalled();
    } finally {
      mockWt.realpath = undefined;
      findSessionId.mockRestore();
      await restoreLiveSettings();
    }
  });

  it('keeps non-catalog routes hidden after the Live runtime is active', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    setup.registry.add(setup.liveRuntime);
    try {
      const catalog = await request(setup.app)
        .get('/workspaces/live-conversations/sessions?sourceType=default')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(catalog.status).toBe(200);
      expect(setup.createWorkspaceRuntime).not.toHaveBeenCalled();

      const unfiltered = await request(setup.app)
        .get('/workspaces/live-conversations/sessions')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(unfiltered.status).toBe(400);

      const aggregate = await request(setup.app)
        .get('/workspaces/live-conversations/session-info')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(aggregate.status).toBe(400);
    } finally {
      await restoreLiveSettings();
    }
  });

  it('allows exact organization updates only after persisted Live source proof', async () => {
    const setup = setupLiveRuntime();
    setup.registry.add(setup.liveRuntime);
    const sessionId = 'live-persisted-organization';
    const getLocation = vi
      .spyOn(SessionService.prototype, 'getSessionLocation')
      .mockResolvedValue('active');
    const getMaintainableLocation = vi
      .spyOn(SessionService.prototype, 'getMaintainableSessionLocation')
      .mockImplementation(async function (candidateId) {
        if (candidateId === 'ordinary-session') {
          return this.getProjectRoot() === '/work/live-primary'
            ? 'active'
            : undefined;
        }
        return this.getProjectRoot() === setup.root.canonicalRoot &&
          candidateId !== 'not-live' &&
          candidateId !== 'missing-live-session'
          ? 'active'
          : undefined;
      });
    const sessionExists = vi
      .spyOn(SessionService.prototype, 'sessionExistsInAnyState')
      .mockImplementation(async function (candidateId) {
        if (candidateId === 'ordinary-session') {
          return this.getProjectRoot() === '/work/live-primary';
        }
        return (
          this.getProjectRoot() === setup.root.canonicalRoot &&
          candidateId !== 'missing-live-session'
        );
      });
    const readMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadata')
      .mockResolvedValue({
        sourceType: 'default',
        sourceId: `realtime_voice:p1:h1:a1:${sessionId}`,
      });
    const readMetadataIfReadable = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockImplementation(async (candidateId) => readMetadata(candidateId));
    const updateOrganization = vi
      .spyOn(
        qwenCore.SessionOrganizationService.prototype,
        'updateSessionOrganization',
      )
      .mockResolvedValue({
        isPinned: true,
        groupId: null,
        color: null,
      });
    try {
      const updated = await request(setup.app)
        .patch(
          `/workspaces/${setup.liveRuntime.workspaceId}/session/${sessionId}/organization`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ isPinned: true });
      expect(updated.status).toBe(200);
      expect(updated.body).toMatchObject({ sessionId, isPinned: true });
      expect(updateOrganization).toHaveBeenCalledOnce();

      readMetadata.mockImplementation(async (candidateId) =>
        candidateId === 'not-live'
          ? { sourceType: 'channel' }
          : {
              sourceType: 'default',
              sourceId: `realtime_voice:p1:h1:a1:${candidateId}`,
            },
      );
      const rejectedBatch = await request(setup.app)
        .post(`/workspaces/${setup.liveRuntime.workspaceId}/sessions/delete`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ sessionIds: [sessionId, 'not-live'] });
      expect(rejectedBatch.status).toBe(404);
      expect(setup.liveBridge.closeCalls).toHaveLength(0);

      for (const rejectedSessionId of ['not-live', 'missing-live-session']) {
        const rejectedLegacyBatch = await request(setup.app)
          .post('/sessions/delete')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds: [sessionId, rejectedSessionId] });
        expect(rejectedLegacyBatch.status).toBe(404);
        expect(rejectedLegacyBatch.body).toMatchObject({
          code: 'session_not_found',
          sessionId: rejectedSessionId,
        });
      }
      expect(setup.liveBridge.closeCalls).toHaveLength(0);

      for (const sessionIds of [
        [sessionId, 'ordinary-session'],
        ['ordinary-session', sessionId],
      ]) {
        const rejectedMixedBatch = await request(setup.app)
          .post('/sessions/delete')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionIds });
        expect(rejectedMixedBatch.status).toBe(409);
        expect(rejectedMixedBatch.body).toMatchObject({
          code: 'session_workspace_conflict',
        });
      }
      expect(setup.liveBridge.closeCalls).toHaveLength(0);

      readMetadata.mockResolvedValue({ sourceType: 'channel' });
      const rejected = await request(setup.app)
        .patch(
          `/workspaces/${setup.liveRuntime.workspaceId}/session/not-live/organization`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ isPinned: true });
      expect(rejected.status).toBe(404);
      expect(updateOrganization).toHaveBeenCalledOnce();

      const entry = setup.registry.getManagedEntryByWorkspaceId(
        setup.liveRuntime.workspaceId,
      );
      expect(entry).toBeDefined();
      setup.registry.beginReplacement(entry!, 'policy-2');
      const unavailable = await request(setup.app)
        .patch(
          `/workspaces/${setup.liveRuntime.workspaceId}/session/${sessionId}/organization`,
        )
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ isPinned: true });
      expect(unavailable.status).toBe(503);
      expect(unavailable.body.code).toBe('workspace_runtime_unavailable');
      expect(updateOrganization).toHaveBeenCalledOnce();
    } finally {
      getLocation.mockRestore();
      getMaintainableLocation.mockRestore();
      sessionExists.mockRestore();
      readMetadata.mockRestore();
      readMetadataIfReadable.mockRestore();
      updateOrganization.mockRestore();
    }
  });

  it('shares the boot publication with a concurrent Live Host bind', async () => {
    const restoreLiveSettings = await enableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    try {
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      const coordinator = setup.app.locals[
        'liveCoordinator'
      ] as LiveHostCoordinator;
      const socket = new FakeLiveHostSocket();
      coordinator.attachHost(
        socket as unknown as WebSocket,
        coordinator.daemonInstanceNonce,
      );
      socket.hello('host_live_runtime_concurrent_0001');

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();

      setup.resolveCreation();
      await vi.waitFor(() => {
        expect(setup.liveBridge.liveScreenContextHandler).toEqual(
          expect.any(Function),
        );
        expect(setup.liveBridge.liveTaskToolRequestHandler).toEqual(
          expect.any(Function),
        );
        expect(setup.liveBridge.liveSpeakToUserHandler).toEqual(
          expect.any(Function),
        );
      });
      expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
      expect(setup.liveBridge.liveScreenContextHandler).toBeUndefined();
      expect(setup.liveBridge.liveTaskToolRequestHandler).toBeUndefined();
      expect(setup.liveBridge.liveSpeakToUserHandler).toBeUndefined();
    } finally {
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
      await restoreLiveSettings();
    }
  });

  it('hot-enables and disables the Live runtime without restarting the daemon', async () => {
    const restoreLiveSettings = await disableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    try {
      const setEnabled = setup.app.locals['setLiveVoiceEnabled'] as
        | ((enabled: boolean) => Promise<void>)
        | undefined;
      if (!setEnabled) throw new Error('Live hot-toggle hook missing.');
      const enabling = setEnabled(true);
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      let capabilitiesSettled = false;
      const capabilitiesDuringBoot = request(setup.app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .then((response) => {
          capabilitiesSettled = true;
          return response;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(capabilitiesSettled).toBe(false);
      setup.resolveCreation();
      await enabling;
      await expect(capabilitiesDuringBoot).resolves.toMatchObject({
        status: 200,
      });

      expect(setup.app.locals['liveVoiceEnabled']).toBe(true);
      const enabledCapabilities = await request(setup.app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(enabledCapabilities.body.features).toContain('realtime_voice_web');

      await setEnabled(false);
      expect(setup.app.locals['liveVoiceEnabled']).toBe(false);
      const disabledCapabilities = await request(setup.app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(disabledCapabilities.body.features).not.toContain(
        'realtime_voice_web',
      );
    } finally {
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
      await restoreLiveSettings();
    }
  });

  it('rejects generic REST creation and relocates loadable Live restores', async () => {
    const restoreLiveSession = async (req: BridgeRestoreSessionRequest) => ({
      sessionId: req.sessionId,
      workspaceCwd: req.workspaceCwd,
      attached: req.sessionId.startsWith('live-active'),
      clientId: req.clientId ?? 'client-live-restore',
      state: {},
      hasActivePrompt: req.sessionId.startsWith('live-active'),
      ...(req.sessionId === 'live-active-child'
        ? {
            currentCwd: `${req.workspaceCwd}/conversation-${req.sessionId}`,
          }
        : {}),
    });
    const setup = setupLiveRuntime({
      loadImpl: restoreLiveSession,
      resumeImpl: restoreLiveSession,
    });
    setup.registry.add(setup.liveRuntime);
    const readCreationMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadata')
      .mockImplementation(async (sessionId) => {
        if (sessionId === 'worker-session') {
          return {
            parentSessionId: '550e8400-e29b-41d4-a716-446655440001',
          };
        }
        if (sessionId === '550e8400-e29b-41d4-a716-446655440001') {
          return {
            sourceType: 'default',
            sourceId: 'realtime_voice:p1:h1:a1:live-load',
          };
        }
        if (sessionId === 'explicit-standalone') {
          return { sourceType: 'standalone' };
        }
        return sessionId.startsWith('live-')
          ? {
              sourceType: 'default',
              sourceId: `realtime_voice:p1:h1:a1:${sessionId}`,
            }
          : {};
      });
    const readCreationMetadataIfReadable = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockImplementation(async (sessionId) => readCreationMetadata(sessionId));
    const getLocation = vi
      .spyOn(SessionService.prototype, 'getSessionLocation')
      .mockResolvedValue('active');
    const findSessionId = vi
      .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockImplementation(async (sessionId) => sessionId);
    try {
      const rejectedNew = await request(setup.app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.canonicalRoot });
      expect(rejectedNew.status).toBe(400);
      expect(rejectedNew.body.code).toBe('live_session_creation_reserved');
      expect(setup.liveBridge.calls).toHaveLength(0);

      const rejectedDotPrefixedChild = await request(setup.app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: `${setup.root.canonicalRoot}/..hidden` });
      expect(rejectedDotPrefixedChild.status).toBe(400);
      expect(rejectedDotPrefixedChild.body.code).toBe(
        'live_session_creation_reserved',
      );
      expect(setup.primaryBridge.calls).toHaveLength(0);
      expect(setup.liveBridge.calls).toHaveLength(0);

      const standaloneRestore = await request(setup.app)
        .post('/session/generic-session/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.canonicalRoot });
      expect(standaloneRestore.status).toBe(200);
      expect(setup.liveBridge.changeSessionCwdCalls).toContainEqual(
        expect.objectContaining({
          sessionId: 'generic-session',
          path: `${setup.root.canonicalRoot}/conversation-generic-session`,
        }),
      );

      const loadCountBeforeExplicit = setup.liveBridge.loadCalls.length;
      const materializeCountBeforeExplicit =
        setup.conversationWorkspace.materializeConversationDirectory.mock.calls
          .length;
      const explicitStandaloneRestore = await request(setup.app)
        .post('/session/explicit-standalone/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.canonicalRoot });
      expect(explicitStandaloneRestore.status).toBe(404);
      expect(explicitStandaloneRestore.body.code).toBe('session_not_found');
      expect(setup.liveBridge.loadCalls).toHaveLength(loadCountBeforeExplicit);
      expect(
        setup.conversationWorkspace.materializeConversationDirectory,
      ).toHaveBeenCalledTimes(materializeCountBeforeExplicit);

      for (const action of ['load', 'resume'] as const) {
        const sessionId = `live-${action}`;
        const restored = await request(setup.app)
          .post(`/session/${sessionId}/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: setup.root.canonicalRoot });
        expect(restored.status).toBe(200);
        expect(setup.liveBridge.changeSessionCwdCalls).toContainEqual(
          expect.objectContaining({
            sessionId,
            path: `${setup.root.canonicalRoot}/conversation-${sessionId}`,
          }),
        );
      }
      const worker = await request(setup.app)
        .post('/session/worker-session/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.canonicalRoot });
      expect(worker.status).toBe(200);
      expect(setup.liveBridge.changeSessionCwdCalls).toContainEqual(
        expect.objectContaining({
          sessionId: 'worker-session',
          path: `${setup.root.canonicalRoot}/conversation-worker-session`,
        }),
      );

      for (const sessionId of ['live-active-child', 'live-active-root']) {
        const active = await request(setup.app)
          .post(`/session/${sessionId}/load`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: setup.root.canonicalRoot });
        expect(active.status).toBe(
          sessionId === 'live-active-child' ? 200 : 500,
        );
      }
      expect(setup.liveBridge.changeSessionCwdCalls).not.toContainEqual(
        expect.objectContaining({ sessionId: 'live-active-child' }),
      );
      expect(setup.liveBridge.detachCalls).toContainEqual({
        sessionId: 'live-active-root',
        clientId: 'client-live-restore',
      });
      expect(setup.liveBridge.killCalls).not.toContainEqual(
        expect.objectContaining({ sessionId: 'live-active-root' }),
      );
      expect(
        setup.conversationWorkspace.materializeConversationDirectory,
      ).toHaveBeenCalledTimes(6);
      expect(setup.liveBridge.loadCalls).toHaveLength(5);
      expect(setup.liveBridge.resumeCalls).toHaveLength(1);
    } finally {
      findSessionId.mockRestore();
      getLocation.mockRestore();
      readCreationMetadata.mockRestore();
      readCreationMetadataIfReadable.mockRestore();
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
    }
  });

  it('does not apply caller-supplied restore source metadata on the internal Live runtime', async () => {
    const sessionId = 'legacy-live-channel';
    const setup = setupLiveRuntime();
    setup.registry.add(setup.liveRuntime);
    const findSessionId = vi
      .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValue(sessionId);
    const getLocation = vi
      .spyOn(SessionService.prototype, 'getSessionLocation')
      .mockResolvedValue('active');
    const readCreationMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadata')
      .mockResolvedValue({});
    const readCreationMetadataIfReadable = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockImplementation(async (id, _location) => readCreationMetadata(id));
    try {
      const response = await request(setup.app)
        .post(`/session/${sessionId}/resume`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          cwd: setup.root.canonicalRoot,
          sourceType: 'channel',
          sourceId: 'dingtalk-main',
        });

      expect(response.status).toBe(200);
      expect(setup.liveBridge.resumeCalls).toContainEqual(
        expect.objectContaining({
          sessionId,
          workspaceCwd: setup.root.canonicalRoot,
        }),
      );
      expect(setup.liveBridge.resumeCalls[0]).not.toHaveProperty('sourceType');
      expect(setup.liveBridge.resumeCalls[0]).not.toHaveProperty('sourceId');
    } finally {
      readCreationMetadataIfReadable.mockRestore();
      readCreationMetadata.mockRestore();
      getLocation.mockRestore();
      findSessionId.mockRestore();
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
    }
  });

  it('adopts a UUID legacy Conversations restore through the standalone service', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440010';
    let restored = false;
    const setup = setupLiveRuntime({
      loadImpl: async (req) => {
        restored = true;
        return {
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          currentCwd: req.workspaceCwd,
          attached: false,
          clientId: req.clientId ?? 'client-legacy-adoption',
          sourceType: req.sourceType,
          state: {},
          hasActivePrompt: false,
        };
      },
      summaryImpl: (id) => {
        if (!restored) throw new SessionNotFoundError(id);
        return {
          sessionId: id,
          workspaceCwd: setup.root.canonicalRoot,
          createdAt: '2026-08-24T00:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        };
      },
    });
    setup.registry.add(setup.liveRuntime);
    const findSessionId = vi
      .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValue(sessionId);
    const getLocation = vi
      .spyOn(SessionService.prototype, 'getSessionLocation')
      .mockResolvedValue('active');
    const readCreationMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValue({ sourceType: 'default' });
    try {
      const response = await request(setup.app)
        .post(`/session/${sessionId}/load`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.canonicalRoot });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        sessionId,
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: `${setup.root.canonicalRoot}/conversation-${sessionId}`,
      });
      expect(setup.liveBridge.loadCalls).toContainEqual(
        expect.objectContaining({
          sessionId,
          sourceType: 'standalone',
          historyReplay: 'response',
        }),
      );
      expect(setup.liveBridge.changeSessionCwdCalls).toContainEqual(
        expect.objectContaining({
          sessionId,
          path: `${setup.root.canonicalRoot}/conversation-${sessionId}`,
        }),
      );
      expect(
        setup.conversationWorkspace.materializeConversationDirectory,
      ).not.toHaveBeenCalled();

      const branchSession = vi.fn();
      const createSideTaskSession = vi.fn();
      setup.liveBridge.branchSession = branchSession;
      setup.liveBridge.createSideTaskSession = createSideTaskSession;
      const genericActions = [
        {
          route: 'branch',
          body: { name: 'branch' },
          callCount: () => branchSession.mock.calls.length,
        },
        {
          route: 'side-task',
          body: { name: 'side task' },
          callCount: () => createSideTaskSession.mock.calls.length,
        },
        {
          route: 'cd',
          body: { path: setup.root.canonicalRoot },
          callCount: () => setup.liveBridge.changeSessionCwdCalls.length,
        },
      ] as const;
      for (const action of genericActions) {
        const callsBefore = action.callCount();
        const rejected = await request(setup.app)
          .post(`/session/${sessionId}/${action.route}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send(action.body);
        expect(rejected.status).toBe(400);
        expect(rejected.body).toEqual({
          error: 'This action is not supported in a standalone session.',
          code: 'unsupported_action',
          sessionId,
          route: `POST /session/:id/${action.route}`,
        });
        expect(action.callCount()).toBe(callsBefore);
      }

      setup.conversationWorkspace.inspectStandaloneDirectory.mockResolvedValue({
        status: 'missing',
      });
      const fork = await request(setup.app)
        .post(`/session/${sessionId}/fork`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: 'review the current code' });
      expect(fork.status).toBe(409);
      expect(fork.body.code).toBe('working_directory_missing');
      expect(fork.body.retryable).toBe(true);
      expect(setup.liveBridge.forkCalls).toHaveLength(0);

      const syncLanguage = await request(setup.app)
        .post(`/session/${sessionId}/language`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh', syncOutputLanguage: true });
      expect(syncLanguage.status).toBe(409);
      expect(syncLanguage.body.code).toBe('working_directory_missing');
      expect(syncLanguage.body.retryable).toBe(true);
      expect(setup.liveBridge.setLanguageCalls).toHaveLength(0);

      const userLanguageOnly = await request(setup.app)
        .post(`/session/${sessionId}/language`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh' });
      expect(userLanguageOnly.status).toBe(200);
      expect(setup.liveBridge.setLanguageCalls).toHaveLength(1);
      expect(setup.liveBridge.setLanguageCalls[0]).toMatchObject({
        sessionId,
        params: { language: 'zh', syncOutputLanguage: false },
      });

      const activity = setup.app.locals['conversationRuntimeActivity'] as {
        sealAndWait(): Promise<void>;
      };
      await activity.sealAndWait();
      const virtualSessionId = createVirtualSubagentSessionId(
        sessionId,
        'agent-1',
      );
      const blocked = await Promise.all([
        request(setup.app)
          .get(`/session/${sessionId}/status`)
          .set('Host', `127.0.0.1:${baseOpts.port}`),
        request(setup.app)
          .get(`/session/${sessionId}/mid-turn-messages`)
          .set('Host', `127.0.0.1:${baseOpts.port}`),
        request(setup.app)
          .get(`/session/${sessionId}/pending-prompts`)
          .set('Host', `127.0.0.1:${baseOpts.port}`),
        request(setup.app)
          .get(`/session/${sessionId}/turns/current`)
          .set('Host', `127.0.0.1:${baseOpts.port}`),
        request(setup.app)
          .post(`/session/${sessionId}/permission/request-1`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ outcome: { outcome: 'cancelled' } }),
        request(setup.app)
          .get(`/session/${sessionId}/events`)
          .set('Host', `127.0.0.1:${baseOpts.port}`),
        request(setup.app)
          .post(`/session/${virtualSessionId}/load`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({}),
        request(setup.app)
          .get(`/session/${sessionId}/subagents/agent-1`)
          .set('Host', `127.0.0.1:${baseOpts.port}`),
        request(setup.app)
          .post(`/session/${sessionId}/subagents/agent-1/cancel`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({}),
        request(setup.app)
          .get(`/session/${virtualSessionId}/context`)
          .set('Host', `127.0.0.1:${baseOpts.port}`),
        request(setup.app)
          .get(`/session/${virtualSessionId}/supported-commands`)
          .set('Host', `127.0.0.1:${baseOpts.port}`),
        request(setup.app)
          .post(`/session/${virtualSessionId}/heartbeat`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({}),
        request(setup.app)
          .post(`/session/${virtualSessionId}/detach`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({}),
      ]);
      for (const response of blocked) {
        expect(response.status).toBe(503);
        expect(response.body.code).toBe('daemon_draining');
      }
    } finally {
      readCreationMetadata.mockRestore();
      getLocation.mockRestore();
      findSessionId.mockRestore();
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
    }
  });

  it.each([
    {
      operation: 'continuation',
      route: 'continue',
      body: {},
      expectedStatus: 200,
      expectedBody: {
        accepted: true,
        interruption: 'none',
      },
    },
    {
      operation: 'fork',
      route: 'fork',
      body: { directive: 'review the current code' },
      expectedStatus: 202,
      expectedBody: {
        sessionId: '550e8400-e29b-41d4-a716-446655440012',
        description: 'review the current code',
        launched: true,
      },
    },
  ])(
    'keeps a sent standalone $operation response when the runtime changes afterward',
    async ({ route, body, expectedStatus, expectedBody }) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440012';
      let restored = false;
      const setupRef: { current?: ReturnType<typeof setupLiveRuntime> } = {};
      const beginReplacement = () => {
        const current = setupRef.current!;
        const entry = current.registry.getManagedEntryByWorkspaceId(
          current.liveRuntime.workspaceId,
        );
        expect(entry).toBeDefined();
        expect(current.registry.beginReplacement(entry!, 'policy-2')).toBe(
          true,
        );
      };
      const setup = setupLiveRuntime(
        {
          loadImpl: async (req) => {
            restored = true;
            return {
              sessionId: req.sessionId,
              workspaceCwd: req.workspaceCwd,
              currentCwd: req.workspaceCwd,
              attached: false,
              clientId: req.clientId ?? 'client-continue-race',
              sourceType: req.sourceType,
              state: {},
              hasActivePrompt: false,
            };
          },
          summaryImpl: (id) => {
            if (!restored) throw new SessionNotFoundError(id);
            const current = setupRef.current!;
            return {
              sessionId: id,
              workspaceCwd: current.root.canonicalRoot,
              currentCwd: `${current.root.canonicalRoot}/conversation-${id}`,
              createdAt: '2026-08-24T00:00:00.000Z',
              sourceType: 'standalone',
              clientCount: 0,
              hasActivePrompt: false,
            };
          },
          continueSessionImpl: async () => {
            beginReplacement();
            return { accepted: true, interruption: 'none' as const };
          },
          launchSessionForkAgentImpl: async (id, directive) => {
            beginReplacement();
            return { sessionId: id, description: directive, launched: true };
          },
        },
        {},
        { token: 'secret' },
      );
      setupRef.current = setup;
      setup.registry.add(setup.liveRuntime);
      const findSessionId = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockResolvedValue(sessionId);
      const getLocation = vi
        .spyOn(SessionService.prototype, 'getSessionLocation')
        .mockResolvedValue('active');
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
        .mockResolvedValue({ sourceType: 'default' });
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        const load = await request(setup.app)
          .post(`/session/${sessionId}/load`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send({ cwd: setup.root.canonicalRoot });
        expect(load.status).toBe(200);

        const response = await request(setup.app)
          .post(`/session/${sessionId}/${route}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .send(body);
        expect(response.status).toBe(expectedStatus);
        expect(response.body).toEqual(expectedBody);
        expect(stderr).not.toHaveBeenCalledWith(
          expect.stringContaining('unhandled error'),
        );
      } finally {
        stderr.mockRestore();
        readCreationMetadata.mockRestore();
        getLocation.mockRestore();
        findSessionId.mockRestore();
        await (
          setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
        )();
      }
    },
  );

  it('reads the authoritative persisted spelling for internal restore while keeping the private directory canonical, and rejects case conflicts', async () => {
    const setup = setupLiveRuntime();
    setup.registry.add(setup.liveRuntime);
    const canonicalSessionId = '550e8400-e29b-41d4-a716-446655440000';
    const exactConflictSessionId = '550e8400-e29b-41d4-a716-446655440001';
    const storageSessionId = canonicalSessionId.toUpperCase();
    const findSessionId = vi
      .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockImplementation(async (sessionId) => {
        if (sessionId === exactConflictSessionId) {
          throw new SessionIdCaseConflictError(sessionId, sessionId);
        }
        return sessionId === canonicalSessionId ? storageSessionId : sessionId;
      });
    const getLocation = vi
      .spyOn(SessionService.prototype, 'getSessionLocation')
      .mockImplementation(async (sessionId) =>
        sessionId === exactConflictSessionId ? 'conflict' : 'active',
      );
    const readCreationMetadata = vi
      .spyOn(SessionService.prototype, 'readCreationMetadata')
      .mockImplementation(async (sessionId) => ({
        sourceType: 'default',
        sourceId: `realtime_voice:p1:h1:a1:${sessionId}`,
      }));
    const readCreationMetadataIfReadable = vi
      .spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockImplementation(async (sessionId) => readCreationMetadata(sessionId));
    try {
      const restored = await request(setup.app)
        .post(`/session/${canonicalSessionId}/load`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.canonicalRoot });

      expect(restored.status).toBe(200);
      expect(setup.liveBridge.loadCalls).toContainEqual(
        expect.objectContaining({ sessionId: canonicalSessionId }),
      );
      expect(
        setup.conversationWorkspace.materializeConversationDirectory,
      ).toHaveBeenCalledWith(canonicalSessionId);
      expect(
        setup.conversationWorkspace.materializeConversationDirectory,
      ).not.toHaveBeenCalledWith(storageSessionId);
      expect(setup.liveBridge.changeSessionCwdCalls).toContainEqual(
        expect.objectContaining({
          sessionId: canonicalSessionId,
          path: `${setup.root.canonicalRoot}/conversation-${canonicalSessionId}`,
        }),
      );
      // Storage-facing reads still follow the persisted spelling.
      expect(readCreationMetadataIfReadable).toHaveBeenCalledWith(
        storageSessionId,
        'active',
      );

      const exactConflict = await request(setup.app)
        .post(`/session/${exactConflictSessionId}/load`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.canonicalRoot });
      expect(exactConflict.status).toBe(200);
      expect(setup.liveBridge.loadCalls).toContainEqual(
        expect.objectContaining({ sessionId: exactConflictSessionId }),
      );

      findSessionId.mockRejectedValueOnce(
        new SessionIdCaseConflictError(canonicalSessionId),
      );
      const conflict = await request(setup.app)
        .post(`/session/${canonicalSessionId}/resume`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: setup.root.canonicalRoot });
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({
        code: 'session_conflict',
        sessionId: canonicalSessionId,
      });
      expect(setup.liveBridge.resumeCalls).toHaveLength(0);
    } finally {
      readCreationMetadata.mockRestore();
      readCreationMetadataIfReadable.mockRestore();
      getLocation.mockRestore();
      findSessionId.mockRestore();
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
    }
  });

  it('rejects canonical aliases of the configured Live root before publication', async () => {
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-reserved-root-'),
    );
    const realHome = path.join(tmp, 'real-home');
    const linkedHome = path.join(tmp, 'linked-home');
    const alternateRootAlias = path.join(tmp, 'alternate-root-alias');
    const relativeRoot = path.join('Documents', 'Qwen Code', 'Conversations');
    const realRoot = path.join(realHome, relativeRoot);
    const realChild = path.join(realRoot, 'conversation-probe');
    await fsp.mkdir(realChild, { recursive: true });
    await fsp.symlink(
      realHome,
      linkedHome,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await fsp.symlink(
      realRoot,
      alternateRootAlias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const setup = setupLiveRuntime(
      {},
      {
        configuredRoot: path.join(linkedHome, relativeRoot),
        canonicalRoot: realpathSync(realRoot),
      },
    );
    try {
      for (const cwd of [
        realpathSync(realRoot),
        realpathSync(realChild),
        path.join(alternateRootAlias, 'new-conversation'),
      ]) {
        const response = await request(setup.app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd });

        expect(response.status).toBe(400);
        expect(response.body.code).toBe('live_session_creation_reserved');
      }
      expect(setup.primaryBridge.calls).toHaveLength(0);
      expect(setup.liveBridge.calls).toHaveLength(0);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects the canonical spelling of an unmaterialized Live root under a symlinked parent',
    async () => {
      const tmp = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-live-unmaterialized-root-'),
      );
      const realParent = path.join(tmp, 'real-parent');
      const linkedParent = path.join(tmp, 'linked-parent');
      await fsp.mkdir(realParent, { recursive: true });
      await fsp.symlink(realParent, linkedParent);
      const configuredRoot = path.join(linkedParent, 'conversations');
      const canonicalRoot = path.join(realParent, 'conversations');
      const setup = setupLiveRuntime({}, { configuredRoot, canonicalRoot });
      try {
        for (const cwd of [canonicalRoot, path.join(canonicalRoot, 'nested')]) {
          const response = await request(setup.app)
            .post('/session')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd });

          expect(response.status).toBe(400);
          expect(response.body.code).toBe('live_session_creation_reserved');
        }
        expect(setup.primaryBridge.calls).toHaveLength(0);
        expect(setup.liveBridge.calls).toHaveLength(0);
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps ordinary creation available when the Live root cannot be inspected',
    async () => {
      const tmp = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-live-unreadable-root-'),
      );
      const ordinaryCwd = path.join(tmp, 'ordinary-workspace');
      const configuredRoot = path.join(tmp, 'looped-conversations');
      await fsp.mkdir(ordinaryCwd, { recursive: true });
      await fsp.symlink(configuredRoot, configuredRoot);
      const canonicalOrdinaryCwd = realpathSync(ordinaryCwd);
      const setup = setupLiveRuntime(
        {},
        { configuredRoot, canonicalRoot: configuredRoot },
      );
      try {
        const response = await request(setup.app)
          .post('/session')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: canonicalOrdinaryCwd });

        expect(response.status).toBe(200);
        expect(setup.primaryBridge.calls).toEqual([
          expect.objectContaining({ workspaceCwd: canonicalOrdinaryCwd }),
        ]);
        expect(setup.liveBridge.calls).toHaveLength(0);
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    },
  );

  it('retries a failed boot publication when the Host connects', async () => {
    const restoreLiveSettings = await enableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    try {
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });
      setup.rejectCreation(new Error('boot publication failed'));
      await new Promise<void>((resolve) => setImmediate(resolve));

      const coordinator = setup.app.locals[
        'liveCoordinator'
      ] as LiveHostCoordinator;
      const socket = new FakeLiveHostSocket();
      coordinator.attachHost(
        socket as unknown as WebSocket,
        coordinator.daemonInstanceNonce,
      );
      socket.hello('host_live_runtime_retry_0001');
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledTimes(2);
      });
      setup.resolveCreation();

      await vi.waitFor(() => {
        expect(
          setup.registry.getManagedByWorkspaceCwd(setup.root.canonicalRoot),
        ).toBe(setup.liveRuntime);
        expect(setup.liveBridge.workspaceToolsCalls).toBe(0);
        expect(setup.liveBridge.liveScreenContextHandler).toEqual(
          expect.any(Function),
        );
      });
    } finally {
      await (
        setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
      )();
      await restoreLiveSettings();
    }
  });

  it.each(['task', 'speech'] as const)(
    'rolls back a partial Live bind after a %s handler failure and retries without republishing',
    async (failedChannel) => {
      const restoreLiveSettings = await disableLiveVoiceAtBoot();
      const setup = setupLiveRuntime();
      const failedSetter =
        failedChannel === 'task'
          ? vi.spyOn(setup.liveBridge, 'setLiveTaskToolRequestHandler')
          : vi.spyOn(setup.liveBridge, 'setLiveSpeakToUserHandler');
      failedSetter.mockImplementationOnce(() => {
        throw new Error(`${failedChannel} handler bind failed`);
      });
      try {
        const setEnabled = setup.app.locals['setLiveVoiceEnabled'] as
          | ((enabled: boolean) => Promise<void>)
          | undefined;
        if (!setEnabled) throw new Error('Live hot-toggle hook missing.');
        const capabilitiesBefore = await request(setup.app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(capabilitiesBefore.body.workspaces).not.toContainEqual(
          expect.objectContaining({ cwd: setup.root.canonicalRoot }),
        );

        const firstEnable = setEnabled(true);
        await vi.waitFor(() => {
          expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
        });
        setup.resolveCreation();
        await expect(firstEnable).rejects.toThrow(
          `${failedChannel} handler bind failed`,
        );

        expect(
          setup.registry.getManagedByWorkspaceCwd(setup.root.canonicalRoot),
        ).toBe(setup.liveRuntime);
        expect(setup.liveBridge.liveScreenContextHandler).toBeUndefined();
        expect(setup.liveBridge.liveTaskToolRequestHandler).toBeUndefined();
        expect(setup.liveBridge.liveSpeakToUserHandler).toBeUndefined();
        expect(failedSetter).toHaveBeenCalledTimes(2);
        const capabilitiesAfter = await request(setup.app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(capabilitiesAfter.body.workspaces).toContainEqual(
          expect.objectContaining({ cwd: setup.root.canonicalRoot }),
        );

        await expect(setEnabled(true)).resolves.toBeUndefined();
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
        expect(setup.liveBridge.liveScreenContextHandler).toEqual(
          expect.any(Function),
        );
        expect(setup.liveBridge.liveTaskToolRequestHandler).toEqual(
          expect.any(Function),
        );
        expect(setup.liveBridge.liveSpeakToUserHandler).toEqual(
          expect.any(Function),
        );
        expect(failedSetter.mock.calls.length).toBeGreaterThanOrEqual(3);
      } finally {
        await (
          setup.app.locals['sealAndWaitLiveCoordinator'] as () => Promise<void>
        )();
        await restoreLiveSettings();
      }
    },
  );

  it('shutdown waits for the in-flight boot publication', async () => {
    const restoreLiveSettings = await enableLiveVoiceAtBoot();
    const setup = setupLiveRuntime();
    try {
      await vi.waitFor(() => {
        expect(setup.createWorkspaceRuntime).toHaveBeenCalledOnce();
      });

      const seal = setup.app.locals['sealAndWaitLiveCoordinator'] as
        | (() => Promise<void>)
        | undefined;
      let settled = false;
      const sealed = seal?.().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      setup.resolveCreation();
      await sealed;
      expect(settled).toBe(true);
      expect(
        setup.registry.getManagedByWorkspaceCwd(setup.root.canonicalRoot),
      ).toBe(setup.liveRuntime);
    } finally {
      await restoreLiveSettings();
    }
  });
});
