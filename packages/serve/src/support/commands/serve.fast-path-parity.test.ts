/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import yargs, { type Argv } from 'yargs';
import { serveCommand } from './serve.js';
import { parseServeFastPathArgs } from '../../fast-path.js';

const mockRunQwenServe = vi.hoisted(() => vi.fn());

vi.mock('../../run-qwen-serve.js', () => ({
  runQwenServe: mockRunQwenServe,
}));

function buildParser(): Argv {
  return (serveCommand.builder as (argv: Argv) => Argv)(
    yargs([]).exitProcess(false).fail(false).locale('en'),
  );
}

describe('serve fast path parity with the yargs command', () => {
  it.each([
    [['--workspace', '/tmp/only']],
    [['--workspace=/tmp/only']],
    [['--workspace', '/tmp/primary', '--workspace', '/tmp/secondary']],
    [['--workspace=/tmp/primary', '--workspace=/tmp/secondary']],
    [
      [
        '--workspace',
        '/tmp/first',
        '--workspace=/tmp/second',
        '--workspace',
        '/tmp/third',
      ],
    ],
  ])(
    'matches yargs --workspace normalization and primary workspace for %j',
    (args) => {
      const fastPathParsed = parseServeFastPathArgs(['serve', ...args]);
      const yargsParsed = buildParser().parseSync(args);

      expect(fastPathParsed.kind).toBe('serve');
      if (fastPathParsed.kind !== 'serve') return;
      const fastPathWorkspaces = Array.isArray(fastPathParsed.options.workspace)
        ? fastPathParsed.options.workspace
        : [fastPathParsed.options.workspace];
      expect(fastPathWorkspaces).toEqual(yargsParsed['workspace']);
      expect(fastPathWorkspaces[0]).toBe(
        (yargsParsed['workspace'] as string[])[0],
      );
    },
  );

  it('handles every yargs serve long option or explicitly falls back', () => {
    const options = (
      buildParser() as unknown as {
        getOptions(): {
          key: Record<string, boolean>;
          alias: Record<string, string[]>;
        };
      }
    ).getOptions();
    const longOptionNames = Object.keys(options.key).filter(
      (name) => name.length > 1 && !options.alias[name]?.length,
    );
    const sampleArgvByOption = new Map<string, string[]>([
      ['backup-config', ['--backup-config', '/private/schedules.json']],
      ['managed', ['--managed']],
      ['team', ['--team']],
      ['managed-only', ['--managed-only']],
      ['managed-data-dir', ['--managed-data-dir', '/tmp/qwen-managed-data']],
      ['managed-approval-mode', ['--managed-approval-mode', 'auto-edit']],
      ['reset-local-storage', ['--reset-local-storage']],
      [
        'managed-db-url',
        ['--managed-db-url', 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent'],
      ],
      ['managed-db-username', ['--managed-db-username', 'qwen']],
      ['managed-db-password', ['--managed-db-password', 'secret']],
      [
        'managed-db-password-file',
        ['--managed-db-password-file', '/tmp/mysql.pw'],
      ],
      [
        'managed-web-config',
        ['--managed-web-config', '/etc/qwen-web/gateway.json'],
      ],
      ['port', ['--port', '0']],
      ['hostname', ['--hostname', '127.0.0.1']],
      ['token', ['--token', 'token']],
      ['max-sessions', ['--max-sessions', '10']],
      ['max-total-sessions', ['--max-total-sessions', '20']],
      ['load-admission', ['--no-load-admission']],
      [
        'max-pending-prompts-per-session',
        ['--max-pending-prompts-per-session', '5'],
      ],
      ['max-connections', ['--max-connections', '256']],
      ['max-sse-connections', ['--max-sse-connections', '204']],
      ['event-ring-size', ['--event-ring-size', '8000']],
      ['event-ring-max-bytes', ['--event-ring-max-bytes', '1048576']],
      [
        'compacted-replay-max-bytes',
        ['--compacted-replay-max-bytes', '4194304'],
      ],
      ['max-journal-events', ['--max-journal-events', '10000']],
      ['max-journal-bytes', ['--max-journal-bytes', '8388608']],
      ['workspace', ['--workspace', process.cwd()]],
      [
        'conversations-dir',
        ['--conversations-dir', '/persistent/conversations'],
      ],
      ['memory-project-scope', ['--memory-project-scope', 'workspace']],
      [
        'openai-logging-dir',
        ['--openai-logging-dir', '/tmp/daemon-openai-logs'],
      ],
      ['require-auth', ['--require-auth']],
      ['enable-session-shell', ['--enable-session-shell']],
      ['tls-cert', ['--tls-cert', '/tmp/cert.pem']],
      ['tls-key', ['--tls-key', '/tmp/key.pem']],
      ['oauth-config', ['--oauth-config', '/tmp/oauth.json']],
      ['web', ['--no-web']],
      ['open', ['--open']],
      ['open-with-auth', ['--open-with-auth']],
      ['token-qr', ['--token-qr']],
      ['local-control', ['--local-control']],
      ['local-control-address', ['--local-control-address', '192.168.1.2']],
      ['http-bridge', ['--no-http-bridge']],
      ['memory-budget-mb', ['--memory-budget-mb', '8192']],
      ['memory-pressure-mode', ['--memory-pressure-mode', 'observe']],
      ['child-heap-mode', ['--child-heap-mode', 'observe']],
      ['mcp-client-budget', ['--mcp-client-budget', '10']],
      ['mcp-budget-mode', ['--mcp-budget-mode', 'warn']],
      ['allow-origin', ['--allow-origin', 'http://localhost:3000']],
      ['allow-private-auth-base-url', ['--allow-private-auth-base-url']],
      ['strict-verifier', ['--strict-verifier', '/opt/verify']],
      ['prompt-deadline-ms', ['--prompt-deadline-ms', '1000']],
      ['writer-idle-timeout-ms', ['--writer-idle-timeout-ms', '1000']],
      ['channel-idle-timeout-ms', ['--channel-idle-timeout-ms', '1000']],
      ['idle-acp-reclaim-after-ms', ['--idle-acp-reclaim-after-ms', '300000']],
      ['initialize-timeout-ms', ['--initialize-timeout-ms', '30000']],
      ['session-restore-timeout-ms', ['--session-restore-timeout-ms', '60000']],
      ['session-reap-interval-ms', ['--session-reap-interval-ms', '1000']],
      ['session-idle-timeout-ms', ['--session-idle-timeout-ms', '1000']],
      [
        'session-prompt-settled-close-grace-ms',
        ['--session-prompt-settled-close-grace-ms', '60000'],
      ],
      ['max-sessions-per-child', ['--max-sessions-per-child', '8']],
      [
        'permission-response-timeout-ms',
        ['--permission-response-timeout-ms', '1000'],
      ],
      [
        'unattached-permission-timeout-ms',
        ['--unattached-permission-timeout-ms', '5000'],
      ],
      ['rate-limit', ['--rate-limit']],
      ['rate-limit-prompt', ['--rate-limit-prompt', '10']],
      ['rate-limit-mutation', ['--rate-limit-mutation', '30']],
      ['rate-limit-read', ['--rate-limit-read', '120']],
      ['rate-limit-window-ms', ['--rate-limit-window-ms', '60000']],
      ['standby-only', ['--standby-only']],
      ['standby-pool-size', ['--standby-pool-size', '1']],
      ['standby-replenish', ['--standby-replenish', 'idle']],
      ['experimental-lsp', ['--experimental-lsp']],
      ['profile', ['--profile', 'hosted-harness']],
      [
        'hosted-harness-capability-digest',
        ['--hosted-harness-capability-digest', `sha256:${'a'.repeat(64)}`],
      ],
      ['experimental-paired-engines', ['--experimental-paired-engines']],
      ['experimental-managed-agents', ['--experimental-managed-agents']],
      [
        'experimental-managed-runtime-worker',
        ['--experimental-managed-runtime-worker'],
      ],
      [
        'experimental-managed-runtime-auto-local',
        ['--experimental-managed-runtime-auto-local'],
      ],
      [
        'experimental-managed-runtime-url',
        ['--experimental-managed-runtime-url', 'http://127.0.0.1:3001'],
      ],
      [
        'experimental-managed-runtime-token',
        ['--experimental-managed-runtime-token', 'test-token'],
      ],
      [
        'managed-runtime-broker-url',
        ['--managed-runtime-broker-url', 'http://127.0.0.1:3002'],
      ],
      [
        'managed-runtime-broker-token',
        ['--managed-runtime-broker-token', 'test-token'],
      ],
      [
        'managed-runtime-broker-require-tls',
        ['--managed-runtime-broker-require-tls=false'],
      ],
      ['restore-ask-user-question', ['--restore-ask-user-question']],
      ['external-tool-guard-mode', ['--external-tool-guard-mode', 'off']],
      [
        'external-tool-guard-endpoint',
        ['--external-tool-guard-endpoint', 'http://127.0.0.1:3001/v1'],
      ],
      [
        'external-tool-guard-timeout-ms',
        ['--external-tool-guard-timeout-ms', '3000'],
      ],
      ['channel', ['--channel', 'telegram']],
      // The managed Agent Host worker flags. A Host runs its own `qwen serve`
      // that only reaches out, so these have to be reachable the same way
      // every other serve option is.
      ['agent-host-server', ['--agent-host-server', 'https://example.invalid']],
      ['agent-host-workspace-id', ['--agent-host-workspace-id', 'ws_1']],
      ['agent-host-name', ['--agent-host-name', 'builder']],
      ['agent-host-allow-http', ['--agent-host-allow-http']],
      ['join', ['--join', 'https://example.invalid/join/ws_1']],
      ['help', ['--help']],
      ['version', ['--version']],
    ]);
    const expectedFallbackOptions = new Set([
      // The fast path exists to start a plain daemon without loading the full
      // CLI. Managed local serve and Agent Host run different process
      // lifecycles, so these hand off rather than being taught to the fast
      // path.
      'agent-host-allow-http',
      'agent-host-name',
      'agent-host-server',
      'agent-host-workspace-id',
      'channel',
      'backup-config',
      'managed',
      'team',
      'managed-only',
      'managed-data-dir',
      'managed-approval-mode',
      'reset-local-storage',
      'managed-db-url',
      'managed-db-username',
      'managed-db-password',
      'managed-db-password-file',
      'managed-web-config',
      'profile',
      'hosted-harness-capability-digest',
      'experimental-paired-engines',
      'experimental-managed-agents',
      'experimental-managed-runtime-worker',
      'experimental-managed-runtime-auto-local',
      'experimental-managed-runtime-url',
      'experimental-managed-runtime-token',
      'managed-runtime-broker-url',
      'managed-runtime-broker-token',
      'managed-runtime-broker-require-tls',
      'external-tool-guard-endpoint',
      'external-tool-guard-mode',
      'external-tool-guard-timeout-ms',
      'join',
      'help',
      'local-control',
      'local-control-address',
      'version',
    ]);

    expect(longOptionNames.sort()).toEqual(
      [...sampleArgvByOption.keys()].sort(),
    );
    for (const [optionName, sampleArgv] of sampleArgvByOption) {
      const parsed = parseServeFastPathArgs(['serve', ...sampleArgv]);
      if (parsed.kind === 'fallback') {
        expect(expectedFallbackOptions.has(optionName)).toBe(true);
      } else {
        expect(expectedFallbackOptions.has(optionName)).toBe(false);
      }
    }
  });

  it('accepts only an explicit local backup configuration', () => {
    const flag = '--backup-config=/private/schedules.json';
    expect(buildParser().parseSync([])['backup-config']).toBeUndefined();
    for (const args of [[flag], ['--managed', flag]]) {
      expect(buildParser().parseSync(args)['backup-config']).toBe(
        '/private/schedules.json',
      );
    }
    for (const args of [
      ['--backup-config=relative'],
      [flag, flag],
      [flag, '--hostname=0.0.0.0'],
      [flag, '--profile=hosted-harness'],
      [flag, '--managed', '--managed-only'],
      [flag, '--local-control'],
      [flag, '--experimental-managed-runtime-worker'],
      [flag, '--managed-web-config=/x'],
      [flag, '--agent-host-server=http://127.0.0.1:1'],
      [flag, '--experimental-managed-runtime-url=http://127.0.0.1:1'],
      [flag, '--join=https://example.invalid/join'],
    ]) {
      expect(() => buildParser().parseSync(args)).toThrow(/backup-config/);
    }
  });

  it('matches yargs defaults for options materialized before runQwenServe', () => {
    const yargsParsed = buildParser().parseSync('');
    const fastPathParsed = parseServeFastPathArgs(['serve']);

    expect(fastPathParsed).toMatchObject({
      kind: 'serve',
      options: {
        hostname: yargsParsed['hostname'],
        mode: 'http-bridge',
        port: yargsParsed['port'],
      },
    });
    expect(fastPathParsed).not.toHaveProperty('options.maxSessions');
    expect(fastPathParsed).not.toHaveProperty('options.maxTotalSessions');
    expect(fastPathParsed).not.toHaveProperty('options.maxConnections');
    expect(fastPathParsed).not.toHaveProperty('options.eventRingSize');
    expect(fastPathParsed).not.toHaveProperty('options.eventRingMaxBytes');
    expect(fastPathParsed).not.toHaveProperty(
      'options.compactedReplayMaxBytes',
    );
    expect(fastPathParsed).not.toHaveProperty(
      'options.maxPendingPromptsPerSession',
    );
  });

  it.each([
    [
      'last non-empty value wins',
      [
        '--openai-logging-dir',
        '/tmp/first',
        '--openai-logging-dir',
        '/tmp/second',
      ],
      '/tmp/second',
    ],
    [
      'trailing empty string clears prior value',
      ['--openai-logging-dir', '/tmp/first', '--openai-logging-dir', ''],
      undefined,
    ],
  ])(
    'matches fast-path and yargs fallback for repeated --openai-logging-dir (%s)',
    async (_label, flags, expected) => {
      const fastPath = parseServeFastPathArgs(['serve', ...flags]);
      expect(fastPath.kind).toBe('serve');
      if (fastPath.kind === 'serve') {
        expect(fastPath.options.openaiLoggingDir).toBe(expected);
      }

      const parsed = buildParser().parseSync(flags);
      let capturedDir: string | undefined = 'unset';
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit');
      }) as never);
      mockRunQwenServe.mockImplementationOnce(
        async (opts: { openaiLoggingDir?: string }) => {
          capturedDir = opts.openaiLoggingDir;
          throw new Error('stop-after-capture');
        },
      );
      try {
        await expect(
          serveCommand.handler(
            parsed as unknown as Parameters<typeof serveCommand.handler>[0],
          ),
        ).rejects.toThrow(/process\.exit|stop-after-capture/);
        expect(capturedDir).toBe(expected);
      } finally {
        exitSpy.mockRestore();
      }
    },
  );
});
