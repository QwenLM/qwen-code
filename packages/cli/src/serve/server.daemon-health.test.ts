/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeDaemonLog,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { createWorkspaceRegistry } from './workspace-registry.js';

describe('createServeApp', () => {
  describe('GET /health?deep=1 (chiga0 Risk 3)', () => {
    it('default /health stays cheap (no bridge touch)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      Object.defineProperty(bridge, 'sessionCount', {
        get() {
          throw new Error('sessionCount getter should not be read');
        },
      });
      const res = await request(app)
        .get('/health')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });

    it('deep=1 includes bridge state', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .get('/health?deep=1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: 'ok',
        workspaceCount: 1,
        sessions: 0,
        pendingPermissions: 0,
      });
    });

    it.each(['/health?deep=true', '/health?deep'])(
      'accepts the documented deep query form %s',
      async (url) => {
        const app = createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
        });
        const res = await request(app)
          .get(url)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.workspaceCount).toBe(1);
      },
    );

    it.each(['/health?deep=0', '/health?deep=false'])(
      'keeps the shallow response for %s',
      async (url) => {
        const app = createServeApp(baseOpts, undefined, {
          bridge: fakeBridge(),
        });
        const res = await request(app)
          .get(url)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok' });
      },
    );

    it('deep=1 includes idle detection fields with no activity', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .get('/health?deep=1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: 'ok',
        activePrompts: 0,
        activeWork: false,
        activeWorkReporting: 'full',
        // No covered session, so the boolean rests on nothing stale. Null here
        // would read as infinitely stale to a controller with a freshness floor
        // and make an idle daemon permanently un-restartable.
        activeWorkStaleMs: 0,
        connectedClients: 0,
        channelAlive: false,
        lastActivityAt: null,
        idleSinceMs: null,
      });
    });

    it('deep=1 derives idleSinceMs from the same lastActivityAt snapshot', async () => {
      const now = 1_700_000_060_000;
      const activityTime = now - 60_000;
      const bridge = fakeBridge();
      Object.defineProperty(bridge, 'lastActivityAt', {
        get() {
          return activityTime;
        },
      });
      Object.defineProperty(bridge, 'idleSinceMs', {
        get() {
          throw new Error('idleSinceMs getter should not be read');
        },
      });
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.lastActivityAt).toBe(
          new Date(activityTime).toISOString(),
        );
        expect(res.body.idleSinceMs).toBe(60_000);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('aggregates deep health across all managed workspaces', async () => {
      const now = 1_700_000_120_000;
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      Object.defineProperties(primaryBridge, {
        sessionCount: { get: () => 2 },
        pendingPermissionCount: { get: () => 1 },
        activePromptCount: { get: () => 1 },
        activeWork: { get: () => false },
        activeWorkCoverage: {
          get: () => ({
            total: 2,
            covered: 2,
            onNegotiatedChannel: 2,
            oldestCoveredReportAt: now - 20_000,
          }),
        },
        lastActivityAt: { get: () => now - 120_000 },
        isChannelLive: { value: () => true },
      });
      Object.defineProperties(secondaryBridge, {
        sessionCount: { get: () => 3 },
        pendingPermissionCount: { get: () => 2 },
        activePromptCount: { get: () => 2 },
        activeWork: { get: () => true },
        // Sessions this runtime cannot vouch for drag the daemon-wide grade
        // down, because `activeWork` is an OR across all of them.
        activeWorkCoverage: {
          get: () => ({
            total: 3,
            covered: 1,
            onNegotiatedChannel: 3,
            oldestCoveredReportAt: now - 45_000,
          }),
        },
        lastActivityAt: { get: () => now - 30_000 },
        isChannelLive: { value: () => false },
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const app = createServeApp(baseOpts, undefined, {
          workspaceRegistry: registry,
        });
        const res = await request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          status: 'ok',
          workspaceCount: 2,
          sessions: 5,
          pendingPermissions: 3,
          activePrompts: 3,
          activeWork: true,
          activeWorkReporting: 'partial',
          activeWorkStaleMs: 45_000,
          channelAlive: true,
          lastActivityAt: new Date(now - 30_000).toISOString(),
          idleSinceMs: 30_000,
        });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('does not let an empty workspace vouch for another one at deep=1', async () => {
      const now = 1_700_000_120_000;
      // Nothing to report, so this runtime vouches for everything it has —
      // vacuously. Grading per runtime and combining the grades would let that
      // count as evidence about the *other* runtime's sessions.
      const emptyBridge = fakeBridge();
      const unsupportedBridge = fakeBridge();
      Object.defineProperties(unsupportedBridge, {
        sessionCount: { get: () => 2 },
        activeWork: { get: () => false },
        // Two live sessions, neither on a channel that negotiated reporting:
        // `activeWork: false` here means "nobody told me", not "nothing runs".
        activeWorkCoverage: {
          get: () => ({
            total: 2,
            covered: 0,
            onNegotiatedChannel: 0,
            oldestCoveredReportAt: null,
          }),
        },
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-empty',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: emptyBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-unsupported',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: unsupportedBridge,
        }),
      ]);
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const app = createServeApp(baseOpts, undefined, {
          workspaceRegistry: registry,
        });
        const res = await request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          sessions: 2,
          activeWork: false,
          // `none`, not `partial`: no session anywhere is covered, which is the
          // one case where a controller must not act on `activeWork` at all.
          activeWorkReporting: 'none',
          activeWorkStaleMs: 0,
        });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('includes draining workspaces until registry removal completes', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      Object.defineProperty(secondaryBridge, 'sessionCount', {
        get: () => 4,
      });
      const primaryRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'health-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: primaryBridge,
      });
      const secondaryRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'health-secondary',
        workspaceCwd: WS_DIFFERENT,
        primary: false,
        bridge: secondaryBridge,
      });
      const registry = createWorkspaceRegistry([primaryRuntime]);
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: registry,
      });
      const deepHealth = () =>
        request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);

      const beforeAdd = await deepHealth();
      expect(beforeAdd.body).toMatchObject({ workspaceCount: 1, sessions: 0 });

      registry.add(secondaryRuntime);
      const active = await deepHealth();
      expect(active.body).toMatchObject({ workspaceCount: 2, sessions: 4 });

      expect(registry.beginDrain(secondaryRuntime)).toBe(true);
      const draining = await deepHealth();
      expect(draining.body).toMatchObject({ workspaceCount: 2, sessions: 4 });

      registry.completeDrain(secondaryRuntime);
      const removed = await deepHealth();
      expect(removed.body).toMatchObject({ workspaceCount: 1, sessions: 0 });
    });

    it('does not short-circuit later workspace health getters', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge();
      Object.defineProperty(primaryBridge, 'activeWork', {
        get: () => true,
      });
      Object.defineProperty(secondaryBridge, 'activeWork', {
        get: () => {
          throw new Error('secondary bridge wedged');
        },
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'health-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: registry,
      });
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        const res = await request(app)
          .get('/health?deep=1')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(503);
        expect(res.body).toEqual({
          status: 'degraded',
          reason: 'aggregation_failed',
        });
        expect(
          stderrSpy.mock.calls.some(([line]) =>
            String(line).includes(
              'deep probe failed for workspace "health-secondary"',
            ),
          ),
        ).toBe(true);
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it('deep=1 returns 503 when bridge state access throws', async () => {
      // Simulate a wedged bridge by replacing the getter to throw.
      const bridge = fakeBridge();
      Object.defineProperty(bridge, 'sessionCount', {
        get() {
          throw new Error('bridge wedged');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .get('/health?deep=1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        status: 'degraded',
        reason: 'aggregation_failed',
      });
    });

    it('deep=1 returns 503 when trust reconciliation blocks a runtime', async () => {
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'health-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: fakeBridge(),
      });
      const registry = createWorkspaceRegistry([runtime]);
      const app = createServeApp(baseOpts, undefined, {
        workspaceRegistry: registry,
      });
      registry.beginReplacement(registry.primaryEntry, 'policy-2');
      registry.blockReplacement(registry.primaryEntry, 'build failed');

      const res = await request(app)
        .get('/health?deep=1')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        status: 'degraded',
        reason: 'workspace_runtime_blocked',
      });
    });
  });

  describe('GET /daemon/status', () => {
    it('requires bearer auth when a token is configured', async () => {
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        bridge: fakeBridge(),
      });

      const noAuth = await request(app)
        .get('/daemon/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(noAuth.status).toBe(401);

      const withAuth = await request(app)
        .get('/daemon/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(withAuth.status).toBe(200);
      expect(withAuth.body).toMatchObject({
        v: 1,
        detail: 'summary',
      });
      // Voice is advertised even with a token configured: browsers authenticate
      // the WS via the `qwen-bearer.*` subprotocol, so the token no longer
      // suppresses the capability.
      expect(withAuth.body.capabilities.features).toContain('voice_transcribe');
    });

    it('returns summary diagnostics without querying workspace status', async () => {
      const bridge = fakeBridge();
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        daemonLog,
        qwenCodeVersion: '1.2.3-test',
      });

      const res = await request(app)
        .get('/daemon/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        detail: 'summary',
        status: 'ok',
        issues: [],
        daemon: {
          pid: process.pid,
          mode: 'http-bridge',
          workspaceCwd: expect.any(String),
          qwenCodeVersion: '1.2.3-test',
          daemonId: 'test-daemon',
        },
        security: {
          tokenConfigured: false,
          requireAuth: false,
          loopbackBind: true,
          allowOriginConfigured: false,
          allowOriginMode: 'none',
          sessionShellCommandEnabled: false,
        },
        runtime: {
          sessions: { active: 0 },
          permissions: { pending: 0 },
          channel: { live: false },
          transport: {
            restSseActive: 0,
            acp: {
              enabled: true,
              connections: 0,
              connectionStreams: 0,
              sessionStreams: 0,
              sseStreams: 0,
              wsStreams: 0,
              pendingClientRequests: 0,
            },
          },
        },
      });
      expect(res.body.generatedAt).toEqual(expect.any(String));
      expect(res.body.daemon).not.toHaveProperty('logPath');
      expect(bridge.workspaceMcpCalls).toBe(0);
      expect(bridge.workspaceSkillsCalls).toBe(0);
      expect(bridge.workspaceToolsCalls).toBe(0);
      expect(bridge.workspaceProvidersCalls).toBe(0);
      expect(bridge.workspaceEnvCalls).toBe(0);
      expect(bridge.workspacePreflightCalls).toBe(0);
      expect(bridge.workspaceHooksCalls).toBe(0);
      expect(bridge.workspaceExtensionsCalls).toBe(0);
    });

    it('rejects unknown detail values', async () => {
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge(),
      });

      const res = await request(app)
        .get('/daemon/status?detail=verbose')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_detail',
      });
    });

    it('returns full diagnostics with independent workspace section degradation', async () => {
      const bridge = fakeBridge({
        daemonStatusSnapshotImpl: () => ({
          limits: {
            maxSessions: 20,
            maxPendingPromptsPerSession: 5,
            eventRingSize: 8000,
            eventRingMaxBytes: 8 * 1024 * 1024,
            compactedReplayMaxBytes: 4 * 1024 * 1024,
            maxJournalEvents: 10_000,
            maxJournalBytes: 8 * 1024 * 1024,
            journalGrowth: null,
            channelIdleTimeoutMs: 0,
            sessionIdleTimeoutMs: 1_800_000,
          },
          sessionCount: 1,
          pendingPermissionCount: 0,
          channelLive: true,
          permissionPolicy: 'first-responder',
          sessions: [
            {
              sessionId: 'session-1',
              workspaceCwd: WS_BOUND,
              createdAt: '2026-06-01T00:00:00.000Z',
              clientCount: 2,
              subscriberCount: 1,
              attachCount: 1,
              pendingPromptCount: 0,
              pendingPermissionCount: 0,
              hasActivePrompt: false,
              lastEventId: 4,
              eventRingCount: 3,
              eventRingBytes: 1024,
              eventRingEarliestEventId: 2,
              eventRingEvictedEvents: 1,
              eventRingEvictedBytes: 128,
              availableCommandsSnapshotBytes: 64,
              maxJournalEvents: 10_000,
              maxJournalBytes: 8 * 1024 * 1024,
            },
          ],
        }),
        workspaceMcpImpl: async () => {
          throw new Error('mcp status unavailable');
        },
        workspacePreflightImpl: async () => ({
          v: 1 as const,
          workspaceCwd: WS_BOUND,
          initialized: true as const,
          acpChannelLive: true,
          cells: [
            {
              kind: 'git' as const,
              locality: 'daemon' as const,
              status: 'error' as const,
              error: 'git missing',
            },
          ],
        }),
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        workspace: bridge,
        boundWorkspace: WS_BOUND,
      });

      const res = await request(app)
        .get('/daemon/status?detail=full')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        detail: 'full',
        status: 'error',
        full: {
          sessions: [
            {
              sessionId: 'session-1',
              clientCount: 2,
              subscriberCount: 1,
              eventRingCount: 3,
              eventRingBytes: 1024,
              eventRingEarliestEventId: 2,
              eventRingEvictedEvents: 1,
              eventRingEvictedBytes: 128,
              availableCommandsSnapshotBytes: 64,
            },
          ],
          workspace: {
            mcp: {
              status: 'unavailable',
              error: { kind: 'error' },
            },
            preflight: {
              status: 'error',
              summary: { cellsCount: expect.any(Number) },
            },
          },
          auth: {
            supportedDeviceFlowProviders: ['qwen-oauth'],
            pendingDeviceFlowCount: 0,
          },
        },
      });
      expect(res.body.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'workspace_status_unavailable',
            section: 'mcp',
          }),
          expect.objectContaining({
            code: 'preflight_error',
            section: 'preflight',
          }),
        ]),
      );
      expect(bridge.workspaceMcpCalls).toBe(1);
    });
  });
});
