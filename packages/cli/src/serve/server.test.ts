/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  stopCreatedApps,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  createdApps,
  serverTestEnvironmentRoot,
  expectFixtureIntervalsReleased,
  fakeDaemonLog,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  createServeApp as createServeAppImpl,
  detectFromLoopback,
} from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import { updateCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  SessionNotFoundError,
  CancelSentinelCollisionError,
  PermissionForbiddenError,
  PermissionPolicyNotImplementedError,
  WorkspaceDrainingError,
} from './acp-session-bridge.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { getRateLimiter } from './rate-limit.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import { DeviceFlowRegistry } from './auth/device-flow.js';
import { WorkspaceVoiceCoordinator } from './voice/workspace-voice-coordinator.js';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import type { IdleAcpReclaimer } from './idle-acp-reclamation.js';
import * as os from 'node:os';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import {
  ClientMcpSenderRegistry,
  createClientMcpServerProvider,
} from './acp-http/client-mcp-sender-registry.js';
import { tagListener } from './local-control/index.js';
import type { ServeOptions } from './types.js';

it('drains direct app fixtures even without a bound listener', async () => {
  const bridge = fakeBridge();
  createServeApp(baseOpts, undefined, { bridge });

  await stopCreatedApps();

  expect(bridge.shutdownCalls).toBe(1);
});

it('keeps simultaneous requests on their own fixture listener until teardown', async () => {
  const publicApp = createServeApp(baseOpts);
  const privateApp = createServeApp({ ...baseOpts, token: 'secret' });
  const requests = [publicApp, privateApp, publicApp, privateApp].map((app) =>
    request(app).get('/capabilities').set('Host', `127.0.0.1:${baseOpts.port}`),
  );
  const responses = await Promise.all(requests);
  expect(responses.map((response) => response.status)).toEqual([
    200, 401, 200, 401,
  ]);
  const listeners = [
    createdApps.get(publicApp)!.server,
    createdApps.get(privateApp)!.server,
  ];
  const addresses = listeners.map((server) => server.address() as AddressInfo);
  expect(addresses.map((address) => address.address)).toEqual([
    '127.0.0.1',
    '127.0.0.1',
  ]);
  expect(addresses[0].port).not.toBe(addresses[1].port);
  const contender = createServer();
  try {
    const bound = once(contender, 'listening');
    contender.listen(addresses[0].port, '127.0.0.1');
    await expect(bound).rejects.toMatchObject({ code: 'EADDRINUSE' });
  } finally {
    if (contender.listening) await contender[Symbol.asyncDispose]();
  }
  await stopCreatedApps();
  expect(listeners.map((server) => server.listening)).toEqual([false, false]);
});

it('disposes app-owned resources during direct lifecycle shutdown', async () => {
  const deviceFlowRegistry = new DeviceFlowRegistry({
    events: { publish: () => {} },
    resolveProvider: () => undefined,
  });
  const disposeDeviceFlows = vi.spyOn(deviceFlowRegistry, 'dispose');
  const app = createServeAppImpl({ ...baseOpts, rateLimit: true }, undefined, {
    bridge: fakeBridge(),
    deviceFlowRegistry,
  });
  const rateLimiter = getRateLimiter(app)!;
  const disposeRateLimiter = vi.spyOn(rateLimiter, 'dispose');
  const originalStopExtensionGenerationReconciler = app.locals[
    'stopExtensionGenerationReconciler'
  ] as (() => void) | undefined;
  const stopExtensionGenerationReconciler = vi.fn(() =>
    originalStopExtensionGenerationReconciler?.(),
  );
  app.locals['stopExtensionGenerationReconciler'] =
    stopExtensionGenerationReconciler;
  const lifecycle = getServeAppLifecycle(app);
  const server = createServer(app);
  lifecycle.bindServer(server);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    await lifecycle.close();
    await lifecycle.close();

    expect(disposeDeviceFlows).toHaveBeenCalledOnce();
    expect(disposeRateLimiter).toHaveBeenCalledOnce();
    expect(stopExtensionGenerationReconciler).toHaveBeenCalledOnce();
    expect(server.listening).toBe(false);
  } finally {
    if (server.listening) await lifecycle.close().catch(() => undefined);
    if (disposeDeviceFlows.mock.calls.length === 0) {
      deviceFlowRegistry.dispose();
    }
  }
});

