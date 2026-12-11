/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonStatusReport } from '@qwen-code/sdk/daemon';
import {
  formatDaemonDiagnosticsSummary,
  redactDiagnosticText,
} from './daemon-status-export';

function makeSummaryReport(
  overrides: Partial<DaemonStatusReport> = {},
): DaemonStatusReport {
  return {
    v: 1,
    detail: 'summary',
    generatedAt: '2026-12-10T10:00:00.000Z',
    status: 'warning',
    issues: [
      {
        code: 'pending_permissions',
        severity: 'warning',
        message: '2 permission requests waiting',
      },
    ],
    daemon: {
      pid: 4242,
      uptimeMs: 3_723_000,
      mode: 'http-bridge',
      workspaceCwd: '/work/demo',
      qwenCodeVersion: '0.29.8',
      daemonId: 'daemon-1',
      runId: 'run-9',
      logMode: 'stable',
      logHealth: 'ok',
    },
    security: {
      tokenConfigured: true,
      requireAuth: true,
      loopbackBind: true,
      allowOriginConfigured: false,
      allowOriginMode: 'none',
      sessionShellCommandEnabled: false,
    },
    limits: {
      maxSessions: 8,
      maxTotalSessions: 16,
      maxPendingPromptsPerSession: 5,
      listenerMaxConnections: 256,
      maxSseConnections: 204,
      eventRingSize: 1024,
      compactedReplayMaxBytes: 4 * 1024 * 1024,
      maxJournalEvents: 10_000,
      maxJournalBytes: 8 * 1024 * 1024,
      promptDeadlineMs: 120_000,
      writerIdleTimeoutMs: 60_000,
      channelIdleTimeoutMs: 60_000,
      sessionIdleTimeoutMs: 300_000,
      acpConnectionCap: null,
      memory: {
        enforced: false,
        configuredBudgetMb: 4096,
        effectiveBudgetMb: 4096,
        budgetSource: 'derived',
        availableMemoryMb: 8192,
        availableMemorySource: 'host',
        insufficientMemory: false,
        modeled: {
          rootReserveMb: 512,
          childPoolMb: 3584,
          minChildHeapMb: 512,
          maxChildHeapMb: 2048,
          legacyChildCeilingMb: 2048,
        },
      },
    },
    capabilities: {
      protocolVersions: { current: 'v1', supported: ['v1'] },
      features: ['daemon_status'],
    },
    runtime: {
      sessions: { active: 3 },
      permissions: { pending: 2, policy: 'vote' },
      channel: { live: true },
      channelWorker: {
        enabled: true,
        state: 'ready',
        channels: ['github'],
        restartCount: 1,
      },
      activity: {
        activePrompts: 1,
        pendingPrompts: 2,
        queuedPrompts: 0,
        lastActivityAt: '2026-12-10T09:59:55.000Z',
        idleSinceMs: 5_000,
      },
      loadAdmission: {
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 0.72,
        eventLoopLagP99Ms: 14,
        sampledAtMs: Date.parse('2026-12-10T09:59:58.000Z'),
        thresholds: {
          loadRatioEnter: 2,
          loadRatioExit: 1.5,
          loadCorroborationEnterMs: 250,
          loadCorroborationExitMs: 125,
          eventLoopLagEnterMs: 1000,
          eventLoopLagExitMs: 500,
          sustainSamples: 3,
          sampleIntervalMs: 2000,
        },
      },
      memory: {
        registeredWorkspaces: 2,
        activeAcpChildren: 1,
        childRssCoverage: 'active_children',
        children: {
          rssBytes: 150 * 1024 * 1024,
          sampled: 1,
          oldestReadingAgeMs: 2000,
        },
        modeled: {
          recommendedShareAtRegisteredMb: 1024,
          recommendedShareAtActiveMb: 2048,
        },
        pressure: {
          mode: 'observe',
          level: 'normal',
          source: 'rss',
          ratio: 0.25,
          rssBytes: 200 * 1024 * 1024,
          rssRatio: 0.25,
          availableBytes: 8 * 1024 * 1024 * 1024,
          heapUsedBytes: 50 * 1024 * 1024,
          heapRatio: 0.1,
          heapLimitBytes: 512 * 1024 * 1024,
        },
      },
      transport: {
        restSseActive: 2,
        streamOccupancy: {
          total: 4,
          bySurface: { restEvents: 2, acpSse: 2 },
          byListener: { primary: 4 },
        },
        acp: {
          enabled: true,
          connections: 2,
          connectionStreams: 2,
          sessionStreams: 1,
          sseStreams: 2,
          wsStreams: 0,
          pendingClientRequests: 0,
        },
      },
      rateLimit: {
        enabled: true,
        rejectedSinceStart: { prompt: 3, mutation: 0, read: 1 },
      },
      metrics: {
        series: [],
        slowRoutes: [
          {
            route: 'GET /workspaces/:workspace/sessions',
            count: 40,
            slowCount: 2,
            maxMs: 610,
            avgMs: 42,
            lastSeenAtMs: Date.parse('2026-12-10T09:59:50.000Z'),
          },
        ],
      },
      process: {
        rss: 200 * 1024 * 1024,
        heapTotal: 80 * 1024 * 1024,
        heapUsed: 50 * 1024 * 1024,
      },
    },
    ...overrides,
  };
}

