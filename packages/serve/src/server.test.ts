/**
 * @license
 * Copyright 2026 Qwen Team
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
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { createServeApp as createServeAppImpl } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import { updateCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { getRateLimiter } from './rate-limit.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import { DeviceFlowRegistry } from './auth/device-flow.js';
import { WorkspaceVoiceCoordinator } from './voice/workspace-voice-coordinator.js';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import type { IdleAcpReclaimer } from './idle-acp-reclamation.js';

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
