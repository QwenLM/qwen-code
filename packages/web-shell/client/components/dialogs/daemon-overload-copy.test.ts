/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  formatOverloadDiagnosticsText,
  getDaemonOverloadCopy,
  resolveOverloadReasonCopy,
} from './daemon-overload-copy';
import type { DaemonStatusReport } from '../../daemon-react-sdk';

describe('daemon-overload-copy', () => {
  it.each(WEB_SHELL_LANGUAGES)(
    'provides complete localized copy for %s',
    (language) => {
      const copy = getDaemonOverloadCopy(language);
      expect(copy.cardTitle.length).toBeGreaterThan(0);
      expect(copy.impactNote.length).toBeGreaterThan(0);
      expect(copy.slowRoutesTitle.length).toBeGreaterThan(0);
      expect(copy.slowRoutesColSlow.length).toBeGreaterThan(0);
      expect(copy.slowRoutesUnavailable.length).toBeGreaterThan(0);
      expect(copy.stateRecovering.length).toBeGreaterThan(0);
      expect(copy.statePaused.length).toBeGreaterThan(0);
      for (const reason of [
        'event_loop_lag',
        'cpu_load',
        'observation_gap',
        null,
      ] as const) {
        const resolved = resolveOverloadReasonCopy(copy, reason);
        expect(resolved.title.length).toBeGreaterThan(0);
        expect(resolved.explanation.length).toBeGreaterThan(0);
        expect(resolved.tip.length).toBeGreaterThan(0);
      }
      const recovering = resolveOverloadReasonCopy(copy, null, {
        liveOverloaded: false,
      });
      expect(recovering.title).toBe(copy.reasons.recovering.title);
      expect(recovering.title).not.toBe(copy.reasons.unknown.title);
      if (language !== 'en') {
        expect(copy.cardTitle).not.toBe(getDaemonOverloadCopy('en').cardTitle);
      }
    },
  );

  it('uses no simplified-only glyphs in zh-TW copy', () => {
    const zhTw = getDaemonOverloadCopy('zh-TW');
    const serialized = JSON.stringify({
      ...zhTw,
      triggerRecover: zhTw.triggerRecover('A', 'B'),
      sustainSuffix: zhTw.sustainSuffix(3, 6),
    });
    expect(serialized).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
  });

  it('formats a structured plain-text diagnostics summary', () => {
    const text = formatOverloadDiagnosticsText({
      report: {
        v: 1,
        detail: 'summary',
        generatedAt: '2026-12-01T09:12:35.000Z',
        status: 'warning',
        issues: [],
        daemon: {
          pid: 1980252,
          uptimeMs: 60_000,
          mode: 'http-bridge',
          workspaceCwd: '/work/demo',
          qwenCodeVersion: '0.29.1',
        },
        security: {
          tokenConfigured: true,
          requireAuth: true,
          loopbackBind: false,
          allowOriginConfigured: false,
          allowOriginMode: 'default',
          sessionShellCommandEnabled: false,
        },
        limits: {
          maxSessions: 64,
          maxPendingPromptsPerSession: 5,
          listenerMaxConnections: null,
          eventRingSize: 2000,
          eventRingMaxBytes: 2097152,
          promptDeadlineMs: 120000,
          writerIdleTimeoutMs: null,
          channelIdleTimeoutMs: 60000,
          sessionIdleTimeoutMs: 300000,
          acpConnectionCap: null,
        },
        capabilities: { protocolVersions: { serve: 1 }, features: [] },
        runtime: {
          sessions: { active: 4 },
          permissions: { pending: 0, policy: 'vote' },
          channel: { live: true },
          channelWorker: { enabled: false, state: 'disabled', channels: [] },
          transport: {
            restSseActive: 1,
            acp: {
              enabled: true,
              connections: 1,
              connectionStreams: 1,
              sessionStreams: 1,
              sseStreams: 1,
              wsStreams: 0,
              pendingClientRequests: 0,
            },
          },
          rateLimit: { enabled: true, rejectedSinceStart: {} },
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'event_loop_lag',
            loadRatio: 0.39,
            eventLoopLagP99Ms: 1102,
            sampledAtMs: Date.parse('2026-12-01T09:12:35.000Z'),
          },
          metrics: {
            series: [],
            slowRoutes: [
              {
                route: 'GET /workspaces/:workspace/autofix-pr/watches',
                count: 14,
                maxMs: 2271,
                avgMs: 825,
                slowCount: 14,
                lastSeenAtMs: Date.parse('2026-12-01T09:12:34.000Z'),
              },
            ],
          },
          process: { rss: 1, heapTotal: 1, heapUsed: 1 },
        },
      } as DaemonStatusReport,
    });
    expect(text).toContain('pid=1980252');
    expect(text).toContain('reason=event_loop_lag');
    expect(text).toContain('GET /workspaces/:workspace/autofix-pr/watches');
    expect(text).toContain('max=2271ms');

    const baseReport = {
      v: 1,
      detail: 'summary',
      generatedAt: '2026-12-01T09:12:35.000Z',
      status: 'warning',
      issues: [],
      daemon: { pid: 1, uptimeMs: 1, mode: 'http-bridge', workspaceCwd: '/w' },
      security: {
        tokenConfigured: true,
        requireAuth: true,
        loopbackBind: true,
        allowOriginConfigured: false,
        allowOriginMode: 'default',
        sessionShellCommandEnabled: false,
      },
      limits: {
        maxSessions: 10,
        maxPendingPromptsPerSession: 5,
        listenerMaxConnections: null,
        eventRingSize: 100,
        eventRingMaxBytes: 1000,
        promptDeadlineMs: 1000,
        writerIdleTimeoutMs: null,
        channelIdleTimeoutMs: 1000,
        sessionIdleTimeoutMs: 1000,
        acpConnectionCap: null,
      },
      capabilities: { protocolVersions: { serve: 1 }, features: [] },
      runtime: {
        sessions: { active: 0 },
        permissions: { pending: 0, policy: 'vote' },
        channel: { live: true },
        channelWorker: { enabled: false, state: 'disabled', channels: [] },
        transport: {
          restSseActive: 0,
          acp: {
            enabled: false,
            connections: 0,
            connectionStreams: 0,
            sessionStreams: 0,
            sseStreams: 0,
            wsStreams: 0,
            pendingClientRequests: 0,
          },
        },
        rateLimit: { enabled: false, rejectedSinceStart: {} },
        process: { rss: 1, heapTotal: 1, heapUsed: 1 },
      },
    } as DaemonStatusReport;
    expect(formatOverloadDiagnosticsText({ report: baseReport })).toContain(
      'Recent slow routes: unavailable',
    );
    expect(
      formatOverloadDiagnosticsText({
        report: {
          ...baseReport,
          runtime: {
            ...baseReport.runtime,
            metrics: { series: [], slowRoutes: [] },
          },
        },
      }),
    ).toContain('Recent slow routes (~60s): none >= 250ms');
  });
});