describe('createServeApp', () => {
  it('restores multi-channel scheduled delivery authorization on server boot', async () => {
    const workspace = await fsp.realpath(
      await fsp.mkdtemp(path.join(serverTestEnvironmentRoot, 'scheduled-')),
    );
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const taskId = 'report';
    const targets = [
      { channelName: 'team-a', type: 'chat', id: 'default' },
      { channelName: 'team-b', type: 'chat', id: 'default' },
    ] as const;
    const firedAt = Date.now();
    await updateCronTasks(workspace, () => [
      {
        id: taskId,
        sessionId,
        cron: '0 9 * * *',
        prompt: 'Send the report',
        recurring: true,
        createdAt: firedAt - 60_000,
        lastFiredAt: null,
        deliveries: targets.map((target) => ({ kind: 'channel', target })),
      },
    ]);

    const bridge = fakeBridge();
    const authorizations = new ChannelDeliveryAuthorizationStore();
    const app = createServeApp({ ...baseOpts, workspace }, undefined, {
      bridge,
      manageScheduledTaskSessions: true,
      primaryWorkspaceTrusted: true,
      channelDeliveryAuthorizations: authorizations,
    });
    try {
      await vi.waitFor(() =>
        expect(bridge.resumeCalls).toContainEqual(
          expect.objectContaining({ sessionId }),
        ),
      );
      const fire = {
        source: 'scheduled' as const,
        sessionId,
        taskId,
        deliveryId: `${taskId}:${firedAt}`,
        firedAt,
        targets,
      };
      expect(
        authorizations.consume(workspace, { ...fire, targets: [targets[0]] }),
      ).toBe(false);
      expect(authorizations.consume(workspace, fire)).toBe(true);
      expect(authorizations.consume(workspace, fire)).toBe(false);
    } finally {
      await getServeAppLifecycle(app).close();
    }
  });

  it.each([
    'managed',
    'unowned',
    'missing_activity',
    'busy',
    'acpConnections',
    'memoryTasks',
  ] as const)(
    'wires idle reclamation with %s runtime observations',
    async (mode) => {
      const bridge = fakeBridge();
      const reclaim = vi.fn().mockResolvedValue(true);
      Object.assign(bridge, {
        getWorkspaceRuntimeLifecycleSnapshot: () => ({
          state: 'idle',
          runtimeLive: true,
          runtimeEpoch: 1,
          activeWork: false,
        }),
        getIdleChannelCandidate: () => ({
          channelId: 'primary-child',
          runtimeEpoch: 1,
          lastUsedAt: 1,
        }),
        reclaimIdleChannel: reclaim,
      });
      const registry = new ProcessRegistry();
      const reservation = registry.reserve();
      const policy = createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode: 'admit',
      });
      const runtimeRemoval = {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        completeDrain: vi.fn(),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
        getActivity: vi.fn(() => ({
          pendingSessionStarts: mode === 'busy' ? 1 : 0,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
      };
      const app = createServeApp(
        { ...baseOpts, childHeapMode: 'admit' },
        undefined,
        {
          bridge,
          primaryWorkspaceTrusted: true,
          voiceCoordinator: new WorkspaceVoiceCoordinator(),
          getSessionBridges: () => [bridge],
          managedChildProcesses: {
            registry,
            policy,
            ...(mode === 'unowned'
              ? {}
              : {
                  ownsBridge: (candidate: AcpSessionBridge) =>
                    candidate === bridge,
                }),
          },
          ...(mode === 'missing_activity'
            ? {}
            : { workspaceRuntimeRemoval: runtimeRemoval }),
        },
      );
      const acpHandle = app.locals['acpHandle'] as {
        getWorkspaceActivity: (workspaceId: string) => {
          acpConnections: number;
          memoryTasks: number;
        };
      };
      vi.spyOn(acpHandle, 'getWorkspaceActivity').mockReturnValue({
        acpConnections: mode === 'acpConnections' ? 1 : 0,
        memoryTasks: mode === 'memoryTasks' ? 1 : 0,
      });
      try {
        expect(app.locals['sweepIdleAcp']).toBeTypeOf('function');
        await (app.locals['reclaimIdleAcp'] as IdleAcpReclaimer)(
          'another-workspace',
        );
        expect(reclaim).toHaveBeenCalledTimes(mode === 'managed' ? 1 : 0);
        expect(runtimeRemoval.disposeRuntime).not.toHaveBeenCalled();
        expect(runtimeRemoval.beginDrain).not.toHaveBeenCalled();
      } finally {
        reservation.cancel();
      }
    },
  );

  it.each(['admit', 'enforce'] as const)(
    'rejects unwired %s before creating the app',
    (mode) => {
      expect(() =>
        createServeAppImpl({ ...baseOpts, childHeapMode: mode }),
      ).toThrow('managed child process wiring');
    },
  );

  it('rejects an enforce status snapshot without managed process wiring', () => {
    const policy = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({ availableMemoryMb: 8192 }),
      mode: 'enforce',
    });
    expect(() =>
      createServeAppImpl({ ...baseOpts, childHeapMode: 'enforce' }, undefined, {
        bridge: fakeBridge(),
        getChildHeapPolicySnapshot: () => policy.snapshot(),
      }),
    ).toThrow('managed child process wiring');
  });

  it.each(['off', 'observe', 'admit'] as const)(
    'rejects enforce backed by a %s policy',
    (mode) => {
      expect(() =>
        createServeAppImpl(
          { ...baseOpts, childHeapMode: 'enforce' },
          undefined,
          {
            managedChildProcesses: {
              registry: new ProcessRegistry(),
              policy: createChildHeapPolicy({
                budget: resolveDaemonMemoryBudget({ availableMemoryMb: 8192 }),
                mode,
              }),
            },
          },
        ),
      ).toThrow('managed child process wiring');
    },
  );

  it.each(['missing-owner', 'unowned-bridge', 'registry-only'] as const)(
    'rejects enforce with %s wiring',
    (wiring) => {
      const bridge = fakeBridge();
      expect(() =>
        createServeAppImpl(
          { ...baseOpts, childHeapMode: 'enforce' },
          undefined,
          {
            ...(wiring === 'registry-only'
              ? {
                  workspaceRegistry: createWorkspaceRegistry([
                    makeWorkspaceRuntimeForTest({
                      workspaceId: 'primary',
                      workspaceCwd: '/tmp/enforce-primary',
                      primary: true,
                      bridge,
                    }),
                    makeWorkspaceRuntimeForTest({
                      workspaceId: 'secondary',
                      workspaceCwd: '/tmp/enforce-secondary',
                      primary: false,
                      bridge: fakeBridge(),
                    }),
                  ]),
                }
              : { bridge }),
            managedChildProcesses: {
              registry: new ProcessRegistry(),
              policy: createChildHeapPolicy({
                budget: resolveDaemonMemoryBudget({ availableMemoryMb: 8192 }),
                mode: 'enforce',
              }),
              ...(wiring === 'missing-owner'
                ? {}
                : {
                    ownsBridge: (candidate: AcpSessionBridge) =>
                      wiring === 'registry-only' && candidate === bridge,
                  }),
            },
          },
        ),
      ).toThrow('managed bridge ownership');
    },
  );

  it('rejects client-MCP over WS with an injected bridge but no matching sender registry', () => {
    expect(() =>
      createServeApp({ ...baseOpts, clientMcpOverWs: true }, undefined, {
        bridge: fakeBridge(),
      }),
    ).toThrow(/deps\.bridge requires deps\.clientMcpSenderRegistry/);
  });
});

