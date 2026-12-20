/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { gradeActiveWorkCoverage } from '@qwen-code/acp-bridge/bridgeTypes';
import type { Application, Request, Response } from 'express';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { sseMaxConnections, type SseAdmissionCaps } from '../daemon-status.js';
import { isDeepHealthQuery } from '../health-query.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { isLoopbackBind } from '../loopback-binds.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import type { StreamOccupancySnapshot } from '../sse-occupancy.js';
import type { ServeOptions } from '../types.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

interface CreateHealthRoutesDeps {
  opts: Pick<
    ServeOptions,
    'hostname' | 'requireAuth' | 'maxConnections' | 'maxSseConnections'
  >;
  workspaceRegistry: WorkspaceRegistry;
  /**
   * Long-lived stream occupancy (issue #17554). The aggregate total pairs
   * with the daemon-wide cap; the arriving listener's pair counts the
   * population its governing bound caps — the daemon total when the
   * aggregate cap binds, the listener's own count when its clamp binds —
   * against the tighter of the aggregate cap and that clamp, since a
   * lower aggregate binds first (review R1-6).
   */
  getStreamOccupancy: () => StreamOccupancySnapshot;
  sseAdmissionCaps?: SseAdmissionCaps;
  getRateLimiter: () => RateLimiterInstance | undefined;
}

interface HealthRoutes {
  exposeHealthPreAuth: boolean;
  register(app: Application): void;
}

