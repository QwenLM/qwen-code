/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  DEFAULT_RING_MAX_BYTES,
  DEFAULT_RING_SIZE,
} from '@qwen-code/acp-bridge/eventBus';
import { DEFAULT_COMPACTED_REPLAY_MAX_BYTES } from '@qwen-code/acp-bridge/replayWindowLimits';
import { describe, expect, it } from 'vitest';
import {
  buildFrontDoorRunQwenServeOptions,
  buildManagedLocalServeOptionsFromArgv,
  normalizeManagedLocalHostname,
  normalizeManagedLocalWorkspace,
  parseManagedLocalApprovalMode,
  resolveManagedLocalFrontDoorToken,
  validateManagedLocalFlags,
  validateManagedLocalFrontDoorConfig,
  type ManagedLocalCliArgv,
} from './managed-local-frontdoor-options.js';

function baseArgv(
  overrides: Partial<ManagedLocalCliArgv> = {},
): ManagedLocalCliArgv {
  return {
    port: 4170,
    hostname: '127.0.0.1',
    profile: 'default',
    managed: true,
    'load-admission': true,
    'max-pending-prompts-per-session': 5,
    'max-connections': 256,
    'event-ring-size': 2000,
    'event-ring-max-bytes': 16 * 1024 * 1024,
    'compacted-replay-max-bytes': 16 * 1024 * 1024,
    'require-auth': false,
    'enable-session-shell': false,
    web: true,
    open: false,
    'open-with-auth': false,
    'local-control': false,
    'http-bridge': true,
    'allow-private-auth-base-url': false,
    'experimental-paired-engines': false,
    'experimental-managed-agents': false,
    'experimental-managed-runtime-worker': false,
    'experimental-managed-runtime-auto-local': false,
    'managed-runtime-broker-require-tls': 'true',
    'external-tool-guard-mode': 'off',
    ...overrides,
  };
}

describe('managed-local front-door flag validation', () => {
  it('allows parity front-door flags for remote bind, TLS, auth, workspaces, tuning, and approval mode', () => {
    expect(() =>
      validateManagedLocalFlags([
        '--managed',
        '--managed-data-dir=/private/data',
        '--managed-approval-mode=auto-edit',
        '--hostname',
        '0.0.0.0',
        '--port=8443',
        '--tls-cert=/etc/tls/cert.pem',
        '--tls-key=/etc/tls/key.pem',
        '--allow-origin=https://app.example',
        '--token=custom-secret',
        '--require-auth',
        '--no-token-qr',
        '--workspace=/repo/one',
        '--workspace',
        '/repo/two',
        '--conversations-dir=/tmp/conversations',
        '--scratch-root=/tmp/scratch',
        '--openai-logging-dir=/tmp/openai-logs',
        '--event-ring-size=4000',
        '--event-ring-max-bytes=8388608',
        '--compacted-replay-max-bytes=8388608',
        '--max-journal-events=1000',
        '--max-journal-bytes=4194304',
        '--max-sessions=32',
        '--max-total-sessions=64',
        '--max-sessions-per-child=4',
        '--max-pending-prompts-per-session=8',
        '--max-connections=512',
        '--max-sse-connections=128',
        '--no-load-admission',
        '--memory-budget-mb=4096',
        '--memory-pressure-mode=off',
        '--child-heap-mode=admit',
        '--initialize-timeout-ms=20000',
        '--session-restore-timeout-ms=90000',
        '--session-reap-interval-ms=30000',
        '--session-idle-timeout-ms=900000',
        '--session-prompt-settled-close-grace-ms=45000',
        '--writer-idle-timeout-ms=30000',
        '--channel-idle-timeout-ms=60000',
        '--idle-acp-reclaim-after-ms=120000',
        '--prompt-deadline-ms=120000',
        '--permission-response-timeout-ms=60000',
        '--mcp-client-budget=12',
        '--mcp-budget-mode=enforce',
        '--rate-limit',
        '--rate-limit-prompt=20',
        '--rate-limit-mutation=40',
        '--rate-limit-read=200',
        '--rate-limit-window-ms=60000',
        '--web',
        '--http-bridge',
        '--load-admission',
        '--token-qr',
        '--no-open-with-auth',
        '--no-rate-limit',
        '--open-with-auth',
      ]),
    ).not.toThrow();
  });

  it('rejects conflicting execution modes and negated mandatory invariants', () => {
    for (const flag of [
      '--profile=hosted-harness',
      '--profile',
      '--hosted-harness-capability-digest=sha256:abc',
      '--no-web',
      '--web=false',
      '--no-require-auth',
      '--require-auth=false',
      '--no-http-bridge',
      '--http-bridge=false',
      '--managed-web-config=/tmp/web.json',
      '--oauth-config=/tmp/oauth.json',
      '--experimental-paired-engines',
      '--experimental-managed-agents',
      '--experimental-managed-runtime-worker',
      '--experimental-managed-runtime-auto-local',
      '--experimental-managed-runtime-url=http://127.0.0.1:9',
      '--experimental-managed-runtime-token=tok',
      '--managed-runtime-broker-url=http://127.0.0.1:9',
      '--managed-runtime-broker-token=tok',
      '--local-control',
      '--local-control-address=192.168.1.2',
      '--join=https://example.invalid/join',
      '--agent-host-server=https://example.invalid',
      '--agent-host-workspace-id=ws-1',
      '--enable-session-shell',
      '--external-tool-guard-mode=required',
      '--standby-only',
      '--standby-pool-size=1',
      '--standby-replenish=idle',
    ]) {
      expect(() => validateManagedLocalFlags(['--managed', flag])).toThrow(
        /not supported with --managed/u,
      );
    }
  });
});

