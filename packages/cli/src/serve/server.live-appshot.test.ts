/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  restoreEnv,
  deferred,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { type AddressInfo } from 'node:net';
import * as os from 'node:os';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import type { AcpHttpHandle } from './acp-http/index.js';
import type { ConversationWorkspace } from './conversations/conversation-workspace.js';
import { LiveHostCoordinator } from './live/live-host-coordinator.js';
import type { LiveSessionCoordinator } from './live/live-session-coordinator.js';
import { LIVE_HOST_PROTOCOL_VERSION } from './live/types.js';
import { FakeLiveHostSocket } from './__tests__/fake-live-host-socket.js';

describe('Live Appshot server integration', () => {
  async function setupAppshotProbe(
    options: {
      beforeRevalidate?: () => Promise<void>;
    } = {},
  ) {
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-appshot-enabled-'),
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
    const primaryCwd = path.resolve(path.sep, 'work', 'live-appshot-primary');
    const conversationCwd = path.resolve(
      path.sep,
      'work',
      'live-appshot-conversations',
    );
    const conversationBridge = fakeBridge();
    const preheat = vi.spyOn(conversationBridge, 'preheat');
    const getWorkspaceToolsStatus = vi.spyOn(
      conversationBridge,
      'getWorkspaceToolsStatus',
    );
    const liveRuntime: WorkspaceRuntime = {
      ...makeWorkspaceRuntimeForTest({
        workspaceId: 'live-appshot-conversations',
        workspaceCwd: conversationCwd,
        primary: false,
        bridge: conversationBridge,
      }),
      provenance: 'live-conversation',
      removable: false,
    };
    const registry = createWorkspaceRegistry([
      makeWorkspaceRuntimeForTest({
        workspaceId: 'live-appshot-primary',
        workspaceCwd: primaryCwd,
        primary: true,
        bridge: fakeBridge(),
      }),
      liveRuntime,
    ]);
    const root = {
      configuredRoot: conversationCwd,
      canonicalRoot: conversationCwd,
      device: 1,
      inode: 2,
    };
    const conversationWorkspace = {
      revalidate: vi.fn(async () => {
        await options.beforeRevalidate?.();
        return root;
      }),
      assertExactRoot: vi.fn(async () => root),
    } as unknown as ConversationWorkspace;
    const coordinator = new LiveHostCoordinator({
      daemonInstanceNonce: 'daemon_live_appshot_nonce_0001',
      getProviderReadiness: () => ({ state: 'ready' }),
    });
    const probeProvider = vi.fn(async () => undefined);
    const liveSessionCoordinator = {
      probeProvider,
      start: vi.fn(async () => undefined),
      stop: vi.fn(),
      pushAudio: vi.fn(() => true),
      dispose: vi.fn(),
    } as unknown as LiveSessionCoordinator;
    const stableBaseDir = path.join(tmp, 'stable');
    const { writeLiveDiscoveryFile } = await import('./live/discovery.js');
    await writeLiveDiscoveryFile(stableBaseDir, {
      url: 'http://127.0.0.1:3210',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      pid: process.pid,
      instanceNonce: coordinator.daemonInstanceNonce,
    });
    const app = createServeApp(baseOpts, undefined, {
      workspaceRegistry: registry,
      liveDiscoveryStableBaseDir: stableBaseDir,
      liveConversationWorkspace: conversationWorkspace,
      liveCoordinator: coordinator,
      liveSessionCoordinator,
      runtimePlatform: 'darwin',
      webShellDir: path.join(os.tmpdir(), 'qwen-live-web-shell'),
    });
    return {
      app,
      coordinator,
      stableBaseDir,
      liveSessionCoordinator,
      conversationWorkspace,
      preheat,
      getWorkspaceToolsStatus,
      probeProvider,
      get captureHandler() {
        return conversationBridge.liveScreenContextHandler;
      },
      get speakHandler() {
        return conversationBridge.liveSpeakToUserHandler;
      },
      connectHost(instanceNonce: string) {
        const socket = new FakeLiveHostSocket();
        coordinator.attachHost(
          socket as unknown as WebSocket,
          coordinator.daemonInstanceNonce,
        );
        socket.hello(instanceNonce);
        return socket;
      },
      async cleanup() {
        (app.locals['stopLiveCoordinator'] as (() => void) | undefined)?.();
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
        await fsp.rm(tmp, { recursive: true, force: true });
      },
    };
  }

  it.each(['live', 'dead'] as const)(
    'refuses a foreign %s publisher for Live while standalone remains available',
    async (ownerState) => {
      const setup = await setupAppshotProbe();
      try {
        setup.connectHost('host_live_appshot_foreign_gate');
        await vi.waitFor(() =>
          expect(setup.coordinator.getStatus().available).toBe(true),
        );
        const captureHandler = setup.captureHandler;
        expect(captureHandler).toEqual(expect.any(Function));
        const capture = vi.spyOn(setup.coordinator, 'captureVisualContext');
        const discovery = await import('./live/discovery.js');
        const assertPublisher = vi.spyOn(
          discovery,
          'assertLiveDiscoveryPublisher',
        );
        const locator = discovery.getLiveDiscoveryPath(setup.stableBaseDir);
        const original = JSON.parse(await fsp.readFile(locator, 'utf8'));
        const foreignPid = ownerState === 'live' ? process.ppid : 2_147_483_647;
        expect(foreignPid).not.toBe(process.pid);
        if (ownerState === 'live')
          expect(() => process.kill(foreignPid, 0)).not.toThrow();
        else
          expect(() => process.kill(foreignPid, 0)).toThrow(
            expect.objectContaining({ code: 'ESRCH' }),
          );
        const foreignBytes = `${JSON.stringify({
          ...original,
          protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
          pid: foreignPid,
          instanceNonce: 'foreign_live_publisher_nonce_0001',
        })}\n`;
        await fsp.writeFile(locator, foreignBytes);

        const response = await request(setup.app)
          .post('/live/start')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});

        expect(assertPublisher).toHaveBeenCalledWith(setup.stableBaseDir, {
          pid: process.pid,
          instanceNonce: setup.coordinator.daemonInstanceNonce,
        });
        expect(response.status).toBe(503);
        expect(response.body).toMatchObject({
          code: 'conversation_runtime_in_use',
          retryable: true,
          error: 'The Conversations runtime is owned by another daemon.',
        });
        expect(setup.coordinator.getStatus().callId).toBeUndefined();
        expect(setup.liveSessionCoordinator.start).not.toHaveBeenCalled();
        expect(capture).not.toHaveBeenCalled();
        await expect(fsp.readFile(locator, 'utf8')).resolves.toBe(foreignBytes);
        const sessions = await request(setup.app)
          .get('/standalone/sessions')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(sessions.status).toBe(200);
        expect(sessions.body.sessions).toEqual([]);
        await expect(fsp.readFile(locator, 'utf8')).resolves.toBe(foreignBytes);
      } finally {
        await setup.cleanup();
      }
    },
  );

  it.each([
    {
      name: 'API-only mode',
      options: { ...baseOpts, serveWebShell: false },
      deps: {
        runtimePlatform: 'darwin' as const,
        webShellDir: path.join(os.tmpdir(), 'qwen-live-web-shell'),
      },
    },
  ])('does not expose Live in $name', async ({ options, deps }) => {
    const app = createServeApp(options, undefined, {
      bridge: fakeBridge(),
      persistSetting: vi.fn(async () => undefined),
      ...deps,
    });
    try {
      const live = await request(app)
        .get('/live/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(live.status).toBe(404);
      const capabilities = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(capabilities.body.features).not.toContain('realtime_voice');
      expect(capabilities.body.features).not.toContain('realtime_voice_web');
      const settings = await request(app)
        .get('/workspace/settings')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(
        settings.body.settings.some((setting: { key: string }) =>
          setting.key.startsWith('experimental.liveVoice.'),
        ),
      ).toBe(false);
    } finally {
      (app.locals['stopLiveCoordinator'] as (() => void) | undefined)?.();
    }
  });

  describe('browser Host ingress', () => {
    const browserHello = {
      type: 'host.hello',
      kind: 'browser',
      protocolVersion: 9,
      hostVersion: '0.24.0',
      bundleId: 'com.alibaba.qwen-code.web-shell',
      instanceNonce: 'browser_tab_nonce_0001',
      permissions: { microphone: 'granted' },
      selfChecks: { audioInput: true, audioOutput: true },
    };

    async function withLiveDaemon(
      options: { enabled: boolean; trusted?: boolean },
      run: (
        port: number,
        app: ReturnType<typeof createServeApp>,
      ) => Promise<void>,
    ): Promise<void> {
      const tmp = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-live-web-ingress-'),
      );
      const qwenHome = path.join(tmp, 'qwen-home');
      await fsp.mkdir(qwenHome, { recursive: true });
      await fsp.writeFile(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          experimental: {
            liveVoice: {
              enabled: options.enabled,
              apiKey: 'dedicated-realtime-key',
            },
          },
        }),
      );
      const previousQwenHome = process.env['QWEN_HOME'];
      process.env['QWEN_HOME'] = qwenHome;
      resetHomeEnvBootstrapForTesting();
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge(),
        daemonEnv: {},
        runtimePlatform: 'linux',
        webShellDir: path.join(tmp, 'web-shell'),
        ...(options.trusted === undefined
          ? {}
          : { primaryWorkspaceTrusted: options.trusted }),
      });
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const acpHandle = app.locals['acpHandle'] as AcpHttpHandle;
      acpHandle.attachServer(server);
      try {
        await run((server.address() as AddressInfo).port, app);
      } finally {
        (app.locals['stopLiveCoordinator'] as (() => void) | undefined)?.();
        acpHandle.dispose();
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    }

    function closeCodeOf(url: string): Promise<number> {
      return new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(url, { handshakeTimeout: 2000 });
        ws.on('close', (code) => resolve(code));
        ws.on('error', reject);
      });
    }

    it('welcomes the Web Shell on /live/web without the native nonce header', async () => {
      await withLiveDaemon(
        { enabled: true, trusted: true },
        async (port, app) => {
          const welcome = await new Promise<Record<string, unknown>>(
            (resolve, reject) => {
              const ws = new WebSocket(`ws://127.0.0.1:${port}/live/web`, {
                handshakeTimeout: 2000,
              });
              ws.on('open', () => ws.send(JSON.stringify(browserHello)));
              ws.on('message', (data) => {
                resolve(JSON.parse(data.toString()) as Record<string, unknown>);
              });
              ws.on('close', (code) =>
                reject(new Error(`closed before welcome: ${code}`)),
              );
              ws.on('error', reject);
            },
          );
          expect(welcome['type']).toBe('host.welcome');
          const coordinator = app.locals[
            'liveCoordinator'
          ] as LiveHostCoordinator;
          expect(coordinator.getStatus().host).toMatchObject({
            kind: 'browser',
          });
        },
      );
    });

    it('does not mount the native /live/host ingress off macOS', async () => {
      await withLiveDaemon({ enabled: true, trusted: true }, async (port) => {
        await expect(
          closeCodeOf(`ws://127.0.0.1:${port}/live/host`),
        ).rejects.toThrow();
      });
    });

    it('closes /live/web with 4003 while Live Voice is disabled', async () => {
      await withLiveDaemon({ enabled: false, trusted: true }, async (port) => {
        await expect(
          closeCodeOf(`ws://127.0.0.1:${port}/live/web`),
        ).resolves.toBe(4003);
      });
    });

    it('closes /live/web with 4003 in an untrusted workspace', async () => {
      await withLiveDaemon(
        { enabled: true, trusted: false },
        async (port, app) => {
          await expect(
            closeCodeOf(`ws://127.0.0.1:${port}/live/web`),
          ).resolves.toBe(4003);
          const coordinator = app.locals[
            'liveCoordinator'
          ] as LiveHostCoordinator;
          expect(coordinator.getStatus().host).toBeUndefined();
        },
      );
    });
  });

  it.each([
    { runtimePlatform: 'linux' as const, optIn: false, native: false },
    { runtimePlatform: 'linux' as const, optIn: true, native: false },
    { runtimePlatform: 'darwin' as const, optIn: false, native: false },
    { runtimePlatform: 'darwin' as const, optIn: true, native: true },
  ])(
    'advertises the browser Host on $runtimePlatform and the native Host only on opted-in macOS (opt-in: $optIn)',
    async ({ runtimePlatform, optIn, native }) => {
      const tmp = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-live-browser-host-'),
      );
      const qwenHome = path.join(tmp, 'qwen-home');
      await fsp.mkdir(qwenHome, { recursive: true });
      await fsp.writeFile(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          experimental: {
            liveVoice: { enabled: true, apiKey: 'dedicated-realtime-key' },
          },
        }),
      );
      const previousQwenHome = process.env['QWEN_HOME'];
      process.env['QWEN_HOME'] = qwenHome;
      resetHomeEnvBootstrapForTesting();
      let app: ReturnType<typeof createServeApp> | undefined;
      try {
        app = createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
          persistSetting: vi.fn(async () => undefined),
          daemonEnv: optIn ? { QWEN_SERVE_LIVE_NATIVE_HOST: '1' } : {},
          runtimePlatform,
          webShellDir: path.join(tmp, 'web-shell'),
        });
        const live = await request(app)
          .get('/live/status')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(live.status).toBe(200);
        expect(live.body).toMatchObject({ blocker: 'host_missing' });
        const capabilities = await request(app)
          .get('/capabilities')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(capabilities.body.features).toContain('realtime_voice_web');
        expect(capabilities.body.features.includes('realtime_voice')).toBe(
          native,
        );
        // Listed on every platform; `/live/setup.nativeHost` tells the Web
        // Shell whether the install / launch / shortcut parts apply.
        const settings = await request(app)
          .get('/workspace/settings')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(
          settings.body.settings.some((setting: { key: string }) =>
            setting.key.startsWith('experimental.liveVoice.'),
          ),
        ).toBe(true);
        const setup = await request(app)
          .get('/live/setup')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(setup.body.nativeHost).toBe(native);
        if (!native) {
          // Nothing to install: no probe, and the routes refuse rather than
          // download or start the Host behind the Web Shell's back.
          expect(setup.body.install).toMatchObject({
            state: 'error',
            retryable: false,
          });
          for (const route of ['/live/setup/install', '/live/setup/launch']) {
            const response = await request(app)
              .post(route)
              .set('Host', `127.0.0.1:${baseOpts.port}`)
              .send({});
            expect(response.status).toBe(409);
            expect(response.body.code).toBe('live_native_host_unavailable');
          }
        }
      } finally {
        (app?.locals['stopLiveCoordinator'] as (() => void) | undefined)?.();
        restoreEnv('QWEN_HOME', previousQwenHome);
        resetHomeEnvBootstrapForTesting();
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    },
  );

  it('does not initialize Live dependencies when disabled at daemon startup', async () => {
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-disabled-host-'),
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

    const primaryCwd = path.join(tmp, 'primary');
    const conversationCwd = path.join(tmp, 'conversations');
    const conversationBridge = fakeBridge();
    const preheat = vi.spyOn(conversationBridge, 'preheat');
    const registry = createWorkspaceRegistry([
      makeWorkspaceRuntimeForTest({
        workspaceId: 'live-disabled-primary',
        workspaceCwd: primaryCwd,
        primary: true,
        bridge: fakeBridge(),
      }),
    ]);
    const root = {
      configuredRoot: conversationCwd,
      canonicalRoot: conversationCwd,
      device: 1,
      inode: 2,
    };
    const conversationWorkspace = {
      revalidate: vi.fn(async () => root),
      assertExactRoot: vi.fn(async () => root),
    } as unknown as ConversationWorkspace;
    const liveRuntime: WorkspaceRuntime = {
      ...makeWorkspaceRuntimeForTest({
        workspaceId: 'live-disabled-conversations',
        workspaceCwd: conversationCwd,
        primary: false,
        bridge: conversationBridge,
      }),
      provenance: 'live-conversation',
      removable: false,
    };
    const createWorkspaceRuntime = vi.fn(async () => liveRuntime);
    const probeProvider = vi.fn(async () => undefined);
    const liveSessionCoordinator = {
      probeProvider,
      start: vi.fn(),
      stop: vi.fn(),
      pushAudio: vi.fn(),
      dispose: vi.fn(),
    } as unknown as LiveSessionCoordinator;
    let app: ReturnType<typeof createServeApp> | undefined;
    try {
      app = createServeApp({ ...baseOpts, workspace: primaryCwd }, undefined, {
        workspaceRegistry: registry,
        liveConversationWorkspace: conversationWorkspace,
        createWorkspaceRuntime,
        liveSessionCoordinator,
        runtimePlatform: 'darwin',
        webShellDir: path.join(tmp, 'web-shell'),
      });
      const capabilities = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(capabilities.status).toBe(200);
      expect(capabilities.body.features).not.toContain('realtime_voice');
      const liveStatus = await request(app)
        .get('/live/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(liveStatus.status).toBe(200);
      expect(liveStatus.body).toMatchObject({
        available: false,
        state: 'unavailable',
        blocker: 'provider_config',
      });
      const coordinator = app.locals['liveCoordinator'] as LiveHostCoordinator;
      expect(coordinator.getStatus()).toMatchObject({
        available: false,
        blocker: 'provider_config',
        requirements: {
          provider: 'unavailable',
          appshot: 'unavailable',
        },
      });
      expect(probeProvider).not.toHaveBeenCalled();
      expect(conversationWorkspace.revalidate).not.toHaveBeenCalled();
      expect(createWorkspaceRuntime).not.toHaveBeenCalled();
      expect(preheat).not.toHaveBeenCalled();
      expect(registry.getByWorkspaceCwd(conversationCwd)).toBeUndefined();
    } finally {
      (app?.locals['stopLiveCoordinator'] as (() => void) | undefined)?.();
      restoreEnv('QWEN_HOME', previousQwenHome);
      resetHomeEnvBootstrapForTesting();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('hard-gates Live and its runtime when ACP HTTP is disabled at boot', async () => {
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-acp-disabled-'),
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

    const primaryCwd = path.join(tmp, 'primary');
    const conversationCwd = path.join(tmp, 'conversations');
    const conversationBridge = fakeBridge();
    const preheat = vi.spyOn(conversationBridge, 'preheat');
    const registry = createWorkspaceRegistry([
      makeWorkspaceRuntimeForTest({
        workspaceId: 'live-acp-disabled-primary',
        workspaceCwd: primaryCwd,
        primary: true,
        bridge: fakeBridge(),
      }),
    ]);
    const root = {
      configuredRoot: conversationCwd,
      canonicalRoot: conversationCwd,
      device: 1,
      inode: 2,
    };
    const conversationWorkspace = {
      revalidate: vi.fn(async () => root),
      assertExactRoot: vi.fn(async () => root),
    } as unknown as ConversationWorkspace;
    const liveRuntime: WorkspaceRuntime = {
      ...makeWorkspaceRuntimeForTest({
        workspaceId: 'live-acp-disabled-conversations',
        workspaceCwd: conversationCwd,
        primary: false,
        bridge: conversationBridge,
      }),
      provenance: 'live-conversation',
      removable: false,
    };
    const createWorkspaceRuntime = vi.fn(async () => liveRuntime);
    const daemonEnv: NodeJS.ProcessEnv = { QWEN_SERVE_ACP_HTTP: '0' };
    let app: ReturnType<typeof createServeApp> | undefined;
    try {
      app = createServeApp({ ...baseOpts, workspace: primaryCwd }, undefined, {
        workspaceRegistry: registry,
        liveConversationWorkspace: conversationWorkspace,
        createWorkspaceRuntime,
        daemonEnv,
        runtimePlatform: 'darwin',
        webShellDir: path.join(tmp, 'web-shell'),
      });
      daemonEnv['QWEN_SERVE_ACP_HTTP'] = '1';

      const capabilities = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(capabilities.status).toBe(200);
      expect(capabilities.body.features).not.toContain('realtime_voice');
      expect(app.locals['liveVoiceEnabled']).toBe(false);
      expect(app.locals['acpHandle']).toBeUndefined();

      const liveStatus = await request(app)
        .get('/live/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(liveStatus.status).toBe(404);

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(conversationWorkspace.revalidate).not.toHaveBeenCalled();
      expect(createWorkspaceRuntime).not.toHaveBeenCalled();
      expect(preheat).not.toHaveBeenCalled();
      expect(registry.getByWorkspaceCwd(conversationCwd)).toBeUndefined();
    } finally {
      await (
        app?.locals['sealAndWaitLiveCoordinator'] as
          | (() => Promise<void>)
          | undefined
      )?.();
      restoreEnv('QWEN_HOME', previousQwenHome);
      resetHomeEnvBootstrapForTesting();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('binds the dedicated Appshot channel after Host hello and waits to start until ready', async () => {
    const channelGate = deferred<void>();
    const setup = await setupAppshotProbe({
      beforeRevalidate: () => channelGate.promise,
    });
    try {
      setup.connectHost('host_live_appshot_nonce_0001');
      await vi.waitFor(() => {
        expect(setup.conversationWorkspace.revalidate).toHaveBeenCalledOnce();
      });

      expect(setup.captureHandler).toBeUndefined();
      expect(setup.coordinator.getStatus()).toMatchObject({
        available: false,
        blocker: 'appshot',
        requirements: { appshot: 'checking' },
      });
      let startSettled = false;
      const started = request(setup.app)
        .post('/live/start')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({})
        .then((response) => {
          startSettled = true;
          return response;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(startSettled).toBe(false);

      channelGate.resolve(undefined);
      expect(await started).toMatchObject({
        status: 200,
        body: { state: 'starting' },
      });
      await vi.waitFor(() => {
        expect(setup.captureHandler).toEqual(expect.any(Function));
        expect(setup.speakHandler).toEqual(expect.any(Function));
        expect(setup.coordinator.getStatus()).toMatchObject({
          available: true,
          state: 'starting',
          requirements: { appshot: 'ready' },
        });
      });
      expect(setup.preheat).not.toHaveBeenCalled();
      expect(setup.getWorkspaceToolsStatus).not.toHaveBeenCalled();
      expect(setup.probeProvider).not.toHaveBeenCalled();
    } finally {
      channelGate.resolve(undefined);
      await setup.cleanup();
    }
  });

  it('retries a failed Appshot channel bind when a new Host says hello', async () => {
    const beforeRevalidate = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('runtime unavailable'))
      .mockResolvedValue(undefined);
    const setup = await setupAppshotProbe({ beforeRevalidate });
    try {
      const firstHost = setup.connectHost('host_live_appshot_nonce_0001');
      await vi.waitFor(() => {
        expect(beforeRevalidate).toHaveBeenCalledOnce();
        expect(setup.coordinator.getStatus()).toMatchObject({
          available: false,
          blocker: 'appshot',
          requirements: { appshot: 'unavailable' },
        });
      });
      expect(setup.captureHandler).toBeUndefined();

      await new Promise<void>((resolve) => setImmediate(resolve));
      firstHost.close();
      setup.connectHost('host_live_appshot_nonce_0002');

      await vi.waitFor(() => {
        expect(beforeRevalidate).toHaveBeenCalledTimes(2);
        expect(setup.captureHandler).toEqual(expect.any(Function));
        expect(setup.coordinator.getStatus()).toMatchObject({
          available: true,
          requirements: { appshot: 'ready' },
        });
      });
      expect(setup.conversationWorkspace.revalidate).toHaveBeenCalledTimes(2);
    } finally {
      await setup.cleanup();
    }
  });

  it('never probes ordinary workspace tools for Live readiness', async () => {
    const setup = await setupAppshotProbe();
    try {
      setup.connectHost('host_live_appshot_nonce_periodic');
      await vi.waitFor(() => {
        expect(setup.coordinator.getStatus().available).toBe(true);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(setup.preheat).not.toHaveBeenCalled();
      expect(setup.getWorkspaceToolsStatus).not.toHaveBeenCalled();
    } finally {
      await setup.cleanup();
    }
  });

  it('waits for an in-flight Appshot channel bind during shutdown', async () => {
    const channelGate = deferred<void>();
    const setup = await setupAppshotProbe({
      beforeRevalidate: () => channelGate.promise,
    });
    try {
      setup.connectHost('host_live_appshot_nonce_0001');
      await vi.waitFor(() => {
        expect(setup.conversationWorkspace.revalidate).toHaveBeenCalledOnce();
      });

      const seal = setup.app.locals['sealAndWaitLiveCoordinator'] as
        | (() => Promise<void>)
        | undefined;
      if (!seal) throw new Error('Live shutdown hook missing.');
      let settled = false;
      const shutdown = seal().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      channelGate.resolve(undefined);
      await shutdown;
      expect(settled).toBe(true);
      expect(setup.captureHandler).toBeUndefined();
      expect(setup.speakHandler).toBeUndefined();
      expect(setup.getWorkspaceToolsStatus).not.toHaveBeenCalled();
    } finally {
      channelGate.resolve(undefined);
      await setup.cleanup();
    }
  });

  it('does not let workspace settings override Live provider configuration', async () => {
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-provider-scope-'),
    );
    const qwenHome = path.join(tmp, 'qwen-home');
    const workspace = path.join(tmp, 'workspace');
    await fsp.mkdir(qwenHome, { recursive: true });
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        experimental: {
          liveVoice: {
            enabled: true,
            apiKey: 'dedicated-user-realtime-key',
          },
        },
      }),
    );
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ experimental: { liveVoice: { enabled: false } } }),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    resetHomeEnvBootstrapForTesting();
    const settingsRuntime = await import(
      '@qwen-code/settings/config/settings.js'
    );
    const loadSettings = vi.spyOn(settingsRuntime, 'loadSettings');
    let app: ReturnType<typeof createServeApp> | undefined;
    try {
      app = createServeApp({ ...baseOpts, workspace }, undefined, {
        bridge: fakeBridge(),
        daemonEnv: {},
        runtimePlatform: 'darwin',
        webShellDir: path.join(tmp, 'web-shell'),
      });
      const coordinator = app.locals['liveCoordinator'] as LiveHostCoordinator;
      expect(coordinator.getStatus()).toMatchObject({
        blocker: 'host_missing',
        requirements: { provider: 'ready' },
      });
      const capabilities = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(capabilities.body.features).toContain('realtime_voice_web');
      expect(loadSettings).toHaveBeenCalledWith(
        (app.locals as { boundWorkspace: string }).boundWorkspace,
        expect.objectContaining({
          skipLoadEnvironment: true,
          skipWorkspaceSettings: true,
          workspaceTrusted: false,
        }),
      );
    } finally {
      (app?.locals['stopLiveCoordinator'] as (() => void) | undefined)?.();
      restoreEnv('QWEN_HOME', previousQwenHome);
      resetHomeEnvBootstrapForTesting();
      loadSettings.mockRestore();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
