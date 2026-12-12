/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeDaemonStatusSnapshot,
} from './acp-session-bridge.js';
import { DeviceFlowRegistry } from './auth/device-flow.js';
import {
  buildDaemonStatusResponse,
  type BuildDaemonStatusOptions,
} from './daemon-status.js';
import type { DaemonWorkspaceService } from './workspace-service/index.js';

const BASE_WORKSPACE = '/work/status';

const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

function makeOptions(
  bridgeSnapshot: BridgeDaemonStatusSnapshot = BASE_BRIDGE_SNAPSHOT,
): BuildDaemonStatusOptions {
  const registry = new DeviceFlowRegistry({
    events: { publish: () => {} },
    resolveProvider: () => undefined,
    scheduleInterval: () => ({ unref() {} }) as unknown as NodeJS.Timeout,
    clearScheduledInterval: () => {},
  });
  const bridge = {
    getDaemonStatusSnapshot: () => bridgeSnapshot,
    activePromptCount: 0,
    lastActivityAt: null,
  } as unknown as AcpSessionBridge;
  return {
    opts: { hostname: '127.0.0.1', port: 4170, mode: 'http-bridge' },
    boundWorkspace: BASE_WORKSPACE,
    bridge,
    workspace: {} as unknown as DaemonWorkspaceService,
    qwenCodeVersion: 'test',
    getRestSseActive: () => 0,
    getStreamOccupancy: () => ({
      total: 0,
      bySurface: {
        restEvents: 0,
        agentEvents: 0,
        generation: 0,
        artifactLibrary: 0,
        hostedEvents: 0,
        sessionSearch: 0,
        acpSse: 0,
        acpWs: 0,
        daemonLink: 0,
      },
      byListener: { primary: 0, 'local-control': 0, 'remote-access': 0 },
    }),
    features: ['health', 'daemon_status'],
    protocolVersions: { current: 'v1', supported: ['v1'] },
    supportedDeviceFlowProviders: ['qwen-oauth'],
    deviceFlowRegistry: registry,
    sessionShellCommandEnabled: false,
  };
}

