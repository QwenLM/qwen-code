/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { buildDaemonStatusResponse } from './daemon-status.js';
import { createIdleAcpReclaimer } from './idle-acp-reclamation.js';
import { runQwenServe } from './run-qwen-serve.js';

beforeAll(async () => {
  await runQwenServe({
    mode: 'http-bridge',
    port: 0,
    hostname: '127.0.0.1',
    workspace: '/tmp',
    maxSessionsPerChild: -1,
  }).catch(() => undefined);
}, 30_000);
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import type { DeviceFlowRegistry } from './auth/device-flow.js';

function makeBridgeStub(
  overrides: Partial<AcpSessionBridge> & {
    liveChannelCount?: number;
    maxSessionsPerChild?: number | null;
  } = {},
): AcpSessionBridge {
  const liveCount = overrides.liveChannelCount ?? 1;
  return {
    getDaemonStatusSnapshot: () => ({
      limits: {
        maxSessions: 32,
        maxPendingPromptsPerSession: 5,
        eventRingSize: 8_000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        compactedReplayMaxBytes: 4 * 1024 * 1024,
        maxJournalEvents: 10_000,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowth: null,
        channelIdleTimeoutMs: 0,
        sessionIdleTimeoutMs: 1_800_000,
        sessionPromptSettledCloseGraceMs: 90_000,
        maxSessionsPerChild:
          overrides.maxSessionsPerChild === undefined
            ? 8
            : overrides.maxSessionsPerChild,
      },
      sessionCount: 0,
      pendingPermissionCount: 0,
      channelLive: liveCount > 0,
      liveChannelCount: liveCount,
      permissionPolicy: 'first-responder',
      sessions: [],
    }),
    isChannelLive: () => liveCount > 0,
    liveChannelCount: liveCount,
    getChildResourceSnapshot: () => ({
      rssBytes: liveCount * 200 * 1024 * 1024,
      cpuPercent: 10,
      ageMs: 100,
      children: liveCount,
      heapReported: 0,
    }),
    getWorkspaceToolsStatus: vi.fn(async () => ({
      v: 1,
      workspaceCwd: '/ws/primary',
      tools: [],
      errors: [],
    })),
    ...overrides,
  } as unknown as AcpSessionBridge;
}