export function createHealthRoutes(deps: CreateHealthRoutesDeps): HealthRoutes {
  const {
    opts,
    workspaceRegistry,
    getStreamOccupancy,
    sseAdmissionCaps,
    getRateLimiter,
  } = deps;

  // `/health` is exempted from `bearerAuth` ONLY on loopback binds —
  // the canonical liveness-probe case (k8s/Compose probes don't
  // carry the daemon's bearer; round-tripping a 401 just to know
  // the listener is up is waste). On non-loopback binds the
  // exemption becomes a low-severity info leak (attacker can probe
  // arbitrary IP:port to confirm a `qwen serve` is listening), so
  // we register `/health` AFTER `bearerAuth` and let it 401 like
  // every other route. Operators using the loopback default get the
  // probe-friendly behavior; operators exposing the daemon publicly
  // gate `/health` behind their token alongside everything else.
  // CORS deny + Host allowlist still apply to `/health` in both
  // cases.
  // Shared handler so loopback (pre-auth) and non-loopback (post-auth)
  // routes return the same shape. `?deep=1` exposes daemon-wide bridge
  // counters for observability, but the accessors don't ping child
  // processes or channels, so this is not a true liveness probe. An
  // unexpected registry or bridge read failure degrades the whole probe
  // instead of returning partial totals. Default (no query) stays cheap so
  // high-frequency liveness probes don't access runtime state.
  const healthHandler = (req: Request, res: Response): void => {
    if (!isDeepHealthQuery(req.query['deep'])) {
      res.status(200).json({ status: 'ok' });
      return;
    }
    let failedWorkspaceId: string | undefined;
    try {
      if (
        workspaceRegistry
          .listAllEntries()
          .some((entry) => entry.state === 'blocked')
      ) {
        res.status(503).json({
          status: 'degraded',
          reason: 'workspace_runtime_blocked',
        });
        return;
      }
      const runtimes = workspaceRegistry.listManaged();
      let sessions = 0;
      let pendingPermissions = 0;
      let activePrompts = 0;
      let activeWork = false;
      let channelAlive = false;
      let quarantinedChannels = 0;
      const quarantinedChannelReasons = new Set<string>();
      let lastActivity: number | null = null;
      // Coverage is summed as counts and graded once, at the end. Grading per
      // runtime and combining the grades does not work: a runtime with zero
      // Sessions is vacuously `full`, and treating that as evidence let an
      // empty workspace vouch for another workspace's unreported Sessions.
      let coveredSessions = 0;
      let sessionsOnNegotiatedChannel = 0;
      let oldestReportAt: number | null = null;

      for (const runtime of runtimes) {
        failedWorkspaceId = runtime.workspaceId;
        const bridge = runtime.bridge;
        const runtimeSessions = bridge.sessionCount;
        const runtimePendingPermissions = bridge.pendingPermissionCount;
        const runtimeActivePrompts = bridge.activePromptCount;
        const runtimeActiveWork = bridge.activeWork;
        const runtimeCoverage = bridge.activeWorkCoverage;
        const runtimeOldestReportAt = runtimeCoverage.oldestCoveredReportAt;
        const runtimeChannelAlive = bridge.isChannelLive();
        const runtimeQuarantined = bridge.getQuarantinedChannels?.() ?? [];
        const runtimeLastActivity = bridge.lastActivityAt;

        sessions += runtimeSessions;
        pendingPermissions += runtimePendingPermissions;
        activePrompts += runtimeActivePrompts;
        activeWork = activeWork || runtimeActiveWork;
        coveredSessions += runtimeCoverage.covered;
        sessionsOnNegotiatedChannel += runtimeCoverage.onNegotiatedChannel;
        if (
          runtimeOldestReportAt !== null &&
          (oldestReportAt === null || runtimeOldestReportAt < oldestReportAt)
        ) {
          oldestReportAt = runtimeOldestReportAt;
        }
        channelAlive = channelAlive || runtimeChannelAlive;
        quarantinedChannels += runtimeQuarantined.length;
        for (const entry of runtimeQuarantined) {
          quarantinedChannelReasons.add(entry.reason);
        }
        if (
          runtimeLastActivity !== null &&
          (lastActivity === null || runtimeLastActivity > lastActivity)
        ) {
          lastActivity = runtimeLastActivity;
        }
        failedWorkspaceId = undefined;
      }

      const now = Date.now();
      const rateLimiter = getRateLimiter();
      const occupancy = getStreamOccupancy();
      const aggregateCap = sseMaxConnections(
        opts.maxConnections,
        opts.maxSseConnections,
      );
      const listener = listenerIdentityOf(req).kind;
      // The bound that governs this listener's admissions: the tighter of
      // the aggregate cap and its own clamp. The gate tests the aggregate
      // first, so an aggregate below the pairing clamp binds on every
      // listener and must be the reported max (review R1-6, round 2).
      // null = unlimited on both sides.
      const listenerClamp = sseAdmissionCaps?.byListener[listener] ?? null;
      const listenerMax =
        aggregateCap === null
          ? listenerClamp
          : listenerClamp === null
            ? aggregateCap
            : Math.min(aggregateCap, listenerClamp);
      // The population that bound governs: when the aggregate cap is the
      // governing bound (always on the primary listener, and on pairing
      // listeners under a low explicit cap) the gate sheds on the daemon
      // total, so the pair must count the total — a listener-local
      // numerator would read as free headroom on a listener that is
      // already refusing (review R1-6, round 3). Only a binding pairing
      // clamp governs a listener-local population.
      const listenerOccupancy =
        listenerMax === aggregateCap
          ? occupancy.total
          : occupancy.byListener[listener];
      const quarantined = quarantinedChannels > 0;
      res.status(quarantined ? 503 : 200).json({
        status: quarantined ? 'degraded' : 'ok',
        ...(quarantined ? { reason: 'acp_channel_quarantined' } : {}),
        workspaceCount: runtimes.length,
        sessions,
        pendingPermissions,
        activePrompts,
        activeWork,
        activeWorkReporting: gradeActiveWorkCoverage({
          total: sessions,
          covered: coveredSessions,
          onNegotiatedChannel: sessionsOnNegotiatedChannel,
        }),
        // 0 rather than null when nothing is covered: an idle daemon with no
        // sessions must not read as infinitely stale to a controller applying
        // its own freshness floor. `oldestReportAt` is the oldest *covered*
        // report, so this never disagrees with the grade above.
        activeWorkStaleMs: oldestReportAt === null ? 0 : now - oldestReportAt,
        connectedClients: occupancy.total,
        // Effective SSE admission cap paired with the live occupancy above
        // so a probe can see saturation approaching (null = unlimited).
        connectedClientsMax: aggregateCap,
        // The arriving listener's governing pair (review R1-6): the
        // occupancy of the population its bound governs — the daemon
        // total when the aggregate cap binds (primary always; pairing
        // under a low explicit cap), the listener's own count when its
        // 51-stream clamp binds — and that bound (null = unlimited).
        listenerConnectedClients: listenerOccupancy,
        listenerConnectedClientsMax: listenerMax,
        channelAlive,
        quarantinedChannels,
        ...(quarantined
          ? { quarantinedChannelReasons: [...quarantinedChannelReasons] }
          : {}),
        lastActivityAt:
          lastActivity !== null ? new Date(lastActivity).toISOString() : null,
        idleSinceMs: lastActivity !== null ? now - lastActivity : null,
        ...(rateLimiter ? { rateLimitHits: rateLimiter.getHitCounts() } : {}),
      });
    } catch (err) {
      const workspaceContext =
        failedWorkspaceId !== undefined
          ? ` for workspace ${JSON.stringify(failedWorkspaceId)}`
          : '';
      writeStderrLine(
        `qwen serve: /health deep probe failed${workspaceContext}: ${err instanceof Error ? err.message : String(err)}`,
      );
      res
        .status(503)
        .json({ status: 'degraded', reason: 'aggregation_failed' });
    }
  };

  const loopback = isLoopbackBind(opts.hostname);
  // `--require-auth` extends the non-loopback "gate /health behind
  // bearer too" rule to loopback.
  const exposeHealthPreAuth = loopback && !opts.requireAuth;

  return {
    exposeHealthPreAuth,
    register(app: Application): void {
      app.get('/health', healthHandler);
    },
  };
}