describe('buildDaemonStatusResponse ACP channel quarantine', () => {
  it('surfaces quarantined ACP channels in runtime.channel and issues with severity matching exit verification', async () => {
    const startedAt = Date.parse('2026-12-11T10:00:00.000Z');
    const drainDeadlineAt = startedAt + 300_000;
    const draining = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        ...BASE_BRIDGE_SNAPSHOT,
        quarantinedChannels: [
          {
            channelId: 'chan-1',
            reason: 'restore_settlement_overdue',
            startedAt,
            drainDeadlineAt,
            exitUnverified: false,
          },
        ],
      }),
    );

    expect(draining.status).toBe('warning');
    expect(draining.issues).toEqual([
      expect.objectContaining({
        code: 'acp_channel_quarantined',
        severity: 'warning',
        message: expect.stringContaining('restore_settlement_overdue'),
      }),
    ]);
    expect(draining.runtime.channel).toEqual({
      live: true,
      quarantinedCount: 1,
      quarantined: [
        {
          workspaceCwd: BASE_WORKSPACE,
          channelId: 'chan-1',
          reason: 'restore_settlement_overdue',
          startedAt: '2026-12-11T10:00:00.000Z',
          drainDeadlineAt: '2026-12-11T10:05:00.000Z',
          exitUnverified: false,
        },
      ],
    });

    const unverified = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        ...BASE_BRIDGE_SNAPSHOT,
        quarantinedChannels: [
          {
            channelId: 'chan-1',
            reason: 'channel_exit_unverified',
            startedAt,
            drainDeadlineAt: null,
            exitUnverified: true,
          },
        ],
      }),
    );

    expect(unverified.status).toBe('error');
    expect(unverified.issues).toEqual([
      expect.objectContaining({
        code: 'acp_channel_quarantined',
        severity: 'error',
        message: expect.stringContaining('operator action is required'),
      }),
    ]);
    expect(unverified.runtime.channel.quarantined?.[0]).toMatchObject({
      reason: 'channel_exit_unverified',
      drainDeadlineAt: null,
      exitUnverified: true,
    });

    const recovered = await buildDaemonStatusResponse('summary', makeOptions());
    expect(recovered.status).toBe('ok');
    expect(recovered.issues).toEqual([]);
    expect(recovered.runtime.channel).toEqual({ live: true });
  });

  it('hides internal runtime paths and counts distinct internal runtimes for quarantined channels', async () => {
    const internalA = '/tmp/internal-runtime-a';
    const internalB = '/tmp/internal-runtime-b';
    const base = makeOptions();
    const internalRuntime = (id: string, cwd: string, channelId: string) => ({
      workspaceId: id,
      workspaceCwd: cwd,
      primary: false,
      trusted: true,
      provenance: 'live-conversation' as const,
      bridge: {
        ...base.bridge,
        getDaemonStatusSnapshot: () => ({
          ...BASE_BRIDGE_SNAPSHOT,
          quarantinedChannels: [
            {
              channelId,
              reason: 'restore_settlement_overdue' as const,
              startedAt: Date.parse('2026-12-11T10:00:00.000Z'),
              drainDeadlineAt: Date.parse('2026-12-11T10:05:00.000Z'),
              exitUnverified: false,
            },
          ],
        }),
      },
    });
    const runtimes = [
      {
        workspaceId: 'primary',
        workspaceCwd: BASE_WORKSPACE,
        primary: true,
        trusted: true,
        bridge: base.bridge,
      },
      internalRuntime('int-a', internalA, 'chan-a'),
      internalRuntime('int-b', internalB, 'chan-b'),
    ];
    const response = await buildDaemonStatusResponse('summary', {
      ...base,
      workspaceRegistry: {
        list: () => [runtimes[0]!],
        listAll: () => runtimes,
        listManaged: () => runtimes,
        listEntries: () => [],
        listAllEntries: () => [],
      } as unknown as BuildDaemonStatusOptions['workspaceRegistry'],
    });

    expect(response.status).toBe('warning');
    expect(JSON.stringify(response)).not.toContain(internalA);
    expect(JSON.stringify(response)).not.toContain(internalB);
    expect(response.runtime.channel.quarantinedCount).toBe(2);
    expect(response.runtime.channel.quarantined).toEqual([
      expect.objectContaining({ internal: true, channelId: 'chan-a' }),
      expect.objectContaining({ internal: true, channelId: 'chan-b' }),
    ]);
    expect(response.issues).toEqual([
      expect.objectContaining({
        code: 'acp_channel_quarantined',
        severity: 'warning',
        message: expect.stringContaining(
          '2 ACP channel(s) across 2 workspace(s)',
        ),
      }),
    ]);
  });

  it('surfaces quarantined channels on draining or transitioning managed runtimes absent from listAll()', async () => {
    const base = makeOptions();
    let primarySnapshotCalls = 0;
    const primaryBridge = {
      ...base.bridge,
      getDaemonStatusSnapshot: () => {
        primarySnapshotCalls++;
        return BASE_BRIDGE_SNAPSHOT;
      },
    } as unknown as AcpSessionBridge;
    const drainingBridge = {
      ...base.bridge,
      getQuarantinedChannels: () => [
        {
          channelId: 'chan-draining',
          reason: 'channel_exit_unverified' as const,
          startedAt: Date.parse('2026-12-11T10:00:00.000Z'),
          drainDeadlineAt: null,
          exitUnverified: true,
          executionEngine: 'managed' as const,
        },
      ],
    } as unknown as AcpSessionBridge;
    const primaryRuntime = {
      workspaceId: 'primary',
      workspaceCwd: BASE_WORKSPACE,
      primary: true,
      trusted: true,
      bridge: primaryBridge,
    };
    const drainingRuntime = {
      workspaceId: 'ws-draining',
      workspaceCwd: '/work/draining',
      primary: false,
      trusted: true,
      bridge: drainingBridge,
    };

    const response = await buildDaemonStatusResponse('summary', {
      ...base,
      bridge: primaryBridge,
      workspaceRegistry: {
        list: () => [primaryRuntime],
        listAll: () => [primaryRuntime],
        listManaged: () => [primaryRuntime, drainingRuntime],
        listEntries: () => [],
        listAllEntries: () => [],
      } as unknown as BuildDaemonStatusOptions['workspaceRegistry'],
    });

    expect(primarySnapshotCalls).toBe(1);
    expect(response.status).toBe('error');
    expect(response.runtime.channel).toEqual({
      live: true,
      quarantinedCount: 1,
      quarantined: [
        {
          workspaceCwd: '/work/draining',
          channelId: 'chan-draining',
          reason: 'channel_exit_unverified',
          startedAt: '2026-12-11T10:00:00.000Z',
          drainDeadlineAt: null,
          exitUnverified: true,
          executionEngine: 'managed',
        },
      ],
    });
    expect(response.issues).toEqual([
      expect.objectContaining({
        code: 'acp_channel_quarantined',
        severity: 'error',
        message: expect.stringContaining('/work/draining'),
      }),
    ]);
  });

  it('redacts a single internal runtime path in issue messages and aggregates multiple channels on one workspace with deduplicated reasons', async () => {
    const base = makeOptions();
    const internalPath = '/tmp/internal-single-secret';
    const singleInternalRuntime = {
      workspaceId: 'int-only',
      workspaceCwd: internalPath,
      primary: false,
      trusted: true,
      provenance: 'live-conversation' as const,
      bridge: {
        ...base.bridge,
        getDaemonStatusSnapshot: () => ({
          ...BASE_BRIDGE_SNAPSHOT,
          quarantinedChannels: [
            {
              channelId: 'chan-int',
              reason: 'restore_settlement_overdue' as const,
              startedAt: Date.parse('2026-12-11T10:00:00.000Z'),
              drainDeadlineAt: Date.parse('2026-12-11T10:05:00.000Z'),
              exitUnverified: false,
            },
          ],
        }),
      },
    };
    const primaryRuntime = {
      workspaceId: 'primary',
      workspaceCwd: BASE_WORKSPACE,
      primary: true,
      trusted: true,
      bridge: base.bridge,
    };
    const singleInternalRes = await buildDaemonStatusResponse('summary', {
      ...base,
      workspaceRegistry: {
        list: () => [primaryRuntime],
        listAll: () => [primaryRuntime, singleInternalRuntime],
        listManaged: () => [primaryRuntime, singleInternalRuntime],
        listEntries: () => [],
        listAllEntries: () => [],
      } as unknown as BuildDaemonStatusOptions['workspaceRegistry'],
    });

    expect(JSON.stringify(singleInternalRes)).not.toContain(internalPath);
    expect(singleInternalRes.issues).toEqual([
      expect.objectContaining({
        code: 'acp_channel_quarantined',
        severity: 'warning',
        message: expect.stringContaining('for an internal runtime'),
      }),
    ]);

    const pairedTwoChannels = await buildDaemonStatusResponse(
      'summary',
      makeOptions({
        ...BASE_BRIDGE_SNAPSHOT,
        quarantinedChannels: [
          {
            channelId: 'chan-legacy',
            reason: 'restore_settlement_overdue',
            startedAt: Date.parse('2026-12-11T10:00:00.000Z'),
            drainDeadlineAt: Date.parse('2026-12-11T10:05:00.000Z'),
            exitUnverified: false,
            executionEngine: 'legacy',
          },
          {
            channelId: 'chan-managed',
            reason: 'channel_exit_unverified',
            startedAt: Date.parse('2026-12-11T10:00:00.000Z'),
            drainDeadlineAt: null,
            exitUnverified: true,
            executionEngine: 'managed',
          },
          {
            channelId: 'chan-legacy-dup',
            reason: 'restore_settlement_overdue',
            startedAt: Date.parse('2026-12-11T10:01:00.000Z'),
            drainDeadlineAt: Date.parse('2026-12-11T10:06:00.000Z'),
            exitUnverified: false,
            executionEngine: 'legacy',
          },
        ],
      }),
    );

    expect(pairedTwoChannels.status).toBe('error');
    expect(pairedTwoChannels.runtime.channel.quarantinedCount).toBe(3);
    expect(
      pairedTwoChannels.runtime.channel.quarantined?.map(
        (c) => c.executionEngine,
      ),
    ).toEqual(['legacy', 'managed', 'legacy']);
    expect(pairedTwoChannels.issues).toEqual([
      {
        code: 'acp_channel_quarantined',
        severity: 'error',
        message:
          '3 ACP channel(s) across 1 workspace(s) are quarantined (restore_settlement_overdue, channel_exit_unverified) with unverified process exit; operator action is required.',
      },
    ]);
  });
});
