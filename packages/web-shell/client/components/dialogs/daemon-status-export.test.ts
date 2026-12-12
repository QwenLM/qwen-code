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
import { formatDiskDiagnosticsText } from './daemon-disk-copy';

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
    expect(fallbackText).toContain('State: ok | not yet sampled');
    expect(fallbackText).not.toContain('loadRatio=0.00');
  });

  it('redacts a sentinel secret at every redactDiagnosticText call site of the formatter', () => {
    const GIB = 1024 ** 3;
    // One distinct credential per call site, so removing any single wrapper
    // reds its own assertion instead of hiding behind a sibling site.
    const sentinels = {
      workspaceCwd: 'Bearer wsCwdSecret99',
      issueMessage: 'Bearer issueMsgSecret99',
      runtimeError: 'Bearer runtimeErrSecret99',
      channelWorkerError: 'Bearer chanWorkerSecret99',
      overloadHint: 'Bearer overloadHintSecret99',
      probePath: 'Bearer probePathSecret99',
      slowRoute: 'Bearer slowRouteSecret99',
      displayName: 'Bearer displayNameSecret99',
      summaryValue: 'Bearer summaryValSecret99',
      sectionError: 'Bearer sectionErrSecret99',
    };
    const base = makeSummaryReport();
    const report = makeSummaryReport({
      daemon: { ...base.daemon, workspaceCwd: sentinels.workspaceCwd },
      issues: [
        {
          code: 'pending_permissions',
          severity: 'warning',
          message: sentinels.issueMessage,
        },
      ],
      runtime: {
        ...base.runtime,
        error: sentinels.runtimeError,
        channelWorker: {
          ...base.runtime.channelWorker!,
          error: sentinels.channelWorkerError,
        },
        channelWorkers: [
          {
            workspaceCwd: '/work/demo',
            workspaceId: 'ws-1',
            enabled: true,
            state: 'ready',
            channels: ['github'],
          },
        ],
        nativeScanner: {
          available: true,
          disabled: false,
          sessionScanShipped: true,
          retired: false,
          retiredReason: null,
        },
        diskSpace: {
          enabled: true,
          level: 'warning',
          sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
          mounts: [
            {
              deviceKey: 'dev:1',
              probePath: sentinels.probePath,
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
        metrics: {
          series: [],
          slowRoutes: [
            {
              route: sentinels.slowRoute,
              count: 3,
              slowCount: 1,
              maxMs: 500,
              avgMs: 40,
              lastSeenAtMs: Date.parse('2026-12-10T09:59:50.000Z'),
            },
          ],
        },
      },
    });
    const fullReport = makeSummaryReport({
      detail: 'full',
      full: {
        sessions: [
          {
            sessionId: 'sess-1',
            workspaceCwd: '/work/demo',
            createdAt: '2026-12-10T09:00:00.000Z',
            displayName: sentinels.displayName,
            clientCount: 1,
            subscriberCount: 1,
            attachCount: 1,
            pendingPromptCount: 0,
            pendingPermissionCount: 0,
            hasActivePrompt: false,
            lastEventId: 1,
          },
        ],
        acpConnections: [],
        workspace: {
          env: {
            status: 'warning',
            durationMs: 5,
            summary: { note: sentinels.summaryValue },
          },
          preflight: {
            status: 'error',
            durationMs: 9,
            error: { kind: 'error', message: sentinels.sectionError },
          },
        },
        auth: {
          supportedDeviceFlowProviders: [],
          pendingDeviceFlowCount: 0,
        },
      },
    });

    const text = formatDaemonDiagnosticsSummary({
      report,
      fullReport,
      effectiveStatus: 'error',
      issues: report.issues,
      overloadHint: sentinels.overloadHint,
    });

    const expectedSectionLabels: Record<keyof typeof sentinels, string> = {
      workspaceCwd: 'Workspace: Bearer [REDACTED]',
      issueMessage: '[warning] pending_permissions: Bearer [REDACTED]',
      runtimeError: 'Runtime error: Bearer [REDACTED]',
      channelWorkerError: 'Channel worker:',
      overloadHint: 'Hint: Bearer [REDACTED]',
      probePath: 'Bearer [REDACTED] [warning]:',
      slowRoute: 'Bearer [REDACTED] | count=3',
      displayName: 'sess-1 "Bearer [REDACTED]"',
      summaryValue: 'note=Bearer [REDACTED]',
      sectionError: 'error=Bearer [REDACTED]',
    };
    for (const [site, sentinel] of Object.entries(sentinels)) {
      expect(text, `call site ${site} must render its redacted line`).toContain(
        expectedSectionLabels[site as keyof typeof sentinels],
      );
      expect(
        text,
        `call site ${site} must redact its credential`,
      ).not.toContain(sentinel);
    }
    expect(text).toContain('Workspace channel workers: 1 group(s)');
    expect(text).toContain(
      'Native scanner: available=yes, disabled=no, shipped=yes',
    );
  });

  it('redacts provider and registry shapes that no sibling rule covers, and the JSON/quoted/any-scheme entrances', () => {
    const googleApiKey = ['AIzaSy', 'D-9tSrke72PouQMnMX-a7eZSW0jkFMBWY'].join(
      '',
    );
    const stripeKey = ['sk_live_', '51H8xQ2LkdIwHu7ix7bWZ'].join('');
    const pemBlock = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEpAIBAAKCAQEAsecretPemBody123',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    // Each shape is chosen so ONLY its own rule can redact it: a bare npm token
    // (no `_authToken=` wrapper), a non-AKIA access key id, and a non-npm
    // `_authToken` value.
    const shapes: Array<[string, string]> = [
      ['bare npm token', 'npm_abcdefghijklmnopqrstuvwx'],
      ['non-AKIA access key id', 'aws_access_key_id=ASIASHORTbutNotProvider99'],
      ['non-npm _authToken', '_authToken=plainRegistrySecret99'],
      ['Google API key', `pasted: ${googleApiKey}`],
      ['Stripe live key', `spent: ${stripeKey}`],
      ['PEM private key block', pemBlock],
      ['JSON authorization', '{"authorization":"ApiKey 53cr3tK3yM4terial"}'],
      [
        'JSON proxy-authorization',
        '{"proxy-authorization":"ApiKey 53cr3tK3yM4terial"}',
      ],
      ['JSON set-cookie', '{"set-cookie":"sid=S3cr3tV4lu3Abc; HttpOnly"}'],
      [
        'quoted scheme credential',
        'Authorization: ApiKey "quoted-secret-value-42"',
      ],
      ['apostrophe inside quotes', '{"password":"it\'s-a-secret"}'],
      ['dangling quoted value', 'access_token="danglingSecret99'],
      ['JSON-escaped quotes', '\\"access_token\\":\\"escJsonSecret99\\"'],
      [
        'percent-encoded query param',
        'https://h/p?foo=1%26access_token%3DpctSecret99%26bar=2',
      ],
      [
        'plural and camel keys',
        'credentials: credSec99 apiKeys=akSec99 AccountKey=accSec99',
      ],
      ['redis userinfo', 'redis://default:s3cretPassw0rd@cache.internal:6379'],
      ['postgres userinfo', 'postgres://u:pgSecretPass99@db.internal:5432'],
      // Scheme-bearing values under the non-Authorization auth headers: the
      // generic key/value rule would redact the scheme word and leave the
      // credential, so these pin the auth-header vocabulary itself.
      ['x-api-key with scheme', 'x-api-key: ApiKey xApiKeySecret99'],
      ['x-auth-token with scheme', 'x-auth-token: Bearer xAuthTokenSecret99'],
      [
        'dingtalk header with scheme',
        'x-acs-dingtalk-access-token: Bearer dtSchemeSecret99',
      ],
      // A JSON value with an escaped quote must be consumed whole, not truncated
      // at the escape and left with a leaking tail.
      ['escaped inner quote', '{"token":"esc\\"QuoteSecret99"}'],
      // Non-scheme token followed by a newline must NOT be promoted to a scheme.
      [
        'AUTHORIZATION= token before newline',
        'AUTHORIZATION=abcdef123456\nrest of dump',
      ],
      [
        'Authorization raw token before status line',
        'Authorization: dXNlcjpwYXNz\n503 Service Unavailable',
      ],
      // A credential on the line after a foldable scheme word is still redacted,
      // including short digit-free base64 obs-folded values (`dXNlcjpwYXNz` =
      // base64('user:pass')) and tab-folded siblings.
      ['scheme then newline', 'Authorization: Bearer\nnewlineSecret99'],
      ['quoted short after newline', 'Authorization: Bearer\n"shortSecret"'],
      [
        'obs-folded short basic token',
        'Authorization: Basic\r\n  dXNlcjpwYXNz',
      ],
      ['tab-folded short basic token', 'Authorization: Basic\n\tdXNlcjpwYXNz'],
      [
        'obs-folded short basic token with trailing note',
        'Authorization: Basic\r\n  dXNlcjpwYXNz (rejected)',
      ],
      // A compound name longer than any fixed segment count is still a secret
      // key; counting segments used to exempt it.
      ['long compound key', 'A_B_C_D_E_F_G_H_I_J_TOKEN=elevenSegSecret99'],
      // `key => value` is the same assignment as `key = value`.
      ['arrow assignment', 'token => "arrowSecret99"'],
      // Trailing auth params inside structured auth schemes handle colon/arrow.
      [
        'digest response colon',
        'Authorization: Digest realm="x", response: "respColonSecret99"',
      ],
      [
        'digest response arrow',
        'Authorization: Digest realm="x", response => "respArrowSecret99"',
      ],
      // obs-fold with an unlisted scheme still carries a credential on the
      // indented continuation; only the indent disambiguates it from a bare
      // token followed by a top-level prose line.
      [
        'folded unlisted scheme',
        'Authorization: CustomScheme\n  foldedSecret99',
      ],
      // Credential names the repo's own authority treats as secret, including
      // the separator-less spellings and the camelCase AWS JSON field.
      ['pg env password', 'PGPASSWORD=hunter2Secret99'],
      ['mysql env pwd', 'MYSQL_PWD=hunter2Secret99'],
      ['json secretAccessKey', '{"secretAccessKey":"wJalrXUtnFEMISecret99"}'],
      // Only the segment rule covers these: JWT/COOKIE are neither in the
      // hyphen-suffix compound list nor in the explicit name list.
      ['env segment jwt', 'SESSION_JWT=segJwtSecret99'],
      ['env segment cookie', 'APP_COOKIE=segCookieSecret99'],
      // Whole-segment authority mirror: multi-segment prefixes and bare class
      // words. A single-prefix rule leaked every one of these.
      ['env multi-segment jwt', 'MY_APP_JWT=multiSegJwt99'],
      ['env multi-segment credential', 'SERVICE_APP_CREDENTIAL=multiSegCred99'],
      ['env multi-segment pat', 'CI_BOT_PAT=multiSegPat99'],
      ['env multi-segment cookie', 'MY_APP_COOKIE=multiSegCookie99'],
      ['env multi-segment pass', 'MY_APP_PASS=multiSegPass99'],
      ['env three-segment credential', 'FOO_BAR_CREDENTIAL=threeSegCred99'],
      ['env bare jwt', 'JWT=bareJwtSecret99'],
      ['env bare pat', 'PAT=barePatSecret99'],
      ['env bare pass', 'PASS=barePassSecret99'],
      ['env auth_sock', 'AUTH_SOCK=/tmp/authSockSecret99'],
      ['env auth_config', 'AUTH_CONFIG=/tmp/authConfigSecret99'],
      ['env suffix auth', 'MY_APP_AUTH=suffixAuthSecret99'],
      // The same authority names spelled with a colon or a quoted JSON key are
      // the same assignment: a provider error dump uses either, and the `=`-only
      // mirror leaked every one of these.
      ['colon multi-segment jwt', 'MY_APP_JWT: colonJwtSecret99'],
      ['colon multi-segment pat', 'CI_BOT_PAT: colonPatSecret99'],
      ['colon bare jwt', 'JWT: colonBareJwt99'],
      ['colon trailing segment', 'MY_APP_TOKEN_PROD: colonTrailSecret99'],
      ['colon suffix auth', 'MY_APP_AUTH: colonSuffixSecret99'],
      ['json multi-segment jwt', '{"MY_APP_JWT":"jsonJwtSecret99"}'],
      [
        'json multi-segment credential',
        '{"SERVICE_APP_CREDENTIAL":"jsonCredSecret99"}',
      ],
      ['json bare jwt', '{"JWT":"jsonBareJwt99"}'],
      ['json trailing segment', '{"MY_APP_TOKEN_PROD":"jsonTrailSecret99"}'],
      // The authority marks the WHOLE connection string secret. An opaque value
      // carries no `user:pass@` for the URL userinfo rule to catch.
      ['db url opaque', 'DATABASE_URL=dbUrlSecret99'],
      ['db url colon', 'DATABASE_URL: dbUrlColonSecret99'],
      ['db uri json', '{"REDIS_URI":"redisUriSecret99"}'],
      ['mongo url export', 'export MONGO_URL=mongoUrlSecret99'],
      ['mongodb uri', 'MONGODB_URI=mongoDbUriSecret99'],
      ['postgres url', 'POSTGRES_URL=pgUrlSecret99'],
      ['mysql uri', 'MYSQL_URI=mysqlUriSecret99'],
      ['pg uri', 'PG_URI=pgUriSecret99'],
      ['db url camel json', '{"databaseUrl":"camelDbUrlSecret99"}'],
      ['db uri camel colon', 'redisUri: camelRedisUri99'],
      // A hyphenated access key is a credential; `sort-key` stays benign because
      // the compound rule still requires an underscore before `key`.
      ['hyphenated access key', 'access-key=hyphenAccessKey99'],
      // The authority puts no limit on segment count. A four-segment bound on
      // the mirror leaked every one of these in all three entrances.
      ['bare word five tails', 'TOKEN_A_B_C_D_E=tailFiveSecret99'],
      ['bare word five tails colon', 'JWT_A_B_C_D_E: tailFiveColon99'],
      [
        'multi-prefix eight tails',
        'MY_APP_TOKEN_A_B_C_D_E_F_G_H=tailEightSecret99',
      ],
      ['eight prefixes', 'A_B_C_D_E_F_G_H_JWT=eightPrefixSecret99'],
      ['eight prefixes json', '{"A_B_C_D_E_F_G_H_COOKIE":"eightPrefixJson99"}'],
      // A wrapped Digest/SigV4 header keeps its credentials on folded
      // continuation lines; the structured-auth clause must cross them.
      [
        'folded digest params',
        'Authorization: Digest username="u",\n response="foldedRespSecret99",\n cnonce="foldedCnonce99"',
      ],
      [
        'folded sigv4 signature',
        'Authorization: AWS4-HMAC-SHA256\n Credential=AKIAIOSFODNN7EXAMPLE,\n Signature=foldedSigSecret99',
      ],
      // Assignment-separated fold: the "scheme" slot IS the credential, so the
      // prose bail-out must not reinstate it.
      [
        'assignment fold prose',
        'AUTHORIZATION=foldAssignSecret99\n rest of dump',
      ],
      // A listed scheme's bare credential runs to end of line: the tail of a
      // multi-word dump must not survive, and a bracket must not be left behind.
      [
        'multi-word bearer tail',
        'Authorization: Bearer tailWordSecret99 moreTailSecret99',
      ],
      ['bracketed bearer value', 'Authorization: Bearer bracketSecret99[0]'],
      [
        'basic multi-word tail',
        'Authorization: Basic dXNlcjpwYXNz basicTailSecret99',
      ],
      // A cut-off quote must terminate at end of LINE: with more log lines after
      // it the dangling branch previously matched nothing and leaked verbatim.
      [
        'dangling quote followed by another line',
        'access_token="danglingLineSecret99\nnext log line',
      ],
    ];
    const secrets = [
      'npm_abcdefghijklmnopqrstuvwx',
      'ASIASHORTbutNotProvider99',
      'plainRegistrySecret99',
      googleApiKey,
      stripeKey,
      'MIIEpAIBAAKCAQEAsecretPemBody123',
      '53cr3tK3yM4terial',
      'S3cr3tV4lu3Abc',
      'quoted-secret-value-42',
      "it's-a-secret",
      'danglingSecret99',
      'escJsonSecret99',
      'pctSecret99',
      'credSec99',
      'akSec99',
      'accSec99',
      's3cretPassw0rd',
      'pgSecretPass99',
      'xApiKeySecret99',
      'xAuthTokenSecret99',
      'dtSchemeSecret99',
      'QuoteSecret99',
      'abcdef123456',
      'newlineSecret99',
      'shortSecret',
      'dXNlcjpwYXNz',
      'elevenSegSecret99',
      'arrowSecret99',
      'respColonSecret99',
      'respArrowSecret99',
      'foldedSecret99',
      'hunter2Secret99',
      'wJalrXUtnFEMISecret99',
      'danglingLineSecret99',
      'segJwtSecret99',
      'segCookieSecret99',
      'multiSegJwt99',
      'multiSegCred99',
      'multiSegPat99',
      'multiSegCookie99',
      'multiSegPass99',
      'threeSegCred99',
      'bareJwtSecret99',
      'barePatSecret99',
      'barePassSecret99',
      'authSockSecret99',
      'authConfigSecret99',
      'suffixAuthSecret99',
      'foldedRespSecret99',
      'foldedCnonce99',
      'foldedSigSecret99',
      'foldAssignSecret99',
      'tailWordSecret99',
      'moreTailSecret99',
      'bracketSecret99',
      'basicTailSecret99',
      'colonJwtSecret99',
      'colonPatSecret99',
      'colonBareJwt99',
      'colonTrailSecret99',
      'colonSuffixSecret99',
      'jsonJwtSecret99',
      'jsonCredSecret99',
      'jsonBareJwt99',
      'jsonTrailSecret99',
      'dbUrlSecret99',
      'dbUrlColonSecret99',
      'redisUriSecret99',
      'mongoUrlSecret99',
      'mongoDbUriSecret99',
      'pgUrlSecret99',
      'mysqlUriSecret99',
      'pgUriSecret99',
      'hyphenAccessKey99',
      'camelDbUrlSecret99',
      'camelRedisUri99',
      'tailFiveSecret99',
      'tailFiveColon99',
      'tailEightSecret99',
      'eightPrefixSecret99',
      'eightPrefixJson99',
      'Sup3rS3cret',
    ];
    for (const [label, input] of shapes) {
      const out = redactDiagnosticText(input);
      for (const secret of secrets) {
        expect(out, `${label} must not leak ${secret}`).not.toContain(secret);
      }
      expect(
        out,
        `${label} must not leave a double-bracket artifact`,
      ).not.toContain('[REDACTED]]');
    }
    // The scheme word survives a single-token credential, and a bracketed value
    // leaves no stray bracket behind.
    expect(
      redactDiagnosticText('Authorization: Bearer bracketSecret99[0]'),
    ).toBe('Authorization: Bearer [REDACTED]');
    expect(
      redactDiagnosticText(
        'Authorization: Bearer tailWordSecret99 moreTailSecret99',
      ),
    ).toBe('Authorization: Bearer [REDACTED]');
    expect(
      redactDiagnosticText(
        'Authorization: dXNlcjpwYXNz\n503 Service Unavailable',
      ),
    ).toBe('Authorization: [REDACTED]\n503 Service Unavailable');
    // An unlisted scheme is not trusted to be a visible mechanism word, so the
    // whole credential (scheme + folded value) is redacted; a following
    // top-level log line stays behind untouched.
    expect(
      redactDiagnosticText('Authorization: CustomScheme\n  foldedSecret99'),
    ).toBe('Authorization: [REDACTED]');
    expect(
      redactDiagnosticText(
        'Authorization: CustomScheme\n  foldedSecret99\nnext log line',
      ),
    ).toBe('Authorization: [REDACTED]\nnext log line');
    // A scheme word with no value is a mechanism name, not a credential: the
    // word that says WHICH scheme failed must survive.
    expect(redactDiagnosticText('Authorization: Bearer')).toBe(
      'Authorization: Bearer',
    );
    expect(redactDiagnosticText('Authorization: Basic')).toBe(
      'Authorization: Basic',
    );
    // The colon and quoted-key entrances redact exactly like `=`, and a JSON
    // object keeps its shape (balanced quotes, no stray bracket).
    expect(redactDiagnosticText('MY_APP_JWT: colonJwtSecret99')).toBe(
      'MY_APP_JWT: [REDACTED]',
    );
    expect(redactDiagnosticText('{"MY_APP_JWT":"jsonJwtSecret99"}')).toBe(
      '{"MY_APP_JWT":"[REDACTED]"}',
    );
    expect(redactDiagnosticText('MY_APP_TOKEN_PROD: colonTrailSecret99')).toBe(
      'MY_APP_TOKEN_PROD: [REDACTED]',
    );
    // A connection string is secret as a whole. When an earlier pass already
    // redacted its userinfo, the value is consumed as one unit instead of
    // emitting a second marker and a stray `]`.
    expect(
      redactDiagnosticText(
        'DATABASE_URL=postgres://admin:Sup3rS3cret@db.internal:5432/app',
      ),
    ).toBe('DATABASE_URL=[REDACTED]');
    expect(
      redactDiagnosticText(
        'DATABASE_URL: postgres://admin:Sup3rS3cret@db.internal:5432/app',
      ),
    ).toBe('DATABASE_URL: [REDACTED]');
    expect(redactDiagnosticText('access-key=hyphenAccessKey99')).toBe(
      'access-key=[REDACTED]',
    );
    // Deliberate cost of mirroring the authority on every separator: a
    // colon-form key the authority marks secret is redacted even when its value
    // looks like a count or a path. `AUTH_SOCK=` was already redacted; the colon
    // spelling no longer differs.
    expect(redactDiagnosticText('pass: 12')).toBe('pass: [REDACTED]');
    expect(redactDiagnosticText('pat: 3')).toBe('pat: [REDACTED]');
    expect(redactDiagnosticText('AUTH_SOCK: /tmp/daemon.sock')).toBe(
      'AUTH_SOCK: [REDACTED]',
    );
    expect(redactDiagnosticText('AUTH_CONFIG: /etc/daemon/config')).toBe(
      'AUTH_CONFIG: [REDACTED]',
    );
    // Ordinary prose and diagnostic facts must stay byte-identical.
    for (const benign of [
      'Basic authentication failed',
      'Bearer token expired, please re-authenticate',
      'Authorization header missing from request',
      'POST /v1/chat failed: response=503 after 3 attempts',
      'the last response=500 from the daemon',
      'username=alice',
      'pwd=/work/demo',
      'sort-key: partition42',
      'tokenizer: foo',
      'secretary=hello',
      'keyword: value',
      'monkey=business',
      'the password policy requires rotation',
      '/password/reset requested',
      // Prose lines and next-line headers after a bare scheme stay intact.
      'Authorization: Bearer\nStatus: ok',
      'Authorization: Bearer\nprocessing request',
      'Authorization: Bearer\n  processing request',
      'Authorization: Basic\r\n  Content-Type: application/json',
      // The prose guard covers the UNLISTED-scheme fold too: an indented
      // continuation that is prose or a header is a wrapped log line, not a
      // credential, even though the scheme is not on the whitelist.
      'Authorization: CustomScheme\n  processing request',
      'Authorization: CustomScheme\r\n  Content-Type: application/json',
      // Prose that merely mentions a structured-auth scheme word is not an auth
      // header: its status code / grant error must survive for triage.
      'OAuth login failed: response=401',
      'oauth token refresh failed, response=invalid_grant',
      'workspace digest mismatch: response=409',
      // Names the authority does NOT mark secret stay readable in every
      // spelling: a plural credential word is not a whole segment, and
      // `AUTH`/`KEY` only qualify at the END of the name.
      'TOKENS_LIMIT=100000',
      'CREDENTIALS_SUPPORTED=2',
      'TOKENS_LIMIT: 100000',
      'SORT_KEY_PREFIX=partition42',
      'SORT_KEY_PREFIX: partition42',
      'MY_APP_TOKENIZER: foo',
      'SESSION_TOKENS_LIMIT=100000',
      'MY_APP_AUTHS=2',
    ]) {
      expect(redactDiagnosticText(benign)).toBe(benign);
    }

    // End-to-end through formatDaemonDiagnosticsSummary: a folded Basic
    // credential in an issue message must never survive into copied output.
    const foldedIssueSummary = makeSummaryReport({
      issues: [
        {
          code: 'channel_worker_exited',
          severity: 'error',
          message:
            'Upstream failed with Authorization: Basic\r\n  dXNlcjpwYXNz',
        },
      ],
    });
    const foldedExport = formatDaemonDiagnosticsSummary({
      report: foldedIssueSummary,
      effectiveStatus: 'error',
      issues: foldedIssueSummary.issues,
    });
    expect(foldedExport).not.toContain('dXNlcjpwYXNz');
    expect(foldedExport).toContain('Authorization: Basic [REDACTED]');
  });

  it('takes logging mode, health, and counts from the fresher report without mixing stale full-only log fields', () => {
    const staleFull = makeSummaryReport({
      detail: 'full',
      generatedAt: '2026-12-10T10:00:00.000Z',
      daemon: {
        ...makeSummaryReport().daemon,
        logMode: 'stable',
        logHealth: 'ok',
        logDroppedRecords: 1234,
        logIssues: ['init_failed'],
      },
    });
    const fresherSummary = makeSummaryReport({
      generatedAt: '2026-12-10T10:05:00.000Z',
      daemon: {
        ...makeSummaryReport().daemon,
        logMode: 'fallback',
        logHealth: 'degraded',
      },
    });
    const text = formatDaemonDiagnosticsSummary({
      report: fresherSummary,
      fullReport: staleFull,
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(text).toContain('Logging: mode=fallback, health=degraded');
    expect(text).not.toContain('mode=stable');
    expect(text).not.toContain('health=ok');
    expect(text).not.toContain('droppedRecords=1234');
    expect(text).not.toContain('init_failed');
  });

  it('prints droppedRecords and log issues when the full report is the fresher source', () => {
    // Positive counterpart of the stale-full case above: these two fields exist
    // only in `detail=full`, so the full report must be the newer one. Without
    // this, deleting both logParts entries would leave the suite green while the
    // paste loses the only evidence that the log writer is dropping records.
    const olderSummary = makeSummaryReport({
      generatedAt: '2026-12-10T10:00:00.000Z',
      daemon: {
        ...makeSummaryReport().daemon,
        logMode: 'stable',
        logHealth: 'ok',
      },
    });
    const fresherFull = makeSummaryReport({
      detail: 'full',
      generatedAt: '2026-12-10T10:05:00.000Z',
      daemon: {
        ...makeSummaryReport().daemon,
        logMode: 'fallback',
        logHealth: 'degraded',
        logDroppedRecords: 1234,
        logIssues: ['init_failed'],
      },
    });
    const text = formatDaemonDiagnosticsSummary({
      report: olderSummary,
      fullReport: fresherFull,
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(text).toContain('Logging: mode=fallback, health=degraded');
    expect(text).toContain('droppedRecords=1234');
    expect(text).toContain('issues=init_failed');
  });

  it('keeps the summary as the live source on tied and unparseable timestamps', () => {
    // The comparator is shared with the dialog's overload-source arbitration:
    // a tie or a missing/invalid summary timestamp must NOT silently flip the
    // clipboard to the cached full report only because that one parses.
    const base = makeSummaryReport();
    const liveLoad = {
      enabled: true,
      overloaded: true,
      reason: 'cpu_load' as const,
      loadRatio: 2.8,
      eventLoopLagP99Ms: 320,
      sampledAtMs: 2_000,
    };
    const staleLoad = {
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0.1,
      eventLoopLagP99Ms: 5,
      sampledAtMs: 1_000,
    };
    for (const generatedAt of ['2026-12-10T10:00:00.000Z', 'not-a-date']) {
      const text = formatDaemonDiagnosticsSummary({
        report: {
          ...base,
          generatedAt,
          runtime: { ...base.runtime, loadAdmission: liveLoad },
        },
        fullReport: {
          ...base,
          detail: 'full',
          generatedAt: '2026-12-10T10:00:00.000Z',
          runtime: { ...base.runtime, loadAdmission: staleLoad },
        },
        effectiveStatus: 'warning',
        issues: [],
      });
      expect(text).toContain('State: overloaded');
      expect(text).toContain('loadRatio=2.80');
      expect(text).not.toContain('loadRatio=0.10');

      // Same timestamps, but the summary poll failed: the dialog's card falls
      // back to the last coherent full report, so the clipboard must too —
      // otherwise a pasted report shows a healthier load than the operator sees.
      const errored = formatDaemonDiagnosticsSummary({
        report: {
          ...base,
          generatedAt,
          runtime: { ...base.runtime, loadAdmission: liveLoad },
        },
        fullReport: {
          ...base,
          detail: 'full',
          generatedAt: '2026-12-10T10:00:00.000Z',
          runtime: { ...base.runtime, loadAdmission: staleLoad },
        },
        effectiveStatus: 'warning',
        issues: [],
        summaryErrored: true,
      });
      expect(errored).toContain('loadRatio=0.10');
      expect(errored).not.toContain('loadRatio=2.80');
    }
    // A strictly newer valid full timestamp still wins the same comparator.
    const newerFull = formatDaemonDiagnosticsSummary({
      report: {
        ...base,
        generatedAt: '2026-12-10T10:00:00.000Z',
        runtime: { ...base.runtime, loadAdmission: liveLoad },
      },
      fullReport: {
        ...base,
        detail: 'full',
        generatedAt: '2026-12-10T10:05:00.000Z',
        runtime: { ...base.runtime, loadAdmission: staleLoad },
      },
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(newerFull).toContain('loadRatio=0.10');
    expect(newerFull).not.toContain('loadRatio=2.80');
  });

  it('prefers the fresher summary over a stale fullReport for load admission, disk space, and slow routes', () => {
    const GIB = 1024 ** 3;
    const staleFull = makeSummaryReport({
      detail: 'full',
      generatedAt: '2026-12-10T10:00:00.000Z',
      runtime: {
        ...makeSummaryReport().runtime,
        loadAdmission: {
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0.1,
          eventLoopLagP99Ms: 5,
          sampledAtMs: Date.parse('2026-12-10T09:59:58.000Z'),
        },
        diskSpace: {
          enabled: true,
          level: 'ok',
          sampledAtMs: Date.parse('2026-12-10T09:59:58.000Z'),
          mounts: [
            {
              deviceKey: 'dev:stale',
              probePath: '/stale-mount',
              paths: ['/stale-mount'],
              roles: ['workspace'],
              level: 'ok',
              reason: null,
              freeBytes: 80 * GIB,
              totalBytes: 100 * GIB,
              freeRatio: 0.8,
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
        metrics: {
          series: [],
          slowRoutes: [
            {
              route: 'GET /stale-route',
              count: 1,
              slowCount: 1,
              maxMs: 300,
              avgMs: 300,
              lastSeenAtMs: Date.parse('2026-12-10T09:59:50.000Z'),
            },
          ],
        },
      },
    });
    const fresherSummary = makeSummaryReport({
      generatedAt: '2026-12-10T10:05:00.000Z',
      runtime: {
        ...makeSummaryReport().runtime,
        loadAdmission: {
          enabled: true,
          overloaded: true,
          reason: 'cpu_load',
          loadRatio: 2.8,
          eventLoopLagP99Ms: 320,
          sampledAtMs: Date.parse('2026-12-10T10:04:58.000Z'),
        },
        diskSpace: {
          enabled: true,
          level: 'warning',
          sampledAtMs: Date.parse('2026-12-10T10:04:58.000Z'),
          mounts: [
            {
              deviceKey: 'dev:fresh',
              probePath: '/fresh-mount',
              paths: ['/fresh-mount'],
              roles: ['workspace'],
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
        metrics: {
          series: [],
          slowRoutes: [
            {
              route: 'GET /fresh-route',
              count: 4,
              slowCount: 2,
              maxMs: 650,
              avgMs: 250,
              lastSeenAtMs: Date.parse('2026-12-10T10:04:55.000Z'),
            },
          ],
        },
      },
    });
    const text = formatDaemonDiagnosticsSummary({
      report: fresherSummary,
      fullReport: staleFull,
      effectiveStatus: 'warning',
      issues: [],
    });
    expect(text).toContain('loadRatio=2.80');
    expect(text).toContain('/fresh-mount [warning]');
    expect(text).toContain('GET /fresh-route');
    expect(text).not.toContain('loadRatio=0.10');
    expect(text).not.toContain('/stale-mount');
    expect(text).not.toContain('GET /stale-route');
  });

  it('marks an unsampled disk snapshot instead of presenting it as a measured host with no mounts', () => {
    const base = makeSummaryReport();
    const unsampled = makeSummaryReport({
      runtime: {
        ...base.runtime,
        diskSpace: {
          enabled: true,
          level: 'ok',
          sampledAtMs: 0,
          mounts: [],
        },
      },
    });
    const text = formatDaemonDiagnosticsSummary({
      report: unsampled,
      effectiveStatus: 'ok',
      issues: [],
    });
    expect(text).toContain('Disk space:');
    expect(text).toContain('Level: not yet sampled');
    expect(text).not.toContain('Level: ok | mounts=0');

    // Positive control: a genuinely sampled zero-mount host still reads as ok.
    const sampled = makeSummaryReport({
      runtime: {
        ...base.runtime,
        diskSpace: {
          enabled: true,
          level: 'ok',
          sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
          mounts: [],
        },
      },
    });
    expect(
      formatDaemonDiagnosticsSummary({
        report: sampled,
        effectiveStatus: 'ok',
        issues: [],
      }),
    ).toContain('Level: ok | mounts=0');

    // Partial cold-start sample (sampledAtMs 0 with mounts already read, e.g.
    // one critical device while a sibling threw EIO) must still print the mount.
    const partialCritical = makeSummaryReport({
      runtime: {
        ...base.runtime,
        diskSpace: {
          enabled: true,
          level: 'critical',
          sampledAtMs: 0,
          mounts: [
            {
              deviceKey: 'dev:1',
              probePath: '/home/dev',
              paths: ['/home/dev/.qwen'],
              roles: ['qwen_home'],
              level: 'critical',
              reason: 'bytes',
              freeBytes: 420 * 1024 ** 2,
              totalBytes: 200 * 1024 ** 3,
              freeRatio: (420 * 1024 ** 2) / (200 * 1024 ** 3),
              freeInodes: null,
              totalInodes: null,
              freeInodeRatio: null,
              warnEnterBytes: 5 * 1024 ** 3,
              warnExitBytes: 6 * 1024 ** 3,
              critEnterBytes: 1 * 1024 ** 3,
              critExitBytes: 1.5 * 1024 ** 3,
              warnEnterInodes: null,
              warnExitInodes: null,
              critEnterInodes: null,
              critExitInodes: null,
            },
          ],
        },
      },
    });
    const partialText = formatDaemonDiagnosticsSummary({
      report: partialCritical,
      effectiveStatus: 'error',
      issues: [],
    });
    expect(partialText).toContain(
      'Level: critical | mounts=1 (partial sample)',
    );
    expect(partialText).toContain('/home/dev [critical]');
  });

  it('annotates carried disk readings so the export agrees with the card about freshness', () => {
    const GIB = 1024 ** 3;
    const base = makeSummaryReport();
    const mount = {
      deviceKey: 'dev:1',
      probePath: '/home/dev',
      paths: ['/home/dev/.qwen'],
      roles: ['qwen_home'],
      level: 'warning' as const,
      reason: 'bytes' as const,
      freeBytes: 2 * GIB,
      totalBytes: 100 * GIB,
      freeRatio: 0.02,
      freeInodes: 400_000,
      totalInodes: 2_000_000,
      freeInodeRatio: 0.2,
      warnEnterBytes: 5 * GIB,
      warnExitBytes: 6 * GIB,
      critEnterBytes: 1 * GIB,
      critExitBytes: 1.5 * GIB,
      warnEnterInodes: 50_000,
      warnExitInodes: 60_000,
      critEnterInodes: 10_000,
      critExitInodes: 15_000,
      sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
      inodesSampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
    };
    const withDisk = (disk: Record<string, unknown>) =>
      makeSummaryReport({
        runtime: { ...base.runtime, diskSpace: disk as never },
      });
    const render = (disk: Record<string, unknown>) =>
      formatDaemonDiagnosticsSummary({
        report: withDisk(disk),
        effectiveStatus: 'warning',
        issues: [],
      });

    // A tick after a completed sample where this device's probe failed.
    const carried = render({
      enabled: true,
      level: 'warning',
      sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
      tickSampledAtMs: Date.parse('2026-12-10T10:00:29.000Z'),
      mounts: [mount],
    });
    expect(carried).toContain(
      'Level: warning | mounts=1 (no reading since 2026-12-10T09:59:59.000Z; last attempt 2026-12-10T10:00:29.000Z)',
    );
    expect(carried).toContain(
      '/home/dev [warning] [last real reading 2026-12-10T09:59:59.000Z]',
    );

    // Bytes re-read, inode figures carried: only the inode segment is stale.
    const inodeCarried = render({
      enabled: true,
      level: 'warning',
      sampledAtMs: Date.parse('2026-12-10T10:00:29.000Z'),
      tickSampledAtMs: Date.parse('2026-12-10T10:00:29.000Z'),
      mounts: [
        {
          ...mount,
          sampledAtMs: Date.parse('2026-12-10T10:00:29.000Z'),
        },
      ],
    });
    expect(inodeCarried).toContain(
      '[inodes last read 2026-12-10T09:59:59.000Z]',
    );
    expect(inodeCarried).not.toContain('last real reading');
    expect(inodeCarried).toContain('Level: warning | mounts=1\n');
  });

  it('keeps IEC binary units for disk figures while the card copy stays compact', () => {
    const GIB = 1024 ** 3;
    const base = makeSummaryReport();
    const snapshot = {
      enabled: true,
      level: 'warning' as const,
      sampledAtMs: Date.parse('2026-12-10T09:59:59.000Z'),
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/home/dev',
          paths: ['/home/dev/.qwen'],
          roles: ['qwen_home'],
          level: 'warning' as const,
          reason: 'bytes' as const,
          freeBytes: 2.1 * GIB,
          totalBytes: 100 * GIB,
          freeRatio: 0.021,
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
    };
    const exported = formatDaemonDiagnosticsSummary({
      report: makeSummaryReport({
        runtime: { ...base.runtime, diskSpace: snapshot },
      }),
      effectiveStatus: 'warning',
      issues: [],
    });
    // Deliberate divergence: the toolbar export prints IEC units for every
    // figure, the card copy prints the compact alert presentation.
    expect(exported).toContain('free=2.10 GiB / 100.00 GiB');
    expect(formatDiskDiagnosticsText(snapshot)).toContain('2.1 GB / 100.0 GB');
    expect(exported).not.toContain('2.1 GB / 100.0 GB');
  });
});