describe('createServeApp ServeAppDeps.fsFactory wiring (#4175 PR 18)', () => {
  it.each([true, false, undefined])(
    'authorizes default bridge workflow mode writes from its live owner (trusted=%s)',
    (trusted) => {
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => {
          if (sessionId !== 'owned-session') {
            throw new SessionNotFoundError(sessionId);
          }
          return {
            sessionId,
            workspaceCwd: process.cwd(),
            createdAt: '2026-10-25T00:00:00Z',
            clientCount: 1,
            hasActivePrompt: false,
          };
        },
      });
      const createBridge = vi
        .spyOn(acpBridge, 'createAcpSessionBridge')
        .mockReturnValue(bridge);
      try {
        const app = createServeApp(baseOpts, undefined, {
          ...(trusted !== undefined
            ? { primaryWorkspaceTrusted: trusted }
            : {}),
        });
        const registry = app.locals['workspaceRegistry'] as WorkspaceRegistry;
        const options = createBridge.mock.calls[0]![0];
        expect(options.isWorkflowModeWriteAllowed).toBeTypeOf('function');
        expect(options.isWorkflowModeWriteAllowed!('missing-session')).toBe(
          false,
        );
        options.sessionLifecycle!({
          type: 'registered',
          sessionId: 'owned-session',
          workspaceCwd: registry.primary.workspaceCwd,
          reason: 'spawn',
        });
        expect(options.isWorkflowModeWriteAllowed!('owned-session')).toBe(
          trusted === true,
        );
        const resolveOwner = vi.spyOn(registry, 'resolveLiveSessionOwner');
        resolveOwner.mockReturnValue({
          kind: 'found',
          runtime: { ...registry.primary, bridge: fakeBridge(), trusted: true },
        });
        expect(options.isWorkflowModeWriteAllowed!('owned-session')).toBe(
          false,
        );
        resolveOwner.mockRestore();
        registry.primaryEntry.current!.guard.close();
        expect(options.isWorkflowModeWriteAllowed!('owned-session')).toBe(
          false,
        );
      } finally {
        createBridge.mockRestore();
      }
    },
  );

  function makeInjectedWorkspaceRuntime() {
    const bridge = fakeBridge();
    const fsFactory = {
      forRequest: vi.fn(() => ({ marker: 'registry-fs' })),
    } as unknown as WorkspaceFileSystemFactory;
    const clientMcpSenderRegistry = new ClientMcpSenderRegistry();
    return {
      workspaceId: 'ws-registry',
      workspaceCwd: '/work/registry-primary',
      sessionRuntimeBaseDir: path.join(
        serverTestEnvironmentRoot,
        'registry-runtime',
      ),
      primary: true,
      trusted: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: process.env,
      },
      bridge,
      workspaceService: {} as DaemonWorkspaceService,
      routeFileSystemFactory: fsFactory,
      clientMcpSenderRegistry,
    } satisfies WorkspaceRuntime;
  }

  it('parks a single-workspace registry on app.locals for the canonical primary workspace', async () => {
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const locals = app.locals as {
      boundWorkspace?: string;
      workspaceRegistry?: WorkspaceRegistry;
    };

    expect(locals.workspaceRegistry).toBeDefined();
    expect(locals.workspaceRegistry!.primary.workspaceCwd).toBe(
      locals.boundWorkspace,
    );
    expect(locals.workspaceRegistry!.primary.workspaceId).toMatch(
      /^[a-f0-9]{16}$/,
    );
    expect(locals.workspaceRegistry!.primary.primary).toBe(true);
    expect(locals.workspaceRegistry!.primary.trusted).toBe(false);
    expect(locals.workspaceRegistry!.primary.env).toEqual(
      expect.objectContaining({
        mode: 'parent-process',
        overlayKeys: [],
      }),
    );
    expect(locals.workspaceRegistry!.list()).toEqual([
      locals.workspaceRegistry!.primary,
    ]);

    const res = await request(app)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0')
      .expect(200);
    expect(res.body.workspaceCwd).toBe(
      locals.workspaceRegistry!.primary.workspaceCwd,
    );
  });

  it('parks a default WorkspaceFileSystemFactory on app.locals when none is injected', async () => {
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
    );
    const fsFactory = (
      app.locals as {
        fsFactory?: { forRequest: (ctx: { route: string }) => unknown };
      }
    ).fsFactory;
    expect(fsFactory).toBeDefined();
    expect(typeof fsFactory!.forRequest).toBe('function');
    // The factory is functional — it can build a per-request boundary.
    const fs = fsFactory!.forRequest({ route: 'TEST /op' });
    expect(fs).toBeDefined();
  });

  it('uses the injected fsFactory verbatim when supplied', async () => {
    const sentinel = { forRequest: vi.fn(() => ({ marker: 'injected' })) };
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { fsFactory: sentinel as any },
    );
    const locals = app.locals as {
      fsFactory?: unknown;
      workspaceRegistry?: WorkspaceRegistry;
    };
    expect(locals.fsFactory).toBe(sentinel);
    expect(locals.workspaceRegistry!.primary.routeFileSystemFactory).toBe(
      sentinel,
    );
  });

  it('threads production-style primary trust into the default runtime metadata', async () => {
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { primaryWorkspaceTrusted: true } as Parameters<typeof createServeApp>[2],
    );
    const locals = app.locals as { workspaceRegistry?: WorkspaceRegistry };

    expect(locals.workspaceRegistry!.primary.trusted).toBe(true);
  });

  it('threads primary runtime env metadata into the default registry runtime', async () => {
    const primaryRuntimeEnv = {
      mode: 'runtime-overlay',
      overlayKeys: ['OPENAI_API_KEY'],
      envFilePaths: [],
      effectiveEnv: { OPENAI_API_KEY: 'runtime-key' },
    } as const;
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/bound',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { primaryRuntimeEnv } as Parameters<typeof createServeApp>[2],
    );
    const locals = app.locals as { workspaceRegistry?: WorkspaceRegistry };

    expect(locals.workspaceRegistry!.primary.env).toBe(primaryRuntimeEnv);
  });

  it('uses an injected workspace registry as the primary runtime source', async () => {
    const runtime = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([runtime]);

    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: '/work/ignored',
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      { workspaceRegistry: registry } as Parameters<typeof createServeApp>[2],
    );
    const locals = app.locals as {
      boundWorkspace?: string;
      fsFactory?: unknown;
      workspaceRegistry?: WorkspaceRegistry;
    };

    expect(locals.workspaceRegistry).toBe(registry);
    expect(locals.boundWorkspace).toBe('/work/registry-primary');
    expect(locals.fsFactory).toBe(runtime.routeFileSystemFactory);

    const res = await request(app)
      .get('/capabilities')
      .set('Host', '127.0.0.1:0')
      .expect(200);
    expect(res.body.workspaceCwd).toBe('/work/registry-primary');
    expect(res.body.features).toContain('workspace_reload');
  });

  it('resolves the primary filesystem factory from the active hot-reload generation', () => {
    const first = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([first]);
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: first.workspaceCwd,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      {
        workspaceRegistry: registry,
        workspaceTrustHotReloadAvailable: true,
        getSessionBridges: () =>
          registry.listManaged().map((runtime) => runtime.bridge),
      } as Parameters<typeof createServeApp>[2],
    );
    const nextForRequest = vi.fn(() => ({ marker: 'next-fs' }));
    const next = {
      ...first,
      bridge: fakeBridge(),
      workspaceService: {} as DaemonWorkspaceService,
      routeFileSystemFactory: {
        forRequest: nextForRequest,
      } as unknown as WorkspaceFileSystemFactory,
    } satisfies WorkspaceRuntime;

    expect(registry.beginReplacement(registry.primaryEntry, 'policy-2')).toBe(
      true,
    );
    registry.activateReplacement(registry.primaryEntry, next, 'policy-2');
    const liveFactory = (
      app.locals as { fsFactory: WorkspaceFileSystemFactory }
    ).fsFactory;

    expect(liveFactory.forRequest({ route: 'TEST /next' })).toEqual({
      marker: 'next-fs',
    });
    expect(nextForRequest).toHaveBeenCalledOnce();
  });

  it('accepts matching runtime deps when a workspace registry is injected', async () => {
    const runtime = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([runtime]);

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          bridge: runtime.bridge,
          workspace: runtime.workspaceService,
          fsFactory: runtime.routeFileSystemFactory,
          clientMcpSenderRegistry: runtime.clientMcpSenderRegistry,
        } as Parameters<typeof createServeApp>[2],
      ),
    ).not.toThrow();
  });

  it('requires the Voice coordinator paired with runtime removal', async () => {
    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/bound',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRuntimeRemoval: {},
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(/workspaceRuntimeRemoval requires.*voiceCoordinator/);
  });

  it('requires a live bridge provider when runtime generations can change', async () => {
    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/bound',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceTrustHotReloadAvailable: true,
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(/requires deps\.getSessionBridges/);
  });

  it('uses the injected registry sender when client-MCP over WS is enabled', async () => {
    const runtime = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([runtime]);

    expect(() => {
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
          clientMcpOverWs: true,
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          bridge: runtime.bridge,
        } as Parameters<typeof createServeApp>[2],
      );
    }).not.toThrow();

    const provider = createClientMcpServerProvider(
      runtime.clientMcpSenderRegistry,
      runtime.bridge,
      'connA',
    );
    const sendSdkMcpMessage: Parameters<
      typeof provider.registerClientMcpServer
    >[1] = vi.fn(async (_serverName, message) => message);

    await expect(
      provider.registerClientMcpServer('chrome-tools', sendSdkMcpMessage),
    ).resolves.toEqual({ toolCount: 3 });

    expect(runtime.clientMcpSenderRegistry.serverNames()).toEqual([
      'chrome-tools',
    ]);
    expect(runtime.bridge.addRuntimeMcpServerCalls).toHaveLength(1);
    expect(runtime.bridge.addRuntimeMcpServerCalls[0]).toMatchObject({
      name: 'chrome-tools',
      originatorClientId: 'connA',
    });

    const payload = { jsonrpc: '2.0', id: 1, method: 'ping' } as const;
    const sender = runtime.clientMcpSenderRegistry.lookup('chrome-tools');
    expect(sender).toBeDefined();
    await expect(sender!(payload)).resolves.toEqual(payload);
    expect(sendSdkMcpMessage).toHaveBeenCalledWith('chrome-tools', payload);

    await provider.unregisterClientMcpServer('chrome-tools');
    expect(runtime.clientMcpSenderRegistry.serverNames()).toEqual([]);
    expect(runtime.bridge.removeRuntimeMcpServerCalls).toEqual([
      { name: 'chrome-tools', originatorClientId: 'connA' },
    ]);
  });

  it('rejects conflicting runtime deps when a workspace registry is injected', async () => {
    const runtime = makeInjectedWorkspaceRuntime();
    const registry = createWorkspaceRegistry([runtime]);

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          boundWorkspace: '/work/other',
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.boundWorkspace: .*registry primary cwd="\/work\/registry-primary".*workspaceId="ws-registry".*deps\.boundWorkspace="\/work\/other"/,
    );

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          bridge: fakeBridge(),
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.bridge: .*workspaceId="ws-registry".*deps\.bridge is a different object/,
    );

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          workspace: {} as DaemonWorkspaceService,
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.workspace: .*workspaceId="ws-registry".*deps\.workspace is a different object/,
    );

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          fsFactory: {
            forRequest: vi.fn(() => ({ marker: 'other-fs' })),
          } as unknown as WorkspaceFileSystemFactory,
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.fsFactory: .*workspaceId="ws-registry".*deps\.fsFactory is a different object/,
    );

    expect(() =>
      createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/work/ignored',
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          workspaceRegistry: registry,
          clientMcpSenderRegistry: {},
        } as Parameters<typeof createServeApp>[2],
      ),
    ).toThrow(
      /workspaceRegistry conflicts with deps\.clientMcpSenderRegistry: .*workspaceId="ws-registry".*deps\.clientMcpSenderRegistry is a different object/,
    );
  });

  it('passes custom ignore files through resolveBridgeFsFactory', async () => {
    const { resolveBridgeFsFactory } = await import('./server.js');
    const tmp = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-fs-ignore-'),
    );
    try {
      await fsp.writeFile(path.join(tmp, '.cursorignore'), 'secret.txt\n');
      await fsp.writeFile(path.join(tmp, '.agentignore'), 'agent.txt\n');
      await fsp.writeFile(path.join(tmp, 'secret.txt'), 'secret');
      await fsp.writeFile(path.join(tmp, 'agent.txt'), 'agent');

      const factory = resolveBridgeFsFactory({
        boundWorkspaces: [tmp],
        trusted: true,
        customIgnoreFiles: ['.cursorignore'],
      });
      const fs = factory.forRequest({ route: 'TEST /op' });
      const root = await fs.resolve('.', 'list');
      const entries = await fs.list(root, { includeIgnored: true });

      expect(
        entries.find((entry) => entry.name === 'secret.txt')?.ignored,
      ).toBe(true);
      expect(entries.find((entry) => entry.name === 'agent.txt')?.ignored).toBe(
        false,
      );
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('default fsFactory is built with trusted=false (writes refused)', async () => {
    const { isFsError } = await import('./fs/index.js');
    const os = await import('node:os');
    const tmp = await import('node:fs').then((m) =>
      m.promises.mkdtemp(path.join(os.tmpdir(), 'qwen-serve-default-trust-')),
    );
    try {
      const app = createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace: tmp,
        } as Parameters<typeof createServeApp>[0],
        () => 0,
      );
      type FsCtx = { route: string };
      type WfsLite = {
        resolve: (input: string, intent: 'write') => Promise<string>;
        writeText: (p: string, content: string) => Promise<void>;
      };
      const fsFactory = (
        app.locals as {
          fsFactory?: { forRequest: (ctx: FsCtx) => WfsLite };
        }
      ).fsFactory;
      expect(fsFactory).toBeDefined();
      const fs = fsFactory!.forRequest({ route: 'TEST /op' });
      // Resolve a write target inside the workspace; the resolve
      // succeeds but writeText must throw `untrusted_workspace` —
      // that's the safe-default behavior the strict-default factory
      // exists to enforce.
      const resolved = await fs.resolve('child.txt', 'write');
      const err = await fs.writeText(resolved, 'x').catch((e: unknown) => e);
      expect(isFsError(err)).toBe(true);
      expect((err as { kind: string }).kind).toBe('untrusted_workspace');
    } finally {
      await import('node:fs').then((m) =>
        m.promises.rm(tmp, { recursive: true, force: true }),
      );
    }
  });
});

