/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  adaptManagedStatusChannelRetry,
  adaptManagedStatusIncidents,
  adaptManagedStatusPerformance,
  adaptManagedStatusSessions,
  adaptManagedStatusSummary,
  adaptManagedStatusUsage,
} from './managed-status-wire-adapter';

describe('managed-status-wire-adapter', () => {
  it('distinguishes empty channel lists from unavailable or dropped rows', () => {
    expect(adaptManagedStatusSummary({}).channelsIncomplete).toBe(true);
    expect(
      adaptManagedStatusSummary({ channels: [null] }).channelsIncomplete,
    ).toBe(true);
    expect(adaptManagedStatusSummary({ channels: [] }).channelsIncomplete).toBe(
      false,
    );
  });

  it('adapts Java ManagedStatusController summary wire JSON without physical leakage', () => {
    const adapted = adaptManagedStatusSummary({
      tenantId: 'acme-data',
      actorId: 'alice',
      generatedAt: 1_766_100_000_000,
      controlPlane: {
        status: 'degraded',
        serverVersion: '0.31.0-managed',
        contractGeneration: 14,
      },
      quota: {
        activeSessions: { used: 4, limit: 100, state: 'ok' },
        concurrentTurns: { used: 28, limit: 32, state: 'near_limit' },
        workspaces: { used: 3, limit: 50, state: 'ok' },
        storageBytes: { used: 2_000_000, limit: 10_000_000, state: 'ok' },
      },
      attention: {
        pendingApprovals: 2,
        queuedMessages: 4,
        recoveryBlocked: 1,
        failedDeliveries: 3,
        failedSchedules: 1,
      },
      sessions: {
        total: 8,
        active: 4,
        runningTurns: 3,
        idle: 1,
        attentionRequired: 2,
      },
      workspaces: [
        {
          workspaceId: 'ws-etl',
          displayName: 'etl-pipelines',
          role: 'OPERATOR',
          storageKind: 'MANAGED',
          storageState: 'FENCE_ONLY',
          runtimeState: 'DEGRADED',
          activeSessions: 2,
          runningTurns: 1,
          queuedMessages: 3,
          pendingApprovals: 1,
          failedDeliveries: 3,
          failedSchedules: 1,
          lastActiveAt: 1_766_099_990_000,
          recoverySessionId: 'sess-rec-1',
          recoveryTurnId: 'turn-rec-1',
        },
        {
          workspaceId: 'ws-docs',
          displayName: 'shared-docs',
          role: 'READER',
          storageKind: 'MANAGED',
          runtimeState: 'IDLE',
          activeSessions: 0,
          runningTurns: 0,
          pendingApprovals: 0,
          failedDeliveries: 0,
          failedSchedules: 0,
        },
        {
          workspaceId: 'ws-ready',
          displayName: 'ready-workspace',
          role: 'OWNER',
          storageKind: 'MANAGED',
          runtimeState: 'READY',
          activeSessions: 1,
          runningTurns: 1,
          pendingApprovals: 0,
          failedDeliveries: 0,
          failedSchedules: 0,
        },
        {
          workspaceId: 'ws-legacy-active',
          displayName: 'legacy-active-workspace',
          role: 'READER',
          storageKind: 'MANAGED',
          storageState: 'RETIRED',
          runtimeState: 'ACTIVE',
          activeSessions: 1,
          runningTurns: 0,
          pendingApprovals: 0,
          failedDeliveries: 0,
          failedSchedules: 0,
        },
      ],
      channels: [
        {
          channelId: 'ch-feishu',
          platform: 'feishu',
          workspaceId: 'ws-etl',
          state: 'degraded',
          pendingDeliveries: 1,
          failedDeliveries: 3,
          updatedAt: 1_766_099_980_000,
        },
      ],
      automations: [
        {
          scheduleId: 'sched-1',
          workspaceId: 'ws-etl',
          sessionId: 'sess-1',
          state: 'live',
          enabled: true,
          blocked: true,
          lastOutcome: 'failed',
          recentFailures: 2,
          updatedAt: 1_766_099_970_000,
        },
        {
          scheduleId: 'sched-retired',
          workspaceId: 'ws-etl',
          sessionId: 'sess-1',
          state: 'retired',
          enabled: false,
          blocked: false,
          lastOutcome: 'none',
          recentFailures: 0,
          updatedAt: 1_766_099_960_000,
        },
      ],
      clientFiles: [
        {
          sessionId: 'sess-1',
          workspaceId: 'ws-etl',
          connected: true,
          expiresAt: 1_766_103_600_000,
        },
      ],
    });

    expect(adapted.overallLevel).toBe('error');
    expect(adapted.tenantId).toBe('acme-data');
    expect(adapted.actorId).toBe('alice');
    expect(adapted.serverVersion).toBe('0.31.0-managed');
    expect(adapted.contractGeneration).toBe(14);
    expect(adapted.connectivity.status).toBe('degraded');
    expect(adapted.connectivity.activeClientFilesBindings).toBe(1);
    expect(adapted.quotas.activeTurns).toEqual({ used: 28, limit: 32 });
    expect(adapted.attentionCounts.quotaPressured).toBe(1);
    expect(adapted.workspaces[0]?.runtimeState).toBe('RECOVERY_BLOCKED');
    expect(adapted.workspaces[0]?.storageState).toBe('FENCE_ONLY');
    expect(adapted.workspaces[0]?.lastHealthAt).toBeNull();
    expect(adapted.workspaces[0]?.queuedMessages).toBe(3);
    expect(adapted.workspaces[0]?.canRecheckRecovery).toBe(true);
    expect(adapted.workspaces[0]?.recoverySessionId).toBe('sess-rec-1');
    expect(adapted.workspaces[0]?.recoveryTurnId).toBe('turn-rec-1');
    expect(adapted.workspaces[1]?.canRecheckRecovery).toBe(false);
    expect(adapted.workspaces[2]?.runtimeState).toBe('READY');
    expect(adapted.workspaces[3]?.runtimeState).toBe('READY');
    expect(adapted.workspaces[3]?.storageState).toBe('RETIRED');
    expect(adapted.quotas.activeRuntimes.used).toBe(3);
    expect(adapted.quotas.extensionPackageBytes).toBeUndefined();
    expect(adapted.quotas.activeWorktrees).toBeUndefined();
    expect(adapted.quotas.rateLimitRejections1h).toBeUndefined();
    expect(adapted.connectivity.activeSseStreams).toBeUndefined();
    expect(adapted.connectivity.activeAcpStreams).toBeUndefined();
    expect(adapted.schedulesSummary.succeeded24h).toBeUndefined();
    expect(adapted.schedulesSummary.missed24h).toBeUndefined();
    expect(adapted.prWatchSummary.activeBindings).toBeUndefined();
    expect(adapted.channels[0]?.canRetryDeliveries).toBe(true);
    expect(adapted.schedulesSummary.enabledCount).toBe(1);
    expect(adapted.schedulesSummary.blockedCount).toBe(1);
    expect(adapted.schedulesSummary.failed24h).toBe(2);
  });

  it('adapts Java ManagedUsageStatusController usage payload while preserving cacheHitUnknown honesty', () => {
    const adapted = adaptManagedStatusUsage(
      {
        schemaVersion: '1',
        range: '7d',
        fromMs: 1_765_500_000_000,
        toMs: 1_766_100_000_000,
        utcOffsetMinutes: 0,
        workspaceScope: 'authorized_all',
        authorizedWorkspaceCount: 2,
        totals: {
          requestsTotal: 120,
          requestsSuccess: 118,
          requestsError: 2,
          promptTokens: 100_000,
          outputTokens: 20_000,
          totalTokens: 120_000,
          cachedTokens: 40_000,
          cacheKnownPromptTokens: 60_000,
          unknownCachePromptTokens: 40_000,
          cacheKnownRequests: 80,
          cacheHitUnknown: false,
          cacheHitRate: 0.6667,
        },
        models: [
          {
            modelKey: 'k1',
            modelDisplayName: 'qwen3-coder-plus',
            requestsTotal: 80,
            requestsSuccess: 79,
            requestsError: 1,
            promptTokens: 60_000,
            outputTokens: 12_000,
            totalTokens: 72_000,
            cachedTokens: 40_000,
            cacheKnownPromptTokens: 60_000,
            unknownCachePromptTokens: 0,
            cacheKnownRequests: 80,
            cacheHitUnknown: false,
            cacheHitRate: 0.6667,
            tokenShare: 0.6,
          },
          {
            modelKey: 'k2',
            modelDisplayName: 'unknown-cache-model',
            requestsTotal: 40,
            requestsSuccess: 39,
            requestsError: 1,
            promptTokens: 40_000,
            outputTokens: 8_000,
            totalTokens: 48_000,
            cachedTokens: 0,
            cacheKnownPromptTokens: 0,
            unknownCachePromptTokens: 40_000,
            cacheKnownRequests: 0,
            cacheHitUnknown: true,
            cacheHitRate: null,
            tokenShare: 0.4,
          },
        ],
        bySource: [],
        byWorkspace: [
          {
            workspaceId: 'ws-etl',
            displayName: 'etl-pipelines',
            requestsTotal: 120,
            requestsSuccess: 118,
            requestsError: 2,
            promptTokens: 100_000,
            outputTokens: 20_000,
            totalTokens: 120_000,
            cachedTokens: 40_000,
            cacheKnownPromptTokens: 60_000,
            unknownCachePromptTokens: 40_000,
            cacheKnownRequests: 80,
            cacheHitUnknown: false,
            cacheHitRate: 0.6667,
          },
        ],
        hourlySeries: [],
        dailySeries: [
          {
            date: '2026-12-19',
            requestsTotal: 120,
            requestsError: 2,
            promptTokens: 100_000,
            outputTokens: 20_000,
            totalTokens: 120_000,
            cachedTokens: 40_000,
            cacheKnownPromptTokens: 60_000,
            unknownCachePromptTokens: 40_000,
            cacheKnownRequests: 80,
            cacheHitUnknown: false,
            cacheHitRate: 0.6667,
          },
        ],
        heatmap: [
          {
            date: '2026-11-01',
            requestsTotal: 10,
            requestsError: 0,
            promptTokens: 1000,
            outputTokens: 200,
            totalTokens: 1200,
            cachedTokens: 400,
            cacheKnownPromptTokens: 1000,
            unknownCachePromptTokens: 0,
            cacheKnownRequests: 10,
            cacheHitUnknown: false,
            cacheHitRate: 0.4,
          },
        ],
      },
      'week',
      365,
    );

    expect(adapted.range).toBe('week');
    expect(adapted.totals.totalTokens).toBe(120_000);
    expect(adapted.cacheCoverage.knownRequests).toBe(80);
    expect(adapted.cacheCoverage.cacheHitUnknown).toBe(false);
    expect(adapted.byModel[0]?.cacheReadRate).toBeCloseTo(0.6667);
    expect(adapted.byModel[1]?.cacheHitUnknown).toBe(true);
    expect(adapted.byModel[1]?.cacheReadRate).toBeNull();
    expect(adapted.byWorkspace[0]?.label).toBe('etl-pipelines');
    expect(adapted.heatmap).toHaveLength(1);
    expect(adapted.heatmap[0]?.date).toBe('2026-11-01');
    expect(adapted.heatmapDays).toBe(365);
  });

  it('adapts Java performance, sessions, incidents, and channel retry payloads', () => {
    const perf = adaptManagedStatusPerformance(
      {
        schemaVersion: '1',
        range: '6h',
        toMs: 1_766_100_000_000,
        summary: {
          avgTtftMs: 920,
          effectiveOutputTokensPerSec: 61.5,
          retryRate: 0.03,
        },
        failures: {
          rateLimit429: 2,
          provider5xx: 1,
          timeout: 0,
          other: 0,
          backoffRetries: 3,
        },
        queueAndProvision: {
          avgRuntimeProvisionMs: 1400,
          avgClaimWaitMs: 250,
        },
        asyncWorkloads: {
          activeSideQueries: 1,
          activeWorktrees: 3,
          activeOutputCaptures: 2,
        },
        hourlySeries: [
          {
            bucketHourMs: 1_766_096_400_000,
            avgRuntimeProvisionMs: 1400,
            avgClaimWaitMs: 250,
            avgTtftMs: 920,
          },
        ],
      },
      '6h',
    );
    expect(perf.kpis.queueAndProvisionAvgMs).toBe(1650);
    expect(perf.kpis.ttftAvgMs).toBe(920);
    expect(perf.kpis.effectiveOutputTokPerSec).toBe(61.5);
    expect(perf.primaryAttributionCode).toBe('upstream_rate_limited');
    expect(perf.latencySeries).toHaveLength(1);

    const emptyPerf = adaptManagedStatusPerformance(
      {
        schemaVersion: '1',
        range: '6h',
        toMs: 1_766_100_000_000,
        summary: {
          avgTtftMs: null,
          effectiveOutputTokensPerSec: null,
          retryRate: null,
        },
        failures: {
          rateLimit429: 0,
          provider5xx: 0,
          timeout: 0,
          other: 0,
          backoffRetries: 0,
        },
        queueAndProvision: {
          avgRuntimeProvisionMs: null,
          runtimeProvisionSamples: 0,
          avgClaimWaitMs: null,
          claimWaitSamples: 0,
        },
        asyncWorkloads: {
          activeSideQueries: 0,
          activeWorktrees: 0,
          activeOutputCaptures: 0,
        },
        hourlySeries: [
          {
            bucketHourMs: 1_766_096_400_000,
            avgRuntimeProvisionMs: null,
            avgClaimWaitMs: null,
            avgTtftMs: null,
          },
        ],
      },
      '6h',
    );
    expect(emptyPerf.kpis.queueAndProvisionAvgMs).toBeNull();
    expect(emptyPerf.kpis.ttftAvgMs).toBeNull();
    expect(emptyPerf.latencySeries[0]?.runtimeProvisionMs).toBeNull();
    expect(emptyPerf.latencySeries[0]?.claimWaitMs).toBeNull();
    expect(emptyPerf.latencySeries[0]?.ttftMs).toBeNull();

    const sessions = adaptManagedStatusSessions({
      items: [
        {
          sessionId: 'sess-other',
          workspaceId: 'ws-etl',
          role: 'OPERATOR',
          title: 'Team job',
          status: 'ACTIVE',
          activeTurnId: 'turn-1',
          activeTurnStatus: 'RUNNING',
          retryCount: 3,
          queuedMessages: 2,
          pendingApprovals: 0,
          recoveryBlocked: false,
          ownerOnly: false,
          ownedByCaller: false,
          updatedAt: 1_766_100_000_000,
        },
        {
          sessionId: 'sess-reader-other',
          workspaceId: 'ws-docs',
          role: 'READER',
          title: 'Docs job',
          status: 'ACTIVE',
          queuedMessages: 0,
          pendingApprovals: 0,
          recoveryBlocked: false,
          ownerOnly: false,
          ownedByCaller: false,
          updatedAt: 1_766_099_000_000,
        },
        {
          sessionId: 'sess-reader-own',
          workspaceId: 'ws-docs',
          role: 'READER',
          title: 'Own docs job',
          status: 'ACTIVE',
          activeTurnId: 'turn-2',
          activeTurnStatus: 'RUNNING',
          queuedMessages: 0,
          pendingApprovals: 0,
          recoveryBlocked: false,
          ownerOnly: false,
          ownedByCaller: true,
          updatedAt: 1_766_099_000_000,
        },
      ],
      hasMore: false,
    });
    expect(sessions.items[0]?.canMutate).toBe(true);
    expect(sessions.items[0]?.retryCount).toBe(3);
    expect(sessions.items[1]?.canMutate).toBe(false);
    expect(sessions.items[2]?.canMutate).toBe(false);

    const incidents = adaptManagedStatusIncidents({
      items: [
        {
          incidentId: 'inc-1',
          kind: 'failed_delivery',
          severity: 'warning',
          workspaceId: 'ws-etl',
          summaryCode: 'provider_rate_limited',
          retryable: true,
          occurredAt: 1_766_099_500_000,
        },
      ],
    });
    expect(incidents.items[0]?.errorCode).toBe('provider_rate_limited');

    const retry = adaptManagedStatusChannelRetry({
      channelId: 'ch-feishu',
      deliveryId: 'del-1',
      resentDeliveryId: 'del-2',
      state: 'planned',
      replayed: true,
    });
    expect(retry).toEqual({
      acceptedCount: 1,
      skippedCount: 0,
      replayed: true,
    });
  });

  it('adapts controller-shaped channel retry payload with accepted and skipped counts', () => {
    const retry = adaptManagedStatusChannelRetry({
      channelId: 'ch-feishu',
      acceptedCount: 2,
      skippedCount: 1,
      replayed: false,
    });
    expect(retry).toEqual({
      acceptedCount: 2,
      skippedCount: 1,
      replayed: false,
    });
  });
});
