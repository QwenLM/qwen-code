/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  createSingleWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createHealthRoutes } from './health.js';

function makeRuntime(): WorkspaceRuntime {
  return {
    workspaceId: 'ws-primary',
    workspaceCwd: '/work/primary',
    primary: true,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: {},
    workspaceService: {},
    routeFileSystemFactory: {},
    clientMcpSenderRegistry: {},
  } as unknown as WorkspaceRuntime;
}

function makeApp(workspaceRegistry: WorkspaceRegistry) {
  const app = express();
  const { register } = createHealthRoutes({
    opts: { hostname: '127.0.0.1', requireAuth: false },
    workspaceRegistry,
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
    getRateLimiter: () => undefined,
  });
  register(app);
  return app;
}

describe('createHealthRoutes /health', () => {
  it('returns 503 degraded when a workspace entry is blocked', async () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    registry.beginReplacement(registry.primaryEntry, 'policy-2');
    registry.blockReplacement(registry.primaryEntry, 'apply failed');
    const app = makeApp(registry);

    const res = await request(app).get('/health?deep=1');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: 'degraded',
      reason: 'workspace_runtime_blocked',
    });
  });

  it('returns 200 ok for a shallow probe regardless of entry state', async () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    registry.beginReplacement(registry.primaryEntry, 'policy-2');
    registry.blockReplacement(registry.primaryEntry, 'apply failed');
    const app = makeApp(registry);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('returns 503 degraded with quarantine details on deep probe when a channel is quarantined, and 200 ok on shallow probe and after recovery', async () => {
    let quarantined = [
      {
        channelId: 'chan-q',
        reason: 'restore_settlement_overdue' as const,
        startedAt: 1_000,
        drainDeadlineAt: 301_000,
        exitUnverified: false,
      },
    ];
    const runtime = makeRuntime();
    Object.assign(runtime.bridge, {
      sessionCount: 1,
      pendingPermissionCount: 0,
      activePromptCount: 0,
      activeWork: false,
      activeWorkCoverage: {
        covered: 0,
        onNegotiatedChannel: 0,
        oldestCoveredReportAt: null,
      },
      isChannelLive: () => true,
      getQuarantinedChannels: () => quarantined,
      lastActivityAt: null,
    });
    const registry = createSingleWorkspaceRegistry(runtime);
    const app = makeApp(registry);

    const shallow = await request(app).get('/health');
    expect(shallow.status).toBe(200);
    expect(shallow.body).toEqual({ status: 'ok' });

    const deepDegraded = await request(app).get('/health?deep=1');
    expect(deepDegraded.status).toBe(503);
    expect(deepDegraded.body).toMatchObject({
      status: 'degraded',
      reason: 'acp_channel_quarantined',
      channelAlive: true,
      quarantinedChannels: 1,
      quarantinedChannelReasons: ['restore_settlement_overdue'],
    });

    quarantined = [];
    const deepHealthy = await request(app).get('/health?deep=1');
    expect(deepHealthy.status).toBe(200);
    expect(deepHealthy.body).toMatchObject({
      status: 'ok',
      channelAlive: true,
      quarantinedChannels: 0,
    });
    expect(deepHealthy.body).not.toHaveProperty('reason');
    expect(deepHealthy.body).not.toHaveProperty('quarantinedChannelReasons');
  });

  it('aggregates quarantined channels across workspaces without short-circuiting a later throwing workspace', async () => {
    const first = makeRuntime();
    Object.assign(first.bridge, {
      sessionCount: 1,
      pendingPermissionCount: 0,
      activePromptCount: 0,
      activeWork: false,
      activeWorkCoverage: {
        covered: 0,
        onNegotiatedChannel: 0,
        oldestCoveredReportAt: null,
      },
      isChannelLive: () => true,
      getQuarantinedChannels: () => [
        {
          channelId: 'chan-1',
          reason: 'restore_settlement_overdue' as const,
          startedAt: 1_000,
          drainDeadlineAt: 301_000,
          exitUnverified: false,
        },
      ],
      lastActivityAt: null,
    });
    const second = {
      ...makeRuntime(),
      workspaceId: 'ws-secondary',
      workspaceCwd: '/work/secondary',
      primary: false,
    } as unknown as WorkspaceRuntime;
    Object.assign(second.bridge, {
      sessionCount: 0,
      pendingPermissionCount: 0,
      activePromptCount: 0,
      activeWork: false,
      activeWorkCoverage: {
        covered: 0,
        onNegotiatedChannel: 0,
        oldestCoveredReportAt: null,
      },
      isChannelLive: () => true,
      getQuarantinedChannels: () => {
        throw new Error('secondary quarantine read failed');
      },
      lastActivityAt: null,
    });
    const registry = createSingleWorkspaceRegistry(first);
    registry.add(second);
    const app = makeApp(registry);

    const res = await request(app).get('/health?deep=1');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: 'degraded',
      reason: 'aggregation_failed',
    });
  });

  it('sums quarantined channels and deduplicates reasons across multiple healthy and quarantined workspaces', async () => {
    const makeReadyRuntime = (
      workspaceId: string,
      workspaceCwd: string,
      primary: boolean,
      quarantined: Array<{
        channelId: string;
        reason:
          | 'restore_settlement_overdue'
          | 'new_session_cleanup_failed'
          | 'channel_exit_unverified';
      }>,
    ): WorkspaceRuntime => {
      const runtime = {
        ...makeRuntime(),
        workspaceId,
        workspaceCwd,
        primary,
      } as unknown as WorkspaceRuntime;
      Object.assign(runtime.bridge, {
        sessionCount: 1,
        pendingPermissionCount: 0,
        activePromptCount: 0,
        activeWork: false,
        activeWorkCoverage: {
          covered: 0,
          onNegotiatedChannel: 0,
          oldestCoveredReportAt: null,
        },
        isChannelLive: () => true,
        getQuarantinedChannels: () =>
          quarantined.map((q) => ({
            ...q,
            startedAt: 1_000,
            drainDeadlineAt: null,
            exitUnverified: q.reason === 'channel_exit_unverified',
          })),
        lastActivityAt: null,
      });
      return runtime;
    };

    const ws1 = makeReadyRuntime('ws-1', '/work/one', true, [
      { channelId: 'c1', reason: 'restore_settlement_overdue' },
      { channelId: 'c2', reason: 'restore_settlement_overdue' },
    ]);
    const ws2 = makeReadyRuntime('ws-2', '/work/two', false, [
      { channelId: 'c3', reason: 'restore_settlement_overdue' },
      { channelId: 'c4', reason: 'channel_exit_unverified' },
    ]);
    const ws3 = makeReadyRuntime('ws-3', '/work/three', false, []);
    const registry = createSingleWorkspaceRegistry(ws1);
    registry.add(ws2);
    registry.add(ws3);
    const app = makeApp(registry);

    const res = await request(app).get('/health?deep=1');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      status: 'degraded',
      reason: 'acp_channel_quarantined',
      workspaceCount: 3,
      channelAlive: true,
      quarantinedChannels: 4,
      quarantinedChannelReasons: [
        'restore_settlement_overdue',
        'channel_exit_unverified',
      ],
    });
  });
});