describe('createServeApp host allowlist and auth middleware', () => {
  describe('host allowlist (loopback bind)', () => {
    it('rejects requests with an unrelated Host header', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', 'evil.example.com');
      expect(res.status).toBe(403);
    });

    it('accepts host.docker.internal so containers can reach the host daemon', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', `host.docker.internal:${baseOpts.port}`);
      expect(res.status).toBe(200);
    });

    it('accepts the exact IPv4 loopback address the daemon binds', async () => {
      const opts = { ...baseOpts, hostname: '127.0.0.2' };
      const app = createServeApp(opts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.2:${opts.port}`);
      expect(res.status).toBe(200);
    });

    it('rejects a different IPv4 loopback address than the daemon bind', async () => {
      const opts = { ...baseOpts, hostname: '127.0.0.2' };
      const app = createServeApp(opts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.3:${opts.port}`);
      expect(res.status).toBe(403);
    });

    it.each([
      [80, 200],
      [443, 200],
      [4170, 403],
    ])(
      'handles the port-less bound loopback Host on port %i with status %i',
      async (port, expectedStatus) => {
        const opts = { ...baseOpts, hostname: '127.0.0.2', port };
        const app = createServeApp(opts, () => port);
        const res = await request(app).get('/health').set('Host', '127.0.0.2');
        expect(res.status).toBe(expectedStatus);
      },
    );
  });

  describe('middleware order — auth runs before body parser', () => {
    it('rejects unauthorized POST without parsing the (possibly huge) body', async () => {
      // If auth ran AFTER body-parsing, an unauthenticated client could
      // force the daemon to JSON.parse a 10MB payload before the 401.
      // This test verifies the 401 fires regardless of body content
      // (no 413 / no parse error / no validation error).
      const bridge = fakeBridge();
      const tokenedOpts: ServeOptions = {
        ...baseOpts,
        token: 'real-secret',
      };
      const app = createServeApp(tokenedOpts, undefined, { bridge });
      const fakeBigBody = JSON.stringify({ filler: 'x'.repeat(100_000) });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('content-type', 'application/json')
        .send(fakeBigBody);
      expect(res.status).toBe(401);
      // Bridge must NOT have been touched — auth short-circuited.
      expect(bridge.calls).toHaveLength(0);
    });
  });

  describe('CORS / browser origin denial', () => {
    it('returns a deterministic 403 JSON when an Origin header is present', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Origin', 'https://evil.example.com');
      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        error: 'Request denied by CORS policy',
        code: 'cors_origin_denied',
      });
      expect(res.headers['vary']).toBe('Origin');
    });

    it('accepts requests with no Origin header (CLI/SDK clients)', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
    });

    it('also rejects POSTs with an Origin header', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Origin', 'https://evil.example.com')
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(403);
      // Bridge must NOT have been touched.
      expect(bridge.calls).toHaveLength(0);
    });
  });

  describe('bearer auth', () => {
    // Switched probe endpoint from `/health` to `/capabilities` for
    // these auth-rejection tests because per #3889 review A8dZT
    // `/health` is now intentionally registered BEFORE the bearer
    // middleware so liveness probes work without credentials.
    // `/capabilities` is the cheapest endpoint that still goes through
    // the auth chain.
    it('rejects missing Authorization header when token is set', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(401);
    });

    it('rejects wrong scheme', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Basic c2VjcmV0');
      expect(res.status).toBe(401);
    });

    it('rejects wrong token', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer wrong');
      expect(res.status).toBe(401);
    });

    it('ignores daemon cookies entirely now that fragment auth replaced them', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const cookieOnly = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Cookie', 'qwen-daemon-token=secret');
      expect(cookieOnly.status).toBe(401);

      const cookieWithWrongBearer = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Cookie', 'qwen-daemon-token=secret')
        .set('Authorization', 'Bearer wrong');
      expect(cookieWithWrongBearer.status).toBe(401);
    });

    it('accepts the right token', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
    });

    it('exempts /health from bearer auth so liveness probes work without credentials', async () => {
      // Per #3889 review A8dZT — the registration order in
      // `createServeApp` puts `/health` BEFORE `bearerAuth`, so a
      // probe with no credentials still gets 200 even when the daemon
      // was started with a token. CORS deny + Host allowlist still
      // apply to `/health` (registered before /health), so this is
      // not a way to bypass DNS rebinding or browser-origin
      // protection.
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });

    it('requires the listener-scoped credential for LAN health checks', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' });
      const server = createServer(app);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const port = (server.address() as AddressInfo).port;
      tagListener(server, {
        kind: 'local-control',
        authority: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
      });
      try {
        const res = await request(server)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${port}`);
        expect(res.status).toBe(401);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('gates /health behind bearer auth when --require-auth is set on loopback (#4175 PR 15)', async () => {
      // The whole point of `--require-auth` is to harden the
      // loopback default; the unauthenticated `/health` carve-out
      // would defeat that on shared dev hosts. Boot-time check in
      // `runQwenServe` guarantees a token whenever the flag is on,
      // so this 401 is reachable only under operator opt-in.
      const app = createServeApp({
        ...baseOpts,
        token: 'secret',
        requireAuth: true,
      });
      const noAuth = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(noAuth.status).toBe(401);
      const withAuth = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(withAuth.status).toBe(200);
      expect(withAuth.body).toEqual({ status: 'ok' });
    });
  });

  describe('assembled middleware boundaries', () => {
    it('mounts rate limiting after auth and exposes the limiter on app locals', async () => {
      expectFixtureIntervalsReleased();
      const app = createServeApp({
        ...baseOpts,
        token: 'secret',
        rateLimit: true,
        rateLimitRead: 1,
        rateLimitWindowMs: 60_000,
      });

      expect(getRateLimiter(app)).toBeDefined();

      const first = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(first.status).toBe(200);

      const limited = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(limited.status).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
      expect(limited.body).toMatchObject({ tier: 'read' });
    });

    it('logs auth rejections while keeping health probes excluded', async () => {
      const daemonLog = fakeDaemonLog();
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        daemonLog,
      });

      const health = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(health.status).toBe(200);
      expect(daemonLog.info).not.toHaveBeenCalled();
      expect(daemonLog.warn).not.toHaveBeenCalled();

      const rejected = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND });
      expect(rejected.status).toBe(401);
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({
          route: 'POST /session',
          status: 401,
        }),
      );
    });

    it('logs origin-wall and Host-gate rejects, not just auth rejects', async () => {
      // The access log mounts ahead of hostAllowlist and the CORS wall, so
      // their 403 short-circuits are recorded like every other reject; a
      // mount below either gate would silently drop the audit trail for
      // rebinding and cross-origin attempts.
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', hostname: '0.0.0.0' },
        undefined,
        { daemonLog },
      );

      const wall = await request(app)
        .post('/session')
        .set('Host', `192.168.1.2:${baseOpts.port}`)
        .set('Origin', 'http://evil.test')
        .set('Authorization', 'Bearer secret')
        .send({ cwd: WS_BOUND });
      expect(wall.status).toBe(403);
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({
          route: 'POST /session',
          status: 403,
        }),
      );

      // The primary Host gate is live on loopback binds (non-loopback binds
      // pass it through by design and rely on the bearer gate), so the
      // rebinding reject is pinned there.
      vi.mocked(daemonLog.warn).mockClear();
      const loopbackApp = createServeApp(
        { ...baseOpts, token: 'secret' },
        undefined,
        { daemonLog },
      );
      const rebinding = await request(loopbackApp)
        .get('/capabilities')
        .set('Host', `evil.test:${baseOpts.port}`);
      expect(rebinding.status).toBe(403);
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({
          route: 'GET /capabilities',
          status: 403,
        }),
      );
    });

    it('keeps operator lines logging through a wall-reject flood', async () => {
      // Wall rejects draw from a separate small budget, so a credential-less
      // host sustaining a reject flood can no longer starve the operator's
      // own lines behind the aggregate warning.
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', hostname: '0.0.0.0' },
        undefined,
        { daemonLog },
      );

      for (let i = 0; i < 100; i += 1) {
        const flood = await request(app)
          .post('/session')
          .set('Host', `192.168.1.2:${baseOpts.port}`)
          .set('Origin', 'http://evil.test')
          .send({ cwd: WS_BOUND });
        expect(flood.status).toBe(403);
      }
      const authed = await request(app)
        .get('/capabilities')
        .set('Host', `192.168.1.2:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(authed.status).toBe(200);
      expect(daemonLog.info).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({ route: 'GET /capabilities', status: 200 }),
        { accessLog: true },
      );
      // Wall rejects are still individually logged — from their own budget.
      expect(
        vi
          .mocked(daemonLog.warn)
          .mock.calls.some(
            ([message, ctx]) =>
              message === 'request completed' &&
              (ctx as { status?: number }).status === 403,
          ),
      ).toBe(true);
    });

    it('keeps operator lines logging through a null-origin flood', async () => {
      // Same flood shape through the `Origin: null` arm — sandboxed iframes
      // and cross-origin redirects send exactly this, so the marker must
      // cover it too.
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', hostname: '0.0.0.0' },
        undefined,
        { daemonLog },
      );

      for (let i = 0; i < 65; i += 1) {
        const flood = await request(app)
          .post('/session')
          .set('Host', `192.168.1.2:${baseOpts.port}`)
          .set('Origin', 'null')
          .send({ cwd: WS_BOUND });
        expect(flood.status).toBe(403);
      }
      const authed = await request(app)
        .get('/capabilities')
        .set('Host', `192.168.1.2:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(authed.status).toBe(200);
      expect(daemonLog.info).toHaveBeenCalledWith(
        'request completed',
        expect.objectContaining({ route: 'GET /capabilities', status: 200 }),
        { accessLog: true },
      );
      expect(
        vi
          .mocked(daemonLog.warn)
          .mock.calls.some(
            ([message, ctx]) =>
              message === 'request completed' &&
              (ctx as { status?: number }).status === 403,
          ),
      ).toBe(true);
    });
  });

  describe('payload-too-large handling (A-UsP)', () => {
    it('returns 413 JSON when the request body exceeds the 10 MB limit', async () => {
      // body-parser raises `{status: 413, type: 'entity.too.large'}`
      // when the body exceeds the configured limit. The Express
      // error middleware special-cases this to a structured 413
      // response instead of falling through to a misleading 500.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      // 11 MB of `x` characters > 10 MB body-parser limit
      const oversize = 'x'.repeat(11 * 1024 * 1024);
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ cwd: '/work', pad: oversize }));
      expect(res.status).toBe(413);
      expect(res.body).toEqual({ error: 'Request body too large (max 10 MB)' });
      // Body parser short-circuits before the route handler runs.
      expect(bridge.calls).toHaveLength(0);
    });
  });
});

/**
 * Wenshao review #4335 / 3272581557 — detectFromLoopback tests.
 */
describe('detectFromLoopback (#4335 / 3272581557)', () => {
  function fakeReq(addr: string | undefined): {
    socket?: { remoteAddress?: string | undefined };
  } {
    if (addr === undefined) return {};
    return { socket: { remoteAddress: addr } };
  }

  it.each([
    ['127.0.0.1', true],
    ['127.0.0.2', true],
    ['127.0.1.1', true],
    ['127.255.255.254', true],
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:127.0.0.2', true],
    ['10.0.0.1', false],
    ['192.168.1.1', false],
    ['1.2.3.4', false],
    ['::', false],
    ['fe80::1', false],
    ['127', false],
    ['', false],
  ])('detectFromLoopback(%s) === %s', (addr, expected) => {
    expect(detectFromLoopback(fakeReq(addr))).toBe(expected);
  });

  it('returns false for missing socket (fail-closed)', () => {
    expect(detectFromLoopback({})).toBe(false);
    expect(detectFromLoopback(fakeReq(undefined))).toBe(false);
  });

  it('does NOT consult X-Forwarded-For or any HTTP header (security)', () => {
    const reqWithForwardedHeader = {
      socket: { remoteAddress: '10.0.0.1' },
      get: (name: string) =>
        name === 'X-Forwarded-For' ? '127.0.0.1' : undefined,
    } as unknown as Parameters<typeof detectFromLoopback>[0];
    expect(detectFromLoopback(reqWithForwardedHeader)).toBe(false);
  });
});

describe('same-origin Origin-stripping middleware', () => {
  it('strips loopback Origin header matching daemon port', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    // A request with matching same-origin should pass CORS check
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://127.0.0.1:4170');
    // Should NOT be rejected by denyBrowserOriginCors (status != 403)
    expect(res.status).not.toBe(403);
  });

  it('does not strip non-loopback Origin', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://evil.com:4170');
    expect(res.status).toBe(403);
  });

  it('does not strip Origin with wrong port', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://127.0.0.1:9999');
    expect(res.status).toBe(403);
  });

  it('strips host.docker.internal Origin', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://host.docker.internal:4170');
    expect(res.status).not.toBe(403);
  });

  it('strips localhost Origin', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:4170');
    expect(res.status).not.toBe(403);
  });

  it('strips [::1] Origin', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://[::1]:4170');
    expect(res.status).not.toBe(403);
  });

  it('strips the exact IPv4 loopback Origin the daemon binds', async () => {
    const opts = { ...baseOpts, hostname: '127.0.0.2' };
    const app = createServeApp(opts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.2:${opts.port}`)
      .set('Origin', 'http://127.0.0.2:4170');
    expect(res.status).toBe(200);
  });

  it.each([
    { port: 80, authority: 'localhost', scheme: 'http', expectedStatus: 200 },
    { port: 80, authority: 'localhost', scheme: 'https', expectedStatus: 403 },
    {
      port: 80,
      authority: '127.0.0.2',
      scheme: 'http',
      expectedStatus: 200,
    },
    {
      port: 80,
      authority: '127.0.0.2',
      scheme: 'https',
      expectedStatus: 403,
    },
    { port: 443, authority: 'localhost', scheme: 'https', expectedStatus: 200 },
    { port: 443, authority: 'localhost', scheme: 'http', expectedStatus: 403 },
    {
      port: 443,
      authority: '127.0.0.2',
      scheme: 'https',
      expectedStatus: 200,
    },
    {
      port: 443,
      authority: '127.0.0.2',
      scheme: 'http',
      expectedStatus: 403,
    },
  ])(
    'handles port-less $scheme://$authority on port $port with status $expectedStatus',
    async ({ port, authority, scheme, expectedStatus }) => {
      const opts = { ...baseOpts, hostname: '127.0.0.2', port };
      const app = createServeApp(opts, () => port, {
        bridge: fakeBridge(),
      });
      const res = await request(app)
        .get('/health')
        .set('Host', authority)
        .set('Origin', `${scheme}://${authority}`);
      expect(res.status).toBe(expectedStatus);
    },
  );
});