describe('managed-local approval mode, token, hostname, and workspace helpers', () => {
  it('defaults approval mode to default, accepts auto-edit, and rejects yolo with Hosted Shell explanation', () => {
    expect(parseManagedLocalApprovalMode(undefined)).toBe('default');
    expect(parseManagedLocalApprovalMode('default')).toBe('default');
    expect(parseManagedLocalApprovalMode('AUTO-EDIT')).toBe('auto-edit');
    expect(() => parseManagedLocalApprovalMode('yolo')).toThrow(
      /Hosted Workspace Shell requires a deployment default of "default" or "auto-edit".*per session in WebShell/u,
    );
    expect(() => parseManagedLocalApprovalMode('plan')).toThrow(
      /Invalid --managed-approval-mode/u,
    );
    expect(() => parseManagedLocalApprovalMode('   ')).toThrow(
      /Invalid --managed-approval-mode/u,
    );
  });

  it('resolves front-door token precedence: --token > QWEN_SERVER_TOKEN > persisted publicToken', () => {
    expect(
      resolveManagedLocalFrontDoorToken(' flag-tok ', 'env-tok', 'state-tok'),
    ).toEqual({ token: 'flag-tok', source: 'flag' });
    expect(
      resolveManagedLocalFrontDoorToken(undefined, ' env-tok ', 'state-tok'),
    ).toEqual({ token: 'env-tok', source: 'env' });
    expect(
      resolveManagedLocalFrontDoorToken(undefined, '   ', 'state-tok'),
    ).toEqual({ token: 'state-tok', source: 'state' });
    expect(
      resolveManagedLocalFrontDoorToken(undefined, undefined, 'state-tok'),
    ).toEqual({ token: 'state-tok', source: 'state' });
    expect(() =>
      resolveManagedLocalFrontDoorToken('   ', 'env-tok', 'state-tok'),
    ).toThrow(/--token must not be empty/u);
  });

  it('normalizes hostname and multi-workspace arguments while rejecting empty values', () => {
    expect(normalizeManagedLocalHostname(undefined)).toBe('127.0.0.1');
    expect(normalizeManagedLocalHostname(' 0.0.0.0 ')).toBe('0.0.0.0');
    expect(() => normalizeManagedLocalHostname('   ')).toThrow(
      /--hostname must not be empty/u,
    );

    expect(normalizeManagedLocalWorkspace(undefined, '/fallback')).toBe(
      '/fallback',
    );
    expect(normalizeManagedLocalWorkspace([], '/fallback')).toBe('/fallback');
    expect(normalizeManagedLocalWorkspace(['/primary'], '/fallback')).toBe(
      '/primary',
    );
    expect(
      normalizeManagedLocalWorkspace(['/primary', '/secondary'], '/fallback'),
    ).toEqual(['/primary', '/secondary']);
    expect(() =>
      normalizeManagedLocalWorkspace(['/primary', '   '], '/fallback'),
    ).toThrow(/--workspace must not be empty/u);
  });
});