describe('daemon-status-export', () => {
  it('formats structured summary and full diagnostics overview cleanly', () => {
    const summary = makeSummaryReport();
    const full = makeSummaryReport({
      detail: 'full',
      generatedAt: '2026-12-10T09:59:50.000Z',
      status: 'error',
      full: {
        sessions: [
          {
            sessionId: 'sess-1',
            workspaceCwd: '/work/demo',
            createdAt: '2026-12-10T09:00:00.000Z',
            displayName: 'Audit daemon status',
            clientCount: 1,
            subscriberCount: 1,
            attachCount: 1,
            pendingPromptCount: 0,
            pendingPermissionCount: 1,
            hasActivePrompt: true,
            lastEventId: 12,
            currentModelId: 'qwen3-coder',
          },
        ],
        acpConnections: [{ connectionIdPrefix: 'conn-1' }],
        workspace: {
          mcp: {
            status: 'ok',
            durationMs: 12,
            summary: { servers: 2, connected: 2 },
          },
          preflight: {
            status: 'error',
            durationMs: 25,
            error: { kind: 'error', message: 'ripgrep missing' },
          },
        },
        auth: {
          supportedDeviceFlowProviders: ['qwen'],
          pendingDeviceFlowCount: 0,
        },
      },
    });

    const text = formatDaemonDiagnosticsSummary({
      report: summary,
      fullReport: full,
      effectiveStatus: 'error',
      issues: [
        ...summary.issues,
        {
          code: 'preflight_error',
          severity: 'error',
          section: 'workspace.preflight',
          message: 'ripgrep missing',
        },
      ],
    });

    expect(text).toContain('Qwen Code Daemon Diagnostics');
    expect(text).toContain('Generated at: 2026-12-10T10:00:00.000Z');
    expect(text).toContain('Full report at: 2026-12-10T09:59:50.000Z');
    expect(text).toContain('Status: error (summary=warning, full=error)');
    expect(text).toContain('Version: 0.29.8');
    expect(text).toContain('PID: 4242 | Mode: http-bridge | Uptime: 1h 2m');
    expect(text).toContain(
      '[error] preflight_error (workspace.preflight): ripgrep missing',
    );
    expect(text).toContain(
      'State: ok | reason=none | loadRatio=0.72 | eventLoopLagP99Ms=14 ms',
    );
    expect(text).toContain(
      'Thresholds: loadEnter=2, loadExit=1.5, loadCorroborationLagEnter=250 ms, loadCorroborationLagExit=125 ms, lagEnter=1000 ms, lagExit=500 ms, sustain=3x2s',
    );
    expect(text).toContain(
      'Runtime memory: registeredWorkspaces=2, activeAcpChildren=1, pressure=normal',
    );
    expect(text).toContain('Stream occupancy: 4/204');
    expect(text).toContain(
      'GET /workspaces/:workspace/sessions | count=40 slow=2 max=610ms avg=42ms',
    );
    expect(text).toContain('Security: tokenConfigured=yes, requireAuth=yes');
    expect(text).toContain('sess-1 "Audit daemon status": activePrompt=yes');
    expect(text).toContain('mcp: ok (12ms) — servers=2, connected=2');
    expect(text).toContain('preflight: error (25ms) — error=ripgrep missing');
  });

  it('marks full diagnostics as not loaded when fullReport is absent', () => {
    const text = formatDaemonDiagnosticsSummary({
      report: makeSummaryReport(),
      effectiveStatus: 'ok',
      issues: [],
    });
    expect(text).toContain('Issues (0):\n  none');
    expect(text).toContain('Full diagnostics:\n  not loaded');
  });

  it('redacts tokens, headers, URL credentials, JWTs, API keys, and sensitive workspace summary keys', () => {
    const slackWebhookTail = ['T00000000', 'B00000000', 'X'.repeat(24)].join(
      '/',
    );
    const slackWebhookUrl = [
      'https://hooks.slack.com',
      'services',
      slackWebhookTail,
    ].join('/');
    const secrets = [
      'super-secret-bearer-token-999',
      '0d4f2a9c8b7e6d5f4a3b2c1d0e9f8a7b',
      'bot-secret-token-abcdef1234',
      '53cr3tK3yM4terial',
      '00abcV3ryS3cret',
      'YIIZawYGKwYBBQUCoIIZ',
      '6629fae49393a05397450978507c4ef1',
      'dXNlcjpwYXNzd29yZA==',
      'myQuerySecret42',
      'urlpass123',
      'ghp_1234567890abcdefghij1234567890abcd',
      'sk-proj-1234567890abcdefghijklmnop',
      'xoxb-1234567890-abcdefghijk',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePayload123',
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'AKIAIOSFODNN7EXAMPLE',
      'FwoGZXIvYXdzEBYaDExampleSessionToken',
      'azureSasSignatureValue999',
      's3PresignedSigHex999',
      's3SessionTokenValue888',
      'gcsSignedUrlSig777',
      slackWebhookTail,
      'npm_1234567890abcdefghijklmnop',
      'deadbeef0123456789abcdef',
      'camelTok67890',
      'camelCliSec99',
      'plain_openai_secret_123',
      'mySecretPat98765',
      'ot98765',
      'os55555',
      'raw-env-secret-value',
      'sensitive-summary-value',
    ];

    const summary = makeSummaryReport({
      issues: [
        {
          code: 'channel_worker_exited',
          severity: 'error',
          message:
            'Auth failed: Authorization: Bearer super-secret-bearer-token-999 Authorization: QQBot 0d4f2a9c8b7e6d5f4a3b2c1d0e9f8a7b Authorization: Bot bot-secret-token-abcdef1234 Authorization: ApiKey 53cr3tK3yM4terial Authorization: SSWS 00abcV3ryS3cret Proxy-Authorization: Negotiate YIIZawYGKwYBBQUCoIIZ Authorization: Digest username="admin", realm="x", response="6629fae49393a05397450978507c4ef1" Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261210/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef0123456789abcdef Authorization: OAuth oauth_token="ot98765", oauth_signature="os55555" Basic dXNlcjpwYXNzd29yZA== https://alice:urlpass123@proxy.example/hook?access_token=myQuerySecret42 https://mySecretPat98765@github.com/org/repo.git',
        },
        {
          code: 'preflight_error',
          severity: 'warning',
          message: `Leaked ghp_1234567890abcdefghij1234567890abcd and sk-proj-1234567890abcdefghijklmnop and xoxb-1234567890-abcdefghijk and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePayload123 and aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY AKIAIOSFODNN7EXAMPLE aws_session_token=FwoGZXIvYXdzEBYaDExampleSessionToken OPENAI_API_KEY=plain_openai_secret_123 {"accessToken":"camelTok67890","clientSecret":"camelCliSec99"} //registry.npmjs.org/:_authToken=npm_1234567890abcdefghijklmnop ${slackWebhookUrl} https://blob.example/file?sv=2022-11-02&sig=azureSasSignatureValue999&X-Amz-Signature=s3PresignedSigHex999&X-Amz-Security-Token=s3SessionTokenValue888&X-Goog-Signature=gcsSignedUrlSig777`,
        },
      ],
    });
    const full = makeSummaryReport({
      detail: 'full',
      full: {
        sessions: [],
        acpConnections: [],
        workspace: {
          env: {
            status: 'warning',
            durationMs: 5,
            summary: {
              tokenConfigured: true,
              apiToken: 'sensitive-summary-value',
              note: 'QWEN_SERVER_TOKEN=raw-env-secret-value',
            },
          },
        },
        auth: {
          supportedDeviceFlowProviders: [],
          pendingDeviceFlowCount: 0,
        },
      },
    });

    const text = formatDaemonDiagnosticsSummary({
      report: summary,
      fullReport: full,
      effectiveStatus: 'error',
      issues: summary.issues,
      overloadHint: 'token=raw-env-secret-value',
    });

    for (const secret of secrets) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain('[REDACTED]]');
    // Non-secret boolean summary fields stay visible.
    expect(text).toContain('tokenConfigured=yes');
    expect(text).toContain('tokenConfigured=true');
    expect(
      redactDiagnosticText('Cookie: theme=dark; sid=very-secret-cookie-99'),
    ).toBe('Cookie: [REDACTED]');
    // Query-redacted tokens must not be double-processed into `[REDACTED]]`,
    // and benign strings must remain byte-identical.
    expect(redactDiagnosticText('https://example.test/p?token=secret123')).toBe(
      'https://example.test/p?token=[REDACTED]',
    );
    for (const benign of [
      'AWS_REGION=us-east-1',
      'https://example.test/p?signal=on&sig_alg=HS256',
      'tokenConfigured=true',
      'hooks.slack.com is unreachable',
    ]) {
      expect(redactDiagnosticText(benign)).toBe(benign);
    }
  });

  it('includes disk space mount summaries when runtime.diskSpace is reported', () => {
    const GIB = 1024 ** 3;
    const summary = makeSummaryReport({
      runtime: {
        ...makeSummaryReport().runtime,
        diskSpace: {
          enabled: true,
          level: 'warning',
          sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
          mounts: [
            {
              deviceKey: 'dev:1',
              probePath: '/home/dev',
              paths: ['/home/dev/.qwen'],
              roles: ['qwen_home'],
              level: 'warning',
              reason: 'bytes',
              freeBytes: 2 * GIB,
              totalBytes: 100 * GIB,
              freeRatio: 0.02,
              freeInodes: null,
              totalInodes: null,
              freeInodeRatio: null,
              warnEnterBytes: 5 * GIB,
              warnExitBytes: 6 * GIB,
              critEnterBytes: 1 * GIB,
              critExitBytes: 1.5 * GIB,
              warnEnterInodes: null,
              warnExitInodes: null,
              critEnterInodes: null,
              critExitInodes: null,
            },
          ],
        },
      },
    });
    const text = formatDaemonDiagnosticsSummary({
      report: summary,
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(text).toContain('Disk space:');
    expect(text).toContain('Level: warning | mounts=1');
    expect(text).toContain(
      '/home/dev [warning]: free=2.00 GiB / 100.00 GiB (bytes)',
    );
  });

  it('prefers the fresher fullReport for load admission and disk space, prints inode counts, marks unsampled load admission, and labels full fallback without summary=', () => {
    const GIB = 1024 ** 3;
    const staleSummary = makeSummaryReport({
      generatedAt: '2026-12-10T10:00:00.000Z',
    });
    const fresherFull = makeSummaryReport({
      detail: 'full',
      generatedAt: '2026-12-10T10:05:00.000Z',
      status: 'warning',
      runtime: {
        ...makeSummaryReport().runtime,
        loadAdmission: {
          enabled: true,
          overloaded: true,
          reason: 'cpu_load',
          loadRatio: 2.4,
          eventLoopLagP99Ms: 310,
          sampledAtMs: Date.parse('2026-12-10T10:04:58.000Z'),
        },
        diskSpace: {
          enabled: true,
          level: 'warning',
          sampledAtMs: Date.parse('2026-12-10T10:04:58.000Z'),
          mounts: [
            {
              deviceKey: 'dev:2',
              probePath: '/var/lib/docker',
              paths: ['/var/lib/docker'],
              roles: ['workspace'],
              level: 'warning',
              reason: 'inodes',
              freeBytes: 52 * GIB,
              totalBytes: 100 * GIB,
              freeRatio: 0.52,
              freeInodes: 8000,
              totalInodes: 1_000_000,
              freeInodeRatio: 0.008,
              warnEnterBytes: 5 * GIB,
              warnExitBytes: 6 * GIB,
              critEnterBytes: 1 * GIB,
              critExitBytes: 1.5 * GIB,
              warnEnterInodes: 50_000,
              warnExitInodes: 60_000,
              critEnterInodes: 10_000,
              critExitInodes: 15_000,
            },
          ],
        },
      },
    });

    const fresherText = formatDaemonDiagnosticsSummary({
      report: staleSummary,
      fullReport: fresherFull,
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(fresherText).toContain(
      'State: overloaded | reason=cpu_load | loadRatio=2.40 | eventLoopLagP99Ms=310 ms',
    );
    expect(fresherText).toContain(
      '/var/lib/docker [warning]: free=52.00 GiB / 100.00 GiB, inodes=8000/1000000 (0.8%) (inodes)',
    );

    const unsampledFullOnly = makeSummaryReport({
      detail: 'full',
      status: 'ok',
      runtime: {
        ...makeSummaryReport().runtime,
        loadAdmission: {
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0,
          eventLoopLagP99Ms: 0,
          sampledAtMs: 0,
        },
      },
    });
    const fallbackText = formatDaemonDiagnosticsSummary({
      report: unsampledFullOnly,
      fullReport: unsampledFullOnly,
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(fallbackText).toContain(
      'Status: warning (summary unavailable, full=ok)',
    );
    expect(fallbackText).not.toContain('summary=');
    expect(fallbackText).toContain('Sampled at: not yet sampled');
  });
});