describe('--allow-origin CORS allowlist (T2.4 #4514)', () => {
  // When `--allow-origin` is unset, today's denyBrowserOriginCors wall
  // stays installed and matched-Origin requests get 403. The existing
  // tests above already cover that path; this block exercises the
  // allowlist-installed path.
  const allowedOpts = {
    ...baseOpts,
    allowOrigins: ['http://localhost:3000', 'http://localhost:5173'],
  };

  it('matched origin gets 200 + CORS response headers (GET /health)', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:3000');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(
      'http://localhost:3000',
    );
    expect(res.headers['vary']).toBe('Origin');
    expect(res.headers['access-control-allow-methods']).toMatch(/POST/);
    expect(res.headers['access-control-allow-headers']).toMatch(
      /Authorization/,
    );
    expect(res.headers['access-control-max-age']).toBe('86400');
    expect(res.headers['access-control-expose-headers']).toBe(
      'Retry-After, ETag, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id, X-Qwen-Mux-Stream-Token, X-Request-Id, X-Trace-Id',
    );
  });

  it('grants a matched origin trusted-loopback strict-route authority', async () => {
    const bridge = fakeBridge();
    const persistDisabledTools = vi.fn(async () => {});
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge,
      persistDisabledTools,
    });
    const res = await request(app)
      .post('/workspace/tools/Bash/enable')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:3000')
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ toolName: 'Bash', enabled: false });
    expect(persistDisabledTools).toHaveBeenCalledOnce();
  });

  it('OPTIONS preflight returns 204 + CORS headers with no body', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .options('/session/foo/prompt')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(
      'http://localhost:5173',
    );
    expect(res.headers['access-control-allow-methods']).toMatch(/POST/);
    expect(res.headers['access-control-expose-headers']).toBe(
      'Retry-After, ETag, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id, X-Qwen-Mux-Stream-Token, X-Request-Id, X-Trace-Id',
    );
    expect(res.text).toBe('');
  });

  it('mismatched origin still gets 403 with the same error envelope as denyBrowserOriginCors', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'https://evil.example.com');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Request denied by CORS policy');
    expect(res.body.code).toBe('cors_origin_denied');
    // Echo the rejected origin so a simple cross-origin request can read
    // the constant pre-auth 403; no allowlist detail is exposed.
    expect(res.headers['access-control-allow-origin']).toBe(
      'https://evil.example.com',
    );
    expect(res.headers['vary']).toBe('Origin');
  });

  it('CLI/SDK callers with no Origin header pass through unchanged', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['vary']).toBeUndefined();
  });

  it('advertises `allow_origin` capability tag when configured', async () => {
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body.features).toContain('allow_origin');
  });

  it('does NOT advertise `allow_origin` when `--allow-origin` is unset (regression anchor for the conditional tag)', async () => {
    const app = createServeApp(baseOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body.features).not.toContain('allow_origin');
  });

  it('rejects embedded `*` allowlist without a token', () => {
    const wildOpts = { ...baseOpts, allowOrigins: ['*'] };
    expect(() =>
      createServeApp(wildOpts, () => 4170, {
        bridge: fakeBridge(),
      }),
    ).toThrow(/--allow-origin '\*'/);
  });

  it('rejects an embedded non-loopback HTTP(S) allowlist without a token', () => {
    const remoteOpts = {
      ...baseOpts,
      allowOrigins: ['https://app.example.com'],
    };
    expect(() =>
      createServeApp(remoteOpts, () => 4170, {
        bridge: fakeBridge(),
      }),
    ).toThrow(/Non-loopback HTTP\(S\).*code execution.*configure remote OAuth/);
  });

  it('rejects an embedded loopback port wildcard without a token', () => {
    const wildOpts = {
      ...baseOpts,
      allowOrigins: ['http://127.0.0.1:*'],
    };
    expect(() =>
      createServeApp(wildOpts, () => 4170, {
        bridge: fakeBridge(),
      }),
    ).toThrow(/loopback port wildcard/i);
  });

  it('serves an ephemeral loopback origin through the port wildcard', async () => {
    const app = createServeApp(
      {
        ...baseOpts,
        token: 'secret',
        allowOrigins: ['http://127.0.0.1:*'],
      },
      () => 4170,
      { bridge: fakeBridge() },
    );
    const res = await request(app)
      .options('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://127.0.0.1:54321')
      .set('Access-Control-Request-Method', 'GET');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(
      'http://127.0.0.1:54321',
    );
    const foreign = await request(app)
      .options('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:54321')
      .set('Access-Control-Request-Method', 'GET');
    expect(foreign.status).toBe(403);
  });

  it('preserves tokenless browser-extension origins for local automation', async () => {
    const extensionOrigin =
      'chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk';
    const app = createServeApp(
      { ...baseOpts, allowOrigins: [extensionOrigin] },
      () => 4170,
      { bridge: fakeBridge() },
    );
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', extensionOrigin);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(extensionOrigin);
  });

  it('`*` pattern with a token admits any cross-origin request', async () => {
    const wildOpts = { ...baseOpts, token: 'secret', allowOrigins: ['*'] };
    const app = createServeApp(wildOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'https://anywhere.example.com');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(
      'https://anywhere.example.com',
    );
  });

  it('loopback self-origin shim still works when `--allow-origin` is set (loopback strip runs first)', async () => {
    // Regression anchor: the loopback-self-origin shim that strips the
    // Origin header for matching addresses must continue working even
    // when the new allowlist middleware is installed. Without this,
    // browsers hitting the daemon's own port from the same port would
    // need to be explicitly added to `--allow-origin` despite being a
    // same-origin hit.
    const app = createServeApp(allowedOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const res = await request(app)
      .get('/health')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', `http://127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    // Origin was stripped by the shim before reaching CORS, so no
    // CORS response headers are set.
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('empty allowOrigins array behaves identically to undefined (install path unchanged)', async () => {
    // Regression anchor for the `opts.allowOrigins && opts.allowOrigins.length > 0`
    // gate. An empty array must NOT install the allowlist middleware —
    // otherwise an embedded caller that passes `allowOrigins: []` would
    // silently leave the daemon with no Origin protection.
    const emptyOpts = { ...baseOpts, allowOrigins: [] };
    const app = createServeApp(emptyOpts, () => 4170, {
      bridge: fakeBridge(),
    });
    const cap = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(cap.body.features).not.toContain('allow_origin');
    const blocked = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('Origin', 'http://localhost:3000');
    expect(blocked.status).toBe(403);
  });
});

describe('sendPermissionVoteError branches', () => {
  it('403 permission_forbidden when bridge throws PermissionForbiddenError', async () => {
    const bridge = fakeBridge({
      respondImpl: () => {
        throw new PermissionForbiddenError(
          'req-1',
          'session-A',
          'designated_mismatch',
        );
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/permission/req-1')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ outcome: { outcome: 'selected', optionId: 'opt-1' } });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      code: 'permission_forbidden',
      requestId: 'req-1',
      sessionId: 'session-A',
      reason: 'designated_mismatch',
    });
  });

  it('501 permission_policy_not_implemented when bridge throws PermissionPolicyNotImplementedError', async () => {
    const bridge = fakeBridge({
      respondImpl: () => {
        throw new PermissionPolicyNotImplementedError('consensus');
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/permission/req-1')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ outcome: { outcome: 'selected', optionId: 'opt-1' } });
    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({
      code: 'permission_policy_not_implemented',
      policy: 'consensus',
    });
  });

  it('500 cancel_sentinel_collision when bridge throws CancelSentinelCollisionError', async () => {
    const bridge = fakeBridge({
      respondImpl: () => {
        throw new CancelSentinelCollisionError('req-1', '__cancel__');
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/permission/req-1')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ outcome: { outcome: 'selected', optionId: 'opt-1' } });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      code: 'cancel_sentinel_collision',
      requestId: 'req-1',
      sentinel: '__cancel__',
    });
  });
});

describe('GET /capabilities — policy.permission', () => {
  it('includes policy.permission in capabilities response', async () => {
    const app = createServeApp(baseOpts);
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('policy');
    expect(res.body.policy).toHaveProperty('permission');
  });
});

describe('T2.9 serve-side errorKind taxonomy (issue #4514)', () => {
  it('publishes the new error kinds in SERVE_ERROR_KINDS', async () => {
    // Lock the serve-side taxonomy contains both T2.9 kinds. The
    // mirrored SDK assertion lives in
    // `packages/sdk-typescript/test/unit/daemon-public-surface.test.ts`
    // (different package, no cross-package import). Together they
    // guarantee a PR adding a kind on one side without the other
    // fails CI.
    const { SERVE_ERROR_KINDS } = await import('@qwen-code/acp-bridge/status');
    expect(SERVE_ERROR_KINDS).toContain('prompt_deadline_exceeded');
    expect(SERVE_ERROR_KINDS).toContain('writer_idle_timeout');
  });
});

describe('sendBridgeError daemonLog routing', () => {
  it('maps workspace drain admission failures to 503', async () => {
    const bridge = fakeBridge({
      spawnImpl: async () => {
        throw new WorkspaceDrainingError('/work/a');
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });

    const res = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ cwd: '/work/a' });

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({
      code: 'workspace_draining',
      workspaceCwd: '/work/a',
    });
  });

  it('routes 5xx errors through daemonLog when provided', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'daemon-log-'));
    const stderrLines: string[] = [];
    const { initDaemonLogger } = await import('./daemon-logger.js');
    const daemonLog = await initDaemonLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (line: string) => stderrLines.push(line),
    });
    try {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new Error('daemon-log-test-boom');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('daemon-log-test-boom');
      await daemonLog.flush();
      // Verify the daemon log file contains the structured error
      const logPath = daemonLog.getLogPath();
      const logContent = await fsp.readFile(logPath, 'utf8');
      expect(logContent).toContain('[ERROR]');
      expect(logContent).toContain('[DAEMON]');
      expect(logContent).toContain('daemon-log-test-boom');
      expect(logContent).toContain('route=POST /session');
      // Verify stderr also received the line (tee behavior)
      expect(stderrLines.some((l) => l.includes('daemon-log-test-boom'))).toBe(
        true,
      );
    } finally {
      await daemonLog.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('falls back to writeStderrLine when daemonLog is not provided', async () => {
    const bridge = fakeBridge({
      spawnImpl: async () => {
        throw new Error('legacy-stderr-test-boom');
      },
    });
    // No daemonLog in deps → legacy path
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ cwd: '/work/a' });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('legacy-stderr-test-boom');
  });
});
