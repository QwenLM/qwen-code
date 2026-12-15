/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonStatusReport } from '@qwen-code/web-shell';

export const baseRuntime: DaemonStatusReport['runtime'] = {
  sessions: { active: 3 },
  permissions: { pending: 2, policy: 'vote' },
  channel: { live: true },
  channelWorker: {
    enabled: false,
    state: 'disabled',
    channels: [],
  },
  transport: {
    restSseActive: 1,
    acp: {
      enabled: true,
      connections: 1,
      connectionStreams: 2,
      sessionStreams: 1,
      sseStreams: 1,
      wsStreams: 0,
      pendingClientRequests: 3,
    },
  },
  rateLimit: {
    enabled: true,
    rejectedSinceStart: { prompt: 5, mutation: 11, read: 13 },
  },
  process: {
    rss: 200 * 1024 * 1024,
    heapTotal: 80 * 1024 * 1024,
    heapUsed: 50 * 1024 * 1024,
  },
};

export const summaryReport: DaemonStatusReport = {
  v: 1,
  detail: 'summary',
  generatedAt: '2026-07-04T08:00:00.000Z',
  status: 'ok',
  issues: [],
  daemon: {
    pid: 4242,
    uptimeMs: 3_723_000,
    mode: 'http-bridge',
    workspaceCwd: '/work/demo',
    qwenCodeVersion: '0.9.0',
  },
  security: {
    tokenConfigured: true,
    requireAuth: false,
    loopbackBind: true,
    allowOriginConfigured: false,
    allowOriginMode: 'default',
    sessionShellCommandEnabled: false,
  },
  limits: {
    maxSessions: 8,
    maxTotalSessions: null,
    maxPendingPromptsPerSession: 5,
    compactedReplayMaxBytes: 8 * 1024 * 1024,
    maxJournalEvents: 1_000,
    maxJournalBytes: 8 * 1024 * 1024,
    listenerMaxConnections: null,
    eventRingSize: 1024,
    eventRingMaxBytes: 8 * 1024 * 1024,
    promptDeadlineMs: 120_000,
    writerIdleTimeoutMs: null,
    channelIdleTimeoutMs: 60_000,
    sessionIdleTimeoutMs: 300_000,
    acpConnectionCap: null,
  },
  capabilities: {
    protocolVersions: { current: '1', supported: ['1'] },
    features: ['daemon_status', 'session_events'],
  },
  runtime: baseRuntime,
};

export function makeDaemonStatusReport(
  overrides: Partial<DaemonStatusReport> = {},
): DaemonStatusReport {
  return {
    ...summaryReport,
    ...overrides,
    runtime: {
      ...baseRuntime,
      ...(overrides.runtime ?? {}),
    },
  };
}

export function topBadgeText(root: ParentNode = document): string | undefined {
  return Array.from(root.querySelectorAll('span'))
    .map((span) => span.textContent?.trim() ?? '')
    .find(
      (label) => label === 'OK' || label === 'Warning' || label === 'Error',
    );
}