describe('serve layer ACP child session sharding integration', () => {
  it('reports multi-shard counts in runtime.memory.activeAcpChildren, full.acpMounts, and limits.maxSessionsPerChild', async () => {
    const primaryBridge = makeBridgeStub({
      liveChannelCount: 3,
      maxSessionsPerChild: 8,
    });
    const secondaryBridge = makeBridgeStub({
      liveChannelCount: 2,
      maxSessionsPerChild: 8,
    });
    const primaryRuntime = {
      workspaceId: 'ws-primary',
      workspaceCwd: '/ws/primary',
      primary: true,
      trusted: true,
      bridge: primaryBridge,
    } as unknown as WorkspaceRuntime;
    const secondaryRuntime = {
      workspaceId: 'ws-secondary',
      workspaceCwd: '/ws/secondary',
      primary: false,
      trusted: true,
      bridge: secondaryBridge,
    } as unknown as WorkspaceRuntime;

    const workspaceRegistry = {
      list: () => [primaryRuntime, secondaryRuntime],
      listAll: () => [primaryRuntime, secondaryRuntime],
      listManaged: () => [primaryRuntime, secondaryRuntime],
      listEntries: () => [
        { workspaceId: 'ws-primary' },
        { workspaceId: 'ws-secondary' },
      ],
      listAllEntries: () => [
        { workspaceId: 'ws-primary' },
        { workspaceId: 'ws-secondary' },
      ],
    } as unknown as WorkspaceRegistry;

    const workspaceService = {
      getWorkspaceMcpStatus: vi.fn(async () => ({ servers: [] })),
      getWorkspaceSkillsStatus: vi.fn(async () => ({ skills: [] })),
      getWorkspaceProvidersStatus: vi.fn(async () => ({ providers: [] })),
      getWorkspaceEnvStatus: vi.fn(async () => ({ entries: [] })),
      getWorkspacePreflightStatus: vi.fn(async () => ({ checks: [] })),
      getWorkspaceHooksStatus: vi.fn(async () => ({ hooks: [] })),
      getWorkspaceExtensionsStatus: vi.fn(async () => ({ extensions: [] })),
    } as unknown as DaemonWorkspaceService;

    const deviceFlowRegistry = {
      listPending: () => [],
    } as unknown as DeviceFlowRegistry;

    const status = await buildDaemonStatusResponse('full', {
      boundWorkspace: '/ws/primary',
      bridge: primaryBridge,
      workspace: workspaceService,
      workspaceRegistry,
      deviceFlowRegistry,
      supportedDeviceFlowProviders: [],
      sessionShellCommandEnabled: false,
      opts: {
        mode: 'http-bridge',
        hostname: '127.0.0.1',
        port: 4170,
        daemonMemoryBudget: resolveDaemonMemoryBudget({
          availableMemoryMb: 16_384,
        }),
      },
      protocolVersions: { current: 'v1', supported: ['v1'] },
      features: ['daemon_status'],
      getRestSseActive: () => 0,
      getStreamOccupancy: () => ({
        total: 0,
        bySurface: {
          restEvents: 0,
          agentEvents: 0,
          generation: 0,
          artifactLibrary: 0,
          hostedEvents: 0,
          acpSse: 0,
          acpWs: 0,
          daemonLink: 0,
          sessionSearch: 0,
        },
        byListener: { primary: 0, 'local-control': 0, 'remote-access': 0 },
      }),
      acpHandle: {
        registry: {
          getSnapshot: () => ({
            connectionCap: 64,
            connectionCount: 2,
            connectionStreams: 2,
            sessionStreams: 2,
            sseStreams: 0,
            wsStreams: 2,
            pendingClientRequests: 0,
            bufferedConnectionFrames: 0,
            bufferedSessionFrames: 0,
            preAttachOwnedFrames: 0,
            preAttachOwnedBytes: 0,
            preAttachGuardFailures: 0,
            connections: [],
          }),
        },
        getSnapshot: () => ({
          connectionCount: 2,
          connectionStreams: 2,
          sessionStreams: 2,
          sseStreams: 0,
          wsStreams: 2,
          pendingClientRequests: 0,
          bufferedConnectionFrames: 0,
          bufferedSessionFrames: 0,
          pendingDeliveryFrames: 0,
          preAttach: {
            pendingDeliveryFrames: 0,
            usedFrames: 0,
            usedBytes: 0,
            highWaterFrames: 0,
            highWaterBytes: 0,
            guardFailures: 0,
          },
          mounts: [
            {
              workspaceId: null,
              primary: true,
              connectionCount: 1,
              wsStreams: 1,
              preAttachGuardFailures: 0,
            },
            {
              workspaceId: 'ws-secondary',
              primary: false,
              connectionCount: 1,
              wsStreams: 1,
              preAttachGuardFailures: 0,
            },
          ],
          connections: [],
        }),
      } as unknown as Parameters<
        typeof buildDaemonStatusResponse
      >[1]['acpHandle'],
    });

    expect(status.limits.maxSessionsPerChild).toBe(8);
    expect(status.runtime.memory?.activeAcpChildren).toBe(5);
    expect(status.runtime.memory?.children.sampled).toBe(5);
    expect(status.full?.acpMounts).toEqual([
      expect.objectContaining({
        workspaceId: null,
        primary: true,
        activeAcpChildren: 3,
      }),
      expect.objectContaining({
        workspaceId: 'ws-secondary',
        primary: false,
        activeAcpChildren: 2,
      }),
    ]);
  });

  it('reclaims a requester workspace idle overflow shard when no sibling workspace is idle', async () => {
    const processes = new ProcessRegistry();
    const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 2_048 });
    const policy = createChildHeapPolicy({ budget, mode: 'admit' });
    const limit = policy.snapshot().maxConcurrentChildren!;
    const reservations = Array.from({ length: limit }, () =>
      processes.reserve(),
    );
    try {
      const reclaimIdleChannel = vi.fn(async () => true);
      const idleCandidate = {
        channelId: 'overflow-shard-2',
        runtimeEpoch: 2,
        lastUsedAt: 100,
      };
      const requesterBridge = makeBridgeStub({
        liveChannelCount: 2,
        getIdleChannelCandidate: () => idleCandidate,
        reclaimIdleChannel,
      });
      const requesterRuntime = {
        workspaceId: 'ws-primary',
        workspaceCwd: '/ws/primary',
        primary: true,
        trusted: true,
        bridge: requesterBridge,
      } as unknown as WorkspaceRuntime;

      const registry = {
        listManaged: () => [requesterRuntime],
        getEntryByWorkspaceId: (id: string) =>
          id === 'ws-primary'
            ? {
                state: 'active',
                current: {
                  runtime: requesterRuntime,
                  guard: { closed: false },
                },
              }
            : undefined,
      } as unknown as WorkspaceRegistry;

      const reclaimer = createIdleAcpReclaimer({
        registry,
        processes,
        policy,
        ownsBridge: () => true,
        getActivity: () => ({
          sessions: 1,
          activePrompts: 0,
          pendingSessionStarts: 0,
          channelWorkers: 0,
          acpConnections: 0,
          memoryTasks: 0,
          scheduledTasks: 0,
          voiceSessions: 0,
          workspaceRuntime: 0,
        }),
      });

      await reclaimer('ws-primary');
      expect(reclaimIdleChannel).toHaveBeenCalledWith(idleCandidate, undefined);
    } finally {
      reservations.forEach((r) => r.cancel());
    }
  });

  it('reclaims a busy sibling workspace idle overflow shard for another workspace when global cap is reached', async () => {
    const processes = new ProcessRegistry();
    const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 2_048 });
    const policy = createChildHeapPolicy({ budget, mode: 'admit' });
    const limit = policy.snapshot().maxConcurrentChildren!;
    const reservations = Array.from({ length: limit }, () =>
      processes.reserve(),
    );
    try {
      const reclaimIdleChannel = vi.fn(async () => true);
      const siblingIdleShard = {
        channelId: 'sibling-overflow-2',
        runtimeEpoch: 3,
        lastUsedAt: 50,
      };
      const busySiblingBridge = makeBridgeStub({
        liveChannelCount: 2,
        getIdleChannelCandidate: () => siblingIdleShard,
        reclaimIdleChannel,
      });
      const requesterBridge = makeBridgeStub({ liveChannelCount: 0 });
      const siblingRuntime = {
        workspaceId: 'ws-busy-sibling',
        workspaceCwd: '/ws/sibling',
        primary: true,
        trusted: true,
        bridge: busySiblingBridge,
      } as unknown as WorkspaceRuntime;
      const requesterRuntime = {
        workspaceId: 'ws-requester',
        workspaceCwd: '/ws/requester',
        primary: false,
        trusted: true,
        bridge: requesterBridge,
      } as unknown as WorkspaceRuntime;

      const registry = {
        listManaged: () => [siblingRuntime, requesterRuntime],
        getEntryByWorkspaceId: (id: string) => {
          const rt =
            id === 'ws-busy-sibling'
              ? siblingRuntime
              : id === 'ws-requester'
                ? requesterRuntime
                : undefined;
          return rt
            ? {
                state: 'active',
                current: { runtime: rt, guard: { closed: false } },
              }
            : undefined;
        },
      } as unknown as WorkspaceRegistry;

      const reclaimer = createIdleAcpReclaimer({
        registry,
        processes,
        policy,
        ownsBridge: () => true,
        getActivity: (rt) => ({
          sessions: rt.workspaceId === 'ws-busy-sibling' ? 2 : 0,
          activePrompts: 0,
          pendingSessionStarts: 0,
          channelWorkers: 0,
          acpConnections: 0,
          memoryTasks: 0,
          scheduledTasks: 0,
          voiceSessions: 0,
          workspaceRuntime: 0,
        }),
      });

      await reclaimer('ws-requester');
      expect(reclaimIdleChannel).toHaveBeenCalledWith(
        siblingIdleShard,
        undefined,
      );
    } finally {
      reservations.forEach((r) => r.cancel());
    }
  });

  it('rejects invalid maxSessionsPerChild fail-closed at runQwenServe boot using the shared bridge resolver', async () => {
    for (const invalid of [-1, 1.5, Number.NaN]) {
      await expect(
        runQwenServe({
          mode: 'http-bridge',
          port: 0,
          hostname: '127.0.0.1',
          workspace: '/tmp',
          maxSessionsPerChild: invalid,
        }),
      ).rejects.toThrow(
        /Invalid maxSessionsPerChild: .*Must be a positive integer, 0, or Infinity\./,
      );
    }
  });
});