describe('buildManagedLocalServeOptionsFromArgv & buildFrontDoorRunQwenServeOptions', () => {
  it('forwards validated front-door options and enforces requireAuth + webShell invariants', () => {
    const managedOptions = buildManagedLocalServeOptionsFromArgv(
      baseArgv({
        port: 8443,
        hostname: '0.0.0.0',
        'managed-data-dir': '/private/data',
        'managed-approval-mode': 'auto-edit',
        token: 'custom-frontdoor-token',
        'tls-cert': '/etc/ssl/cert.pem',
        'tls-key': '/etc/ssl/key.pem',
        'allow-origin': ['https://app.example'],
        workspace: ['/repo/a', '/repo/b'],
        'scratch-root': '/tmp/qwen scratch',
        'openai-logging-dir': ['/tmp/old', '/tmp/openai'],
        'event-ring-size': 4000,
        'event-ring-max-bytes': 8 * 1024 * 1024,
        'max-journal-events': 500,
        'max-journal-bytes': 2 * 1024 * 1024,
        'max-sessions': 32,
        'max-total-sessions': 64,
        'max-sessions-per-child': 4,
        'memory-budget-mb': 4096,
        'idle-acp-reclaim-after-ms': 120000,
        'initialize-timeout-ms': 15000,
        'mcp-client-budget': 10,
        'rate-limit': true,
        'rate-limit-prompt': 15,
        'rate-limit-window-ms': 30000,
      }),
      {},
    );

    expect(managedOptions.approvalMode).toBe('auto-edit');
    expect(managedOptions.dataDirectory).toBe('/private/data');
    expect(managedOptions.openaiLoggingDir).toBe('/tmp/openai');
    expect(managedOptions.mcpBudgetMode).toBe('warn');

    const frontDoor = buildFrontDoorRunQwenServeOptions(
      managedOptions,
      'resolved-frontdoor-token',
      '/fallback-cwd',
    );
    expect(frontDoor).toMatchObject({
      port: 8443,
      hostname: '0.0.0.0',
      mode: 'http-bridge',
      token: 'resolved-frontdoor-token',
      requireAuth: true,
      serveWebShell: true,
      requireWebShell: true,
      tlsCert: '/etc/ssl/cert.pem',
      tlsKey: '/etc/ssl/key.pem',
      allowOrigins: ['https://app.example'],
      workspace: ['/repo/a', '/repo/b'],
      scratchRoot: '/tmp/qwen scratch',
      openaiLoggingDir: '/tmp/openai',
      eventRingSize: 4000,
      eventRingMaxBytes: 8 * 1024 * 1024,
      maxJournalEvents: 500,
      maxJournalBytes: 2 * 1024 * 1024,
      maxSessions: 32,
      maxTotalSessions: 64,
      maxSessionsPerChild: 4,
      memoryBudgetMb: 4096,
      idleAcpReclaimAfterMs: 120000,
      initializeTimeoutMs: 15000,
      mcpClientBudget: 10,
      mcpBudgetMode: 'warn',
      rateLimit: true,
      rateLimitPrompt: 15,
      rateLimitWindowMs: 30000,
    });
  });

  it('rejects unpaired TLS flags, out-of-range tuning options, and conflicting argv modes', () => {
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'tls-cert': '/only-cert.pem' }),
      ),
    ).toThrow(/--tls-cert and --tls-key must be specified together/u);
    let memoryBudgetError: unknown;
    try {
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'memory-budget-mb': 128 }),
      );
    } catch (error) {
      memoryBudgetError = error;
    }
    // The managed handler catch prepends `qwen serve: ` once; the validator must
    // throw the bare text so the operator never sees a doubled prefix.
    expect((memoryBudgetError as Error).message).toBe(
      '--memory-budget-mb must be an integer in [1024, 1048576].',
    );
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'mcp-budget-mode': 'enforce' }),
      ),
    ).toThrow(/--mcp-budget-mode=enforce requires --mcp-client-budget=N/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'rate-limit': true, 'rate-limit-window-ms': 500 }),
      ),
    ).toThrow(/--rate-limit-window-ms must be an integer >= 1000/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(baseArgv({ 'max-sessions': -1 })),
    ).toThrow(/Invalid maxSessions/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'max-connections': -1 }),
      ),
    ).toThrow(/Invalid maxConnections/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(baseArgv({ 'event-ring-size': 0 })),
    ).toThrow(/Invalid eventRingSize/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'initialize-timeout-ms': 0 }),
      ),
    ).toThrow(/Invalid initializeTimeoutMs/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ hostname: 'localhost:4170' }),
      ),
    ).toThrow(/looks like a "host:port"/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ hostname: '[2001:db8::1]:8080' }),
      ),
    ).toThrow(/brackets indicate an IPv6 literal/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ profile: 'hosted-harness' }),
      ),
    ).toThrow(/--profile is not supported with --managed/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(baseArgv({ web: false })),
    ).toThrow(/--no-web is not supported with --managed/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'experimental-paired-engines': true }),
      ),
    ).toThrow(/--experimental-paired-engines is not supported with --managed/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'managed-runtime-broker-url': 'http://127.0.0.1:9999' }),
      ),
    ).toThrow(/--managed-runtime-broker-url is not supported with --managed/u);
  });

  it('rejects a blank front-door bearer token', () => {
    const managedOptions = buildManagedLocalServeOptionsFromArgv(
      baseArgv(),
      {},
    );
    expect(() =>
      buildFrontDoorRunQwenServeOptions(managedOptions, ' ', '/fallback-cwd'),
    ).toThrow(/Front-door bearer token must not be empty/u);
  });

  it('rejects unpaired --tls-key and whitespace-only TLS paths', () => {
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'tls-key': '/only-key.pem' }),
      ),
    ).toThrow(/--tls-cert and --tls-key must be specified together/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'tls-cert': ' ', 'tls-key': ' ' }),
      ),
    ).toThrow(/--tls-cert must not be empty/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'tls-cert': '/cert.pem', 'tls-key': ' ' }),
      ),
    ).toThrow(/--tls-key must not be empty/u);
  });

  it('rejects empty --managed-data-dir and trims a padded path', () => {
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'managed-data-dir': ' ' }),
      ),
    ).toThrow(/--managed-data-dir must not be empty/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'managed-data-dir': '' }),
      ),
    ).toThrow(/--managed-data-dir must not be empty/u);
    expect(
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({ 'managed-data-dir': ' /private/data ' }),
      ),
    ).toMatchObject({ dataDirectory: '/private/data' });
    expect(
      buildManagedLocalServeOptionsFromArgv(baseArgv()).dataDirectory,
    ).toBeUndefined();
  });

  it('rejects --managed-data-dir containing the GIT_CEILING_DIRECTORIES delimiter', () => {
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        baseArgv({
          'managed-data-dir': `/private/data${path.delimiter}backup`,
        }),
      ),
    ).toThrow(/--managed-data-dir must not contain/u);
  });

  it('rejects repeated single-value options instead of crashing on an array', () => {
    for (const [flag, value] of [
      ['hostname', ['a', 'b']],
      ['token', ['t1', 't2']],
      ['tls-cert', ['/c1.pem', '/c2.pem']],
      ['tls-key', ['/k1.pem', '/k2.pem']],
      ['managed-approval-mode', ['default', 'auto-edit']],
      ['managed-data-dir', ['/d1', '/d2']],
      [
        'managed-db-url',
        ['jdbc:mysql://127.0.0.1:3306/a', 'jdbc:mysql://127.0.0.1:3306/b'],
      ],
      ['managed-db-username', ['u1', 'u2']],
      ['managed-db-password', ['p1', 'p2']],
      ['managed-db-password-file', ['/f1', '/f2']],
    ] as const) {
      expect(() =>
        buildManagedLocalServeOptionsFromArgv(
          baseArgv({ [flag]: value } as never),
        ),
      ).toThrow(new RegExp(`pass --${flag} once\\.`, 'u'));
    }
  });

  it('accepts --managed-db-* flags and forwards them into ManagedLocalServeOptions', () => {
    expect(() =>
      validateManagedLocalFlags([
        '--managed',
        '--managed-db-url=jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        '--managed-db-username',
        'qwen',
        '--managed-db-password-file',
        '/private/mysql.pw',
      ]),
    ).not.toThrow();

    const mapped = buildManagedLocalServeOptionsFromArgv(
      baseArgv({
        'managed-db-url': 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        'managed-db-username': 'qwen',
        'managed-db-password-file': '/private/mysql.pw',
      }),
    );
    expect(mapped).toMatchObject({
      databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
      databaseUsername: 'qwen',
      databasePasswordFile: '/private/mysql.pw',
    });
  });

  it('resolves rate-limit env vars through the shared validation pipeline', () => {
    const options = buildManagedLocalServeOptionsFromArgv(baseArgv(), {
      QWEN_SERVE_RATE_LIMIT: 'true',
      QWEN_SERVE_RATE_LIMIT_PROMPT: '7',
      QWEN_SERVE_RATE_LIMIT_WINDOW_MS: '15000',
    });
    expect(options).toMatchObject({
      rateLimit: true,
      rateLimitPrompt: 7,
      rateLimitWindowMs: 15000,
    });
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(baseArgv(), {
        QWEN_SERVE_RATE_LIMIT: '1',
        QWEN_SERVE_RATE_LIMIT_PROMPT: 'not-a-number',
      }),
    ).toThrow(/--rate-limit-prompt must be a positive integer/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(baseArgv(), {
        QWEN_SERVE_RATE_LIMIT: '1',
        QWEN_SERVE_RATE_LIMIT_WINDOW_MS: '500',
      }),
    ).toThrow(/--rate-limit-window-ms must be an integer >= 1000/u);
  });

  it('selects managed-only for team mode and rejects conflicting options', () => {
    validateManagedLocalFlags(['--managed', '--team']);
    const argv = baseArgv({
      team: true,
      'event-ring-size': DEFAULT_RING_SIZE,
      'event-ring-max-bytes': DEFAULT_RING_MAX_BYTES,
      'compacted-replay-max-bytes': DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
      'memory-pressure-mode': 'observe',
      'child-heap-mode': 'observe',
    });
    expect(buildManagedLocalServeOptionsFromArgv(argv)).toMatchObject({
      team: true,
      managedOnly: true,
    });
    expect(() =>
      validateManagedLocalFlags(['--managed', '--team=oops']),
    ).toThrow(/--team/u);
    for (const conflict of [
      ['--no-managed-only'],
      ['--managed-only', 'false'],
      ['--managed-only', 'FALSE'],
      ['--team', 'false'],
      ['--managed-only=false'],
      ['--managed-only=FALSE'],
      ['--managed-only=FaLsE', '--managed-only'],
    ]) {
      expect(() =>
        validateManagedLocalFlags(['--managed', '--team', ...conflict]),
      ).toThrow(/--team/u);
    }
    expect(() =>
      buildManagedLocalServeOptionsFromArgv({
        ...argv,
        'reset-local-storage': true,
      }),
    ).toThrow(/--team/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv({
        ...argv,
        'tls-cert': '/cert.pem',
        'tls-key': '/key.pem',
      }),
    ).toThrow(/--team supports loopback HTTP only/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv({
        ...argv,
        'allow-origin': ['https://app.example'],
      }),
    ).toThrow(/--allow-origin is not supported with --team/u);
  });

  it('allows pure Managed flags under --managed-only and rejects legacy Local Daemon flags fail-closed', () => {
    expect(() =>
      validateManagedLocalFlags([
        '--managed',
        '--managed-only',
        '--managed-data-dir=/private/data',
        '--managed-approval-mode=auto-edit',
        '--managed-db-url=jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        '--managed-db-username=qwen_user',
        '--managed-db-password=secret',
        '--managed-db-password-file=/private/data/mysql.pw',
        '--port=8443',
        '--hostname=0.0.0.0',
        '--tls-cert=/etc/tls/cert.pem',
        '--tls-key=/etc/tls/key.pem',
        '--allow-origin=https://app.example',
        '--token=custom-secret',
        '--require-auth',
        '--web',
        '--open',
        '--no-open',
        '--open-with-auth',
        '--no-open-with-auth',
        '--token-qr',
        '--no-token-qr',
      ]),
    ).not.toThrow();

    expect(() =>
      validateManagedLocalFlags([
        '--managed',
        '--managed-only=false',
        '--workspace=/repo/one',
      ]),
    ).not.toThrow();
    expect(() =>
      validateManagedLocalFlags([
        '--managed',
        '--no-managed-only',
        '--workspace=/repo/one',
      ]),
    ).not.toThrow();
    expect(() =>
      validateManagedLocalFlags(['--managed', '--managed-only=maybe']),
    ).toThrow(/Invalid --managed-only value/u);

    expect(() =>
      validateManagedLocalFlags([
        '--managed',
        '--backup-config',
        '/private/s.json',
      ]),
    ).not.toThrow();
    expect(() =>
      validateManagedLocalFlags(['--managed', '--no-backup-config']),
    ).toThrow(/not supported with --managed/);

    expect(() =>
      validateManagedLocalFlags([
        '--managed',
        '--managed-only',
        '--workspace=/repo/one',
        '--workspace',
        '/repo/two',
      ]),
    ).not.toThrow();
    const legacyFlags = [
      '--conversations-dir=/tmp/conversations',
      '--scratch-root=/tmp/scratch',
      '--openai-logging-dir=/tmp/openai-logs',
      '--http-bridge',
      '--max-sessions=32',
      '--max-total-sessions=64',
      '--max-sessions-per-child=4',
      '--max-pending-prompts-per-session=8',
      '--max-connections=512',
      '--max-sse-connections=128',
      '--event-ring-size=4000',
      '--event-ring-max-bytes=8388608',
      '--compacted-replay-max-bytes=8388608',
      '--max-journal-events=1000',
      '--max-journal-bytes=4194304',
      '--load-admission',
      '--no-load-admission',
      '--mcp-client-budget=12',
      '--mcp-budget-mode=enforce',
      '--memory-budget-mb=4096',
      '--memory-pressure-mode=off',
      '--child-heap-mode=admit',
      '--prompt-deadline-ms=120000',
      '--writer-idle-timeout-ms=30000',
      '--channel-idle-timeout-ms=60000',
      '--idle-acp-reclaim-after-ms=120000',
      '--initialize-timeout-ms=20000',
      '--session-restore-timeout-ms=90000',
      '--session-reap-interval-ms=30000',
      '--session-idle-timeout-ms=900000',
      '--session-prompt-settled-close-grace-ms=45000',
      '--permission-response-timeout-ms=60000',
      '--rate-limit',
      '--no-rate-limit',
      '--rate-limit-prompt=20',
      '--rate-limit-mutation=40',
      '--rate-limit-read=200',
      '--rate-limit-window-ms=60000',
    ];
    for (const flag of legacyFlags) {
      expect(() =>
        validateManagedLocalFlags(['--managed', '--managed-only', flag]),
      ).toThrow(/not supported with --managed-only.*legacy Local Daemon/u);
      expect(() =>
        validateManagedLocalFlags(['--managed', flag, '--managed-only']),
      ).toThrow(/not supported with --managed-only.*legacy Local Daemon/u);
    }

    const managedOnlyBaseArgv = (
      overrides: Partial<ManagedLocalCliArgv> = {},
    ) =>
      baseArgv({
        'managed-only': true,
        'event-ring-size': DEFAULT_RING_SIZE,
        'event-ring-max-bytes': DEFAULT_RING_MAX_BYTES,
        'compacted-replay-max-bytes': DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
        'memory-pressure-mode': 'observe',
        'child-heap-mode': 'observe',
        ...overrides,
      });

    const built = buildManagedLocalServeOptionsFromArgv(
      managedOnlyBaseArgv({
        port: 8443,
        hostname: '0.0.0.0',
        'managed-data-dir': '/private/data',
        'managed-approval-mode': 'auto-edit',
        'managed-db-url': 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
        'managed-db-username': 'qwen_user',
        'managed-db-password': 'secret',
        'managed-db-password-file': '/private/data/mysql.pw',
        token: 'custom-secret',
        'tls-cert': '/etc/ssl/cert.pem',
        'tls-key': '/etc/ssl/key.pem',
        'allow-origin': ['https://app.example'],
        'token-qr': false,
      }),
      { QWEN_SERVE_RATE_LIMIT: '1', QWEN_SERVE_RATE_LIMIT_PROMPT: 'bad' },
    );
    expect(built).toEqual({
      port: 8443,
      hostname: '0.0.0.0',
      managedOnly: true,
      approvalMode: 'auto-edit',
      dataDirectory: '/private/data',
      databaseUrl: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent',
      databaseUsername: 'qwen_user',
      databasePassword: 'secret',
      databasePasswordFile: '/private/data/mysql.pw',
      token: 'custom-secret',
      tlsCert: '/etc/ssl/cert.pem',
      tlsKey: '/etc/ssl/key.pem',
      allowOrigins: ['https://app.example'],
      tokenQr: false,
    });

    const workspace = ['/repo/a', '/repo/b'];
    expect(
      buildManagedLocalServeOptionsFromArgv(managedOnlyBaseArgv({ workspace }))
        .workspace,
    ).toEqual(workspace);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        managedOnlyBaseArgv({ workspace: [''] }),
      ),
    ).toThrow(/--workspace must not be empty/u);
    expect(() =>
      buildManagedLocalServeOptionsFromArgv(
        managedOnlyBaseArgv({ workspace: [' '] }),
      ),
    ).toThrow(/--workspace must not have leading or trailing whitespace/u);
    for (const badArgv of [
      managedOnlyBaseArgv({ 'scratch-root': '/tmp/scratch' }),
      managedOnlyBaseArgv({ 'max-sessions': 16 }),
      managedOnlyBaseArgv({ 'max-connections': 128 }),
      managedOnlyBaseArgv({ 'load-admission': false }),
      managedOnlyBaseArgv({ 'event-ring-size': DEFAULT_RING_SIZE + 1 }),
      managedOnlyBaseArgv({ 'memory-pressure-mode': 'off' }),
      managedOnlyBaseArgv({ 'child-heap-mode': 'admit' }),
      managedOnlyBaseArgv({ 'rate-limit': true }),
      managedOnlyBaseArgv({ 'rate-limit': false }),
      managedOnlyBaseArgv({ 'memory-budget-mb': 4096 }),
      managedOnlyBaseArgv({ 'standby-only': true }),
      managedOnlyBaseArgv({ 'standby-pool-size': 1 }),
      managedOnlyBaseArgv({ 'standby-replenish': 'idle' }),
    ]) {
      expect(() => buildManagedLocalServeOptionsFromArgv(badArgv)).toThrow(
        /not supported with --managed-only.*legacy Local Daemon/u,
      );
    }
  });

  it('rejects a programmatic scratch root in managed-only mode', () => {
    expect(() =>
      validateManagedLocalFrontDoorConfig({
        port: 4170,
        managedOnly: true,
        scratchRoot: '/tmp/scratch',
      }),
    ).toThrow(/--scratch-root is not supported with --managed-only/u);
  });

  it('accepts --channel in both --managed and --managed --managed-only without forwarding it to the legacy daemon', () => {
    expect(() =>
      validateManagedLocalFlags(['--managed', '--channel=feishu']),
    ).not.toThrow();
    expect(() =>
      validateManagedLocalFlags([
        '--managed',
        '--managed-only',
        '--channel',
        'all',
      ]),
    ).not.toThrow();

    const defaultManaged = buildManagedLocalServeOptionsFromArgv(
      baseArgv({ channel: ['feishu', 'ding'] }),
    );
    expect(defaultManaged.channelSelection).toEqual({
      mode: 'names',
      names: ['feishu', 'ding'],
    });
    const validated = validateManagedLocalFrontDoorConfig(
      defaultManaged,
      '/workspace',
    );
    const frontDoorOptions = buildFrontDoorRunQwenServeOptions(
      defaultManaged,
      'tok',
      '/workspace',
      validated,
    );
    expect(frontDoorOptions.channelSelection).toBeUndefined();

    const managedOnly = buildManagedLocalServeOptionsFromArgv(
      baseArgv({
        'managed-only': true,
        'event-ring-size': DEFAULT_RING_SIZE,
        'event-ring-max-bytes': DEFAULT_RING_MAX_BYTES,
        'compacted-replay-max-bytes': DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
        channel: ['all'],
      }),
    );
    expect(managedOnly.channelSelection).toEqual({ mode: 'all' });
  });
});
