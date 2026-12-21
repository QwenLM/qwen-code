/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import yargs, { type Argv } from 'yargs';
import {
  DEFAULT_RING_MAX_BYTES,
  MAX_RING_MAX_BYTES,
} from '@qwen-code/acp-bridge/eventBus';
import {
  serveCommand,
  validateHostedHarnessPullFlags,
  validateManagedLocalFlags,
  validateManagedWebFlags,
} from './serve.js';
import { maybeOpenWebShellBrowser } from '../serve/web-shell-browser.js';
import { parseServeFastPathArgs } from '../serve/fast-path.js';

const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());
const mockShouldLaunchBrowser = vi.hoisted(() => vi.fn(() => true));
const mockRunQwenServe = vi.hoisted(() => vi.fn());
const mockRunManagedWebServe = vi.hoisted(() => vi.fn());
const mockRunManagedLocalServe = vi.hoisted(() => vi.fn());
const mockApplyOpenWithAuth = vi.hoisted(() =>
  vi.fn((options: { token?: string }) => {
    options.token ??= 'generated-token';
  }),
);
const mockQr = vi.hoisted(() => ({
  generate: vi.fn(
    (
      _input: string,
      _opts?: { small: boolean },
      callback?: (qrcode: string) => void,
    ) => callback?.('QR'),
  ),
  setErrorLevel: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/utils/secure-browser-launcher.js', () => ({
  openBrowserSecurely: mockOpenBrowserSecurely,
  shouldLaunchBrowser: mockShouldLaunchBrowser,
}));
vi.mock('qrcode-terminal', () => ({ default: mockQr }));
vi.mock('../serve/run-qwen-serve.js', () => ({
  runQwenServe: mockRunQwenServe,
}));
vi.mock('../serve/managed-web-serve.js', () => ({
  runManagedWebServe: mockRunManagedWebServe,
}));
vi.mock('../serve/managed-local-serve.js', () => ({
  runManagedLocalServe: mockRunManagedLocalServe,
}));
const mockListLanCandidates = vi.hoisted(() =>
  vi.fn((): Array<{ interfaceName: string; address: string }> => []),
);
const mockListExplicitCandidates = vi.hoisted(() =>
  vi.fn((): Array<{ interfaceName: string; address: string }> => []),
);
vi.mock('../serve/local-control/lan-interfaces.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../serve/local-control/lan-interfaces.js')
    >();
  return {
    ...actual,
    listLanCandidates: mockListLanCandidates,
    listExplicitCandidates: mockListExplicitCandidates,
  };
});
vi.mock('../serve/open-with-auth.js', () => ({
  applyOpenWithAuth: mockApplyOpenWithAuth,
}));

function buildParser(): Argv {
  return (serveCommand.builder as (argv: Argv) => Argv)(
    yargs([]).exitProcess(false).fail(false).locale('en'),
  );
}

const sharedMocks = [
  ['openBrowserSecurely', mockOpenBrowserSecurely],
  ['shouldLaunchBrowser', mockShouldLaunchBrowser],
  ['runQwenServe', mockRunQwenServe],
  ['runManagedWebServe', mockRunManagedWebServe],
  ['runManagedLocalServe', mockRunManagedLocalServe],
  ['applyOpenWithAuth', mockApplyOpenWithAuth],
  ['qrcode.generate', mockQr.generate],
  ['qrcode.setErrorLevel', mockQr.setErrorLevel],
  ['listLanCandidates', mockListLanCandidates],
  ['listExplicitCandidates', mockListExplicitCandidates],
] as const;

// Catch any fire-and-forget handler continuation that invokes a shared mock
// after its owning test body has already returned.
async function assertNoLateSharedMockCalls(): Promise<void> {
  const countsAtTestEnd = sharedMocks.map(([, fn]) => fn.mock.calls.length);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const lateCalls = sharedMocks.flatMap(([name, fn], index) => {
    const delta = fn.mock.calls.length - countsAtTestEnd[index];
    return delta > 0 ? [`${name} (+${delta})`] : [];
  });
  expect(
    lateCalls,
    `shared mock(s) called after test body returned: ${lateCalls.join(', ')}`,
  ).toEqual([]);
}

async function startServeHandlerWithArgs(
  args: string,
  settle?: () => void,
): Promise<void> {
  const handler = serveCommand.handler;
  if (!handler) throw new Error('serve handler missing');
  const priorRunCalls = mockRunQwenServe.mock.calls.length;
  const priorQrCalls = mockQr.generate.mock.calls.length;
  const priorShouldLaunchCalls = mockShouldLaunchBrowser.mock.calls.length;
  const priorOpenBrowserCalls = mockOpenBrowserSecurely.mock.calls.length;

  const argv = buildParser().parseSync(args);
  let handlerFailed = false;
  let handlerError: unknown;
  void Promise.resolve(handler(argv as Parameters<typeof handler>[0])).catch(
    (err) => {
      handlerFailed = true;
      handlerError = err;
    },
  );

  const waitForCondition = async (check: () => void) => {
    await vi.waitFor(() => {
      if (handlerFailed) return;
      check();
    });
    if (handlerFailed) {
      throw handlerError;
    }
  };

  await waitForCondition(() => {
    expect(mockRunQwenServe.mock.calls.length).toBeGreaterThan(priorRunCalls);
  });

  const lastRunResult = mockRunQwenServe.mock.results.at(-1);
  let handle:
    | { webShellMounted?: boolean; runtimeReady?: Promise<void> }
    | undefined;
  if (lastRunResult?.type === 'return') {
    try {
      handle = (await lastRunResult.value) as
        | { webShellMounted?: boolean; runtimeReady?: Promise<void> }
        | undefined;
    } catch {
      // Handler catch block processes the rejection and updates handlerFailed.
    }
  }
  if (handlerFailed) {
    throw handlerError;
  }

  if (argv['local-control']) {
    await waitForCondition(() => {
      expect(mockQr.generate.mock.calls.length).toBeGreaterThan(priorQrCalls);
    });
  }

  const openRequested = Boolean(argv['open'] || argv['open-with-auth']);
  if (openRequested && handle?.webShellMounted) {
    await waitForCondition(() => {
      expect(mockShouldLaunchBrowser.mock.calls.length).toBeGreaterThan(
        priorShouldLaunchCalls,
      );
    });
    const shouldLaunch = Boolean(
      mockShouldLaunchBrowser.mock.results.at(-1)?.value,
    );
    if (shouldLaunch || argv['open-with-auth']) {
      let runtimeReadyRejected = false;
      try {
        await handle.runtimeReady;
      } catch {
        runtimeReadyRejected = true;
      }
      if (shouldLaunch && !runtimeReadyRejected) {
        await waitForCondition(() => {
          expect(mockOpenBrowserSecurely.mock.calls.length).toBeGreaterThan(
            priorOpenBrowserCalls,
          );
        });
        const openResult = mockOpenBrowserSecurely.mock.results.at(-1);
        if (openResult?.type === 'return') {
          await Promise.resolve(openResult.value).catch(() => undefined);
        }
      } else {
        await Promise.resolve();
      }
    }
  }

  if (settle) {
    await waitForCondition(settle);
  }
  if (handlerFailed) {
    throw handlerError;
  }
}

describe('serve command args', () => {
  afterEach(async () => {
    await assertNoLateSharedMockCalls();
  });

  it('accepts a Conversations root without changing the supplied path', () => {
    const root = '/persistent/Qwen Conversations ';
    expect(
      buildParser().parseSync(['--conversations-dir', root])[
        'conversations-dir'
      ],
    ).toBe(root);
    expect(buildParser().parseSync([])['conversations-dir']).toBeUndefined();
    expect(() => buildParser().parseSync('--conversations-dir')).toThrow(
      /Not enough arguments/u,
    );
  });

  it.each([
    ['--conversations-dir', '/srv/a', '--conversations-dir', '/srv/b'],
    ['--conversations-dir=/srv/a', '--conversations-dir=/srv/b'],
  ])(
    'rejects repeated Conversations roots in %j before dispatch',
    (...args) => {
      const handler = vi.fn();
      const parser = yargs([])
        .exitProcess(false)
        .fail(false)
        .locale('en')
        .command({ ...serveCommand, handler });

      expect(() => parser.parseSync(['serve', ...args])).toThrow(
        'pass --conversations-dir once.',
      );
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it('parses and isolates the Managed Web gateway deployment options', () => {
    const parsed = buildParser().parseSync(
      '--managed-web-config /etc/qwen-web/gateway.json --hostname 0.0.0.0 --port 4171 --allow-origin https://managed.example',
    );
    expect(parsed['managed-web-config']).toBe('/etc/qwen-web/gateway.json');
    expect(parsed['allow-origin']).toEqual(['https://managed.example']);
    expect(() => buildParser().parseSync('--managed-web-config')).toThrow(
      /Not enough arguments/u,
    );
    expect(() =>
      validateManagedWebFlags([
        '--managed-web-config=x',
        '--hostname',
        '0.0.0.0',
        '--require-auth',
      ]),
    ).not.toThrow();
    for (const flag of [
      '--managed',
      '--workspace=/run/secrets',
      '--conversations-dir=/persistent/conversations',
      '--profile=hosted-harness',
      '--enable-session-shell',
      '--channel=telegram',
      '--no-require-auth',
      '--open',
    ]) {
      expect(() =>
        validateManagedWebFlags(['--managed-web-config=x', flag]),
      ).toThrow('not supported with --managed-web-config');
    }
  });

  it('dispatches the gateway without starting the ordinary daemon', async () => {
    mockRunManagedWebServe.mockResolvedValueOnce({
      url: 'http://0.0.0.0:4171',
      finished: new Promise(() => {}),
    });
    mockRunQwenServe.mockClear();
    const argv = buildParser().parseSync(
      '--managed-web-config /etc/qwen-web/gateway.json --hostname 0.0.0.0 --port 4171',
    );
    void serveCommand.handler!(
      argv as Parameters<NonNullable<typeof serveCommand.handler>>[0],
    );
    await vi.waitFor(() => expect(mockRunManagedWebServe).toHaveBeenCalled());
    expect(mockRunManagedWebServe).toHaveBeenLastCalledWith({
      configFile: '/etc/qwen-web/gateway.json',
      hostname: '0.0.0.0',
      port: 4171,
      token: undefined,
      allowOrigins: undefined,
    });
    expect(mockRunQwenServe).not.toHaveBeenCalled();
  });

  it('keeps a dash-leading numeric gateway token as an option value', () => {
    const token = '-1234567890123456789012345678901234567890';
    const args = ['--managed-web-config=x', '--token', token];
    expect(buildParser().parseSync(args)['token']).toBe(token);
    expect(() => validateManagedWebFlags(args)).not.toThrow();
  });

  it('refuses flags whose ordinary-daemon behavior is unavailable in Managed mode', () => {
    expect(() =>
      validateManagedLocalFlags(['--managed', '--port=0', '--no-open']),
    ).not.toThrow();
    expect(() =>
      validateHostedHarnessPullFlags([
        '--profile',
        'hosted-harness',
        '--no-web',
      ]),
    ).not.toThrow();
    for (const flag of [
      '--port',
      '--port=4170',
      '-p',
      '--hostname',
      '--hostname=127.0.0.1',
      '--tls-cert',
      '--tls-key',
    ]) {
      expect(() =>
        validateHostedHarnessPullFlags([
          '--profile',
          'hosted-harness',
          '--no-web',
          flag,
        ]),
      ).toThrow(/QWEN_MANAGED_HARNESS_WORK_URL/);
    }
    for (const flag of [
      '--profile=hosted-harness',
      '--no-web',
      '--managed-web-config=/tmp/cfg.json',
      '--experimental-paired-engines',
      '--managed-runtime-broker-url=http://127.0.0.1:9',
      '--no-require-auth',
    ]) {
      expect(() => validateManagedLocalFlags(['--managed', flag])).toThrow(
        'not supported with --managed',
      );
    }
  });
  it('parses the isolated Managed mode and private data directory', () => {
    const parsed = buildParser().parseSync(
      '--managed --managed-data-dir /private/data --managed-approval-mode auto-edit --port 0',
    );
    expect(parsed['managed']).toBe(true);
    expect(parsed['managed-data-dir']).toBe('/private/data');
    expect(parsed['managed-approval-mode']).toBe('auto-edit');
    expect(parsed['port']).toBe(0);
    expect(buildParser().parseSync('')['managed']).toBe(false);
    expect(() => buildParser().parseSync('--managed-data-dir')).toThrow(
      /Not enough arguments/u,
    );
  });
  it('documents the complete IPv4 loopback range', async () => {
    // Remove whitespace before checking so a long option name forcing yargs
    // to wrap the description does not split the CIDR literal across lines.
    expect((await buildParser().getHelp()).replace(/\s/g, '')).toContain(
      '127.0.0.0/8',
    );
  });

  it('documents Hosted Runtime Broker options and does not declare them unimplemented', async () => {
    // yargs hard-wraps the description column mid-word at its 80-column
    // default, so compare with whitespace and type hints removed. The next
    // row starts with "--", so stale text appended to a row cannot hide.
    const squash = (text: string) => text.replace(/\[string\]|\s+/g, '');
    const help = squash(await buildParser().getHelp());
    expect(help).toContain(
      squash(
        '--managed-runtime-broker-url Private Broker URL for --profile hosted-harness; required together with token for Workspace tool turns. Falls back to QWEN_MANAGED_RUNTIME_BROKER_URL. --',
      ),
    );
    expect(help).toContain(
      squash(
        '--managed-runtime-broker-token Private Broker credential for --profile hosted-harness; required together with URL for Workspace tool turns. Falls back to QWEN_MANAGED_RUNTIME_BROKER_TOKEN; prefer the variable, since this option puts the credential in the process list. --',
      ),
    );
    expect(help).not.toContain('ReservedBroker');
  });

  it('defaults authenticated open to disabled', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['open-with-auth']).toBe(false);
  });

  it.each([
    '--managed-runtime-broker-require-tls=',
    '--managed-runtime-broker-require-tls=flase',
  ])('rejects an invalid transport setting %s', (flag) => {
    expect(() => buildParser().parseSync([flag])).toThrow();
  });

  it('parses standalone --open-with-auth', () => {
    const parsed = buildParser().parseSync('--open-with-auth');
    expect(parsed['open']).toBe(false);
    expect(parsed['open-with-auth']).toBe(true);
  });

  it('allows redundant --open with --open-with-auth', () => {
    const parsed = buildParser().parseSync('--open --open-with-auth');
    expect(parsed['open']).toBe(true);
    expect(parsed['open-with-auth']).toBe(true);
  });

  it('parses --enable-session-shell', () => {
    const parsed = buildParser().parseSync('--enable-session-shell');
    expect(parsed['enable-session-shell']).toBe(true);
  });

  it('defaults direct session shell to disabled', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['enable-session-shell']).toBe(false);
  });

  it('leaves max sessions unset when the flag is omitted', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['max-sessions']).toBeUndefined();
  });

  it('parses --max-sessions as a number', () => {
    const parsed = buildParser().parseSync('--max-sessions 64');
    expect(parsed['max-sessions']).toBe(64);
  });

  it('accepts --experimental-lsp in strict parser mode', () => {
    const parsed = buildParser().strict().parseSync('--experimental-lsp');
    expect(parsed['experimentalLsp']).toBe(true);
  });

  it('parses --permission-response-timeout-ms as a number', () => {
    const parsed = buildParser().parseSync(
      '--permission-response-timeout-ms 60000',
    );
    expect(parsed['permission-response-timeout-ms']).toBe(60000);
  });

  it('defaults and parses --event-ring-max-bytes', () => {
    expect(buildParser().parseSync('')['event-ring-max-bytes']).toBe(
      DEFAULT_RING_MAX_BYTES,
    );
    for (const value of [1, 1024 * 1024, MAX_RING_MAX_BYTES]) {
      expect(
        buildParser().parseSync(`--event-ring-max-bytes ${value}`)[
          'event-ring-max-bytes'
        ],
      ).toBe(value);
    }
    expect(() => buildParser().parseSync('--event-ring-max-bytes')).toThrow(
      /Not enough arguments/,
    );
  });

  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    MAX_RING_MAX_BYTES + 1,
  ])('rejects --event-ring-max-bytes=%s', (value) => {
    expect(() =>
      buildParser().parseSync(`--event-ring-max-bytes=${value}`),
    ).toThrow(/eventRingMaxBytes/);
  });

  it('parses --compacted-replay-max-bytes as a number', () => {
    const parsed = buildParser().parseSync(
      '--compacted-replay-max-bytes 4194304',
    );
    expect(parsed['compacted-replay-max-bytes']).toBe(4 * 1024 * 1024);
  });

  it('parses --max-total-sessions as a number', () => {
    const parsed = buildParser().parseSync('--max-total-sessions 42');
    expect(parsed['max-total-sessions']).toBe(42);
  });

  it('parses --initialize-timeout-ms as a number', () => {
    const parsed = buildParser().parseSync('--initialize-timeout-ms 30000');
    expect(parsed['initialize-timeout-ms']).toBe(30000);
  });

  it('parses --session-restore-timeout-ms as a number', () => {
    const parsed = buildParser().parseSync(
      '--session-restore-timeout-ms 60000',
    );
    expect(parsed['session-restore-timeout-ms']).toBe(60000);
  });

  it('leaves --permission-response-timeout-ms unset by default', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['permission-response-timeout-ms']).toBeUndefined();
  });

  it('leaves --initialize-timeout-ms unset by default', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['initialize-timeout-ms']).toBeUndefined();
  });

  it('leaves --session-restore-timeout-ms unset by default', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['session-restore-timeout-ms']).toBeUndefined();
  });

  it('defaults external tool guarding to off', () => {
    const parsed = buildParser().parseSync('');
    expect(parsed['external-tool-guard-mode']).toBe('off');
  });

  it('parses required external tool guard options', () => {
    const parsed = buildParser().parseSync(
      '--external-tool-guard-mode required ' +
        '--external-tool-guard-endpoint http://127.0.0.1:8787 ' +
        '--external-tool-guard-timeout-ms 2500',
    );
    expect(parsed['external-tool-guard-mode']).toBe('required');
    expect(parsed['external-tool-guard-endpoint']).toBe(
      'http://127.0.0.1:8787',
    );
    expect(parsed['external-tool-guard-timeout-ms']).toBe(2500);
  });

  it('parses --experimental-lsp for daemon child opt-in', () => {
    const parsed = buildParser().parseSync('--experimental-lsp');
    expect(parsed['experimentalLsp']).toBe(true);
  });

  it('registers --experimental-lsp as an explicit serve option', () => {
    const options = (
      buildParser() as Argv & {
        getOptions(): { key: Record<string, boolean> };
      }
    ).getOptions();
    expect(options.key['experimental-lsp']).toBe(true);
  });

  it('parses --web (default true) and --no-web', () => {
    expect(buildParser().parseSync('')['web']).toBe(true);
    expect(buildParser().parseSync('--no-web')['web']).toBe(false);
  });

  it('parses --load-admission (default true) and --no-load-admission', () => {
    expect(buildParser().parseSync('')['load-admission']).toBe(true);
    expect(
      buildParser().parseSync('--no-load-admission')['load-admission'],
    ).toBe(false);
  });

  it('parses --open (default false)', () => {
    expect(buildParser().parseSync('')['open']).toBe(false);
    expect(buildParser().parseSync('--open')['open']).toBe(true);
  });

  it('leaves the journal caps undefined unless the operator pins them', () => {
    // Adaptive growth is disabled only for PINNED caps: yargs defaults here
    // would make every unpinned boot look pinned and silently disable it.
    const parsed = buildParser().parseSync('');
    expect(parsed['max-journal-events']).toBeUndefined();
    expect(parsed['max-journal-bytes']).toBeUndefined();
    expect(
      buildParser().parseSync('--max-journal-events 5000')[
        'max-journal-events'
      ],
    ).toBe(5000);
    expect(
      buildParser().parseSync('--max-journal-bytes 1048576')[
        'max-journal-bytes'
      ],
    ).toBe(1048576);
  });

  it('rejects valueless journal cap flags instead of silently unpinning', () => {
    // Presence pins the caps and disables adaptive growth; without nargs a
    // bare flag parses as undefined and the pin never reaches runQwenServe.
    for (const input of [
      '--max-journal-events',
      '--max-journal-bytes',
      '--no-web --max-journal-events',
      '--max-journal-events --max-journal-bytes',
    ]) {
      expect(() => buildParser().parseSync(input)).toThrow(
        /Not enough arguments following: max-journal-(events|bytes)/,
      );
    }
    expect(
      buildParser().parseSync('--max-journal-events=5000')[
        'max-journal-events'
      ],
    ).toBe(5000);
    expect(
      buildParser().parseSync('--max-journal-bytes=1048576')[
        'max-journal-bytes'
      ],
    ).toBe(1048576);
  });

  it('parses --local-control without taking over daemon credentials', () => {
    expect(buildParser().parseSync('')['local-control']).toBe(false);
    expect(buildParser().parseSync('--token fixed')['token']).toBe('fixed');
    expect(
      buildParser().parseSync('--allow-origin http://localhost:3000')[
        'allow-origin'
      ],
    ).toEqual(['http://localhost:3000']);
    expect(buildParser().parseSync('--local-control')['local-control']).toBe(
      true,
    );
    const composed = buildParser().parseSync(
      '--local-control --token fixed --allow-origin http://localhost:3000 --port 0',
    );
    expect(composed['token']).toBe('fixed');
    expect(composed['allow-origin']).toEqual(['http://localhost:3000']);
    expect(composed['port']).toBe(0);
    expect(() => buildParser().parseSync('--local-control --no-web')).toThrow(
      /Local Control requires the Web Shell/,
    );
    expect(() =>
      buildParser().parseSync('--local-control --hostname 192.168.1.2'),
    ).toThrow(/Local Control requires --hostname 127\.0\.0\.1/);
    expect(() =>
      buildParser().parseSync('--local-control-address 192.168.1.2'),
    ).toThrow(/requires --local-control/);
    expect(
      buildParser().parseSync(
        '--local-control --local-control-address 192.168.1.2',
      )['local-control-address'],
    ).toBe('192.168.1.2');
  });

  it('parses repeatable --channel values', () => {
    const parsed = buildParser().parseSync(
      '--channel telegram --channel feishu',
    );

    expect(parsed['channel']).toEqual(['telegram', 'feishu']);
  });

  it('parses a single --workspace value as a single-element array', () => {
    const parsed = buildParser().parseSync('--workspace /tmp/primary');

    expect(parsed['workspace']).toEqual(['/tmp/primary']);
  });

  it('parses repeatable --workspace values as an array', () => {
    const parsed = buildParser().parseSync(
      '--workspace /tmp/primary --workspace /tmp/secondary',
    );

    expect(parsed['workspace']).toEqual(['/tmp/primary', '/tmp/secondary']);
  });

  it('parses --memory-project-scope and rejects unsupported values', () => {
    expect(
      buildParser().parseSync('--memory-project-scope workspace')[
        'memory-project-scope'
      ],
    ).toBe('workspace');
    expect(
      buildParser().parseSync('--memory-project-scope git-root')[
        'memory-project-scope'
      ],
    ).toBe('git-root');
    expect(() =>
      buildParser().parseSync('--memory-project-scope unsupported'),
    ).toThrow(/Invalid values/);
  });

  it('rejects valueless --workspace forms', () => {
    for (const input of [
      '--workspace',
      '--workspace=',
      '--workspace /tmp/primary --workspace',
    ]) {
      expect(() => buildParser().parseSync(input)).toThrow(
        /Not enough arguments following: workspace/,
      );
    }
  });

  it('preserves repeatable --workspace values in command mode', () => {
    let captured: unknown;
    yargs([])
      .exitProcess(false)
      .fail(false)
      .locale('en')
      .command({
        ...serveCommand,
        handler: (argv) => {
          captured = argv.workspace;
        },
      })
      .parseSync('serve --workspace /tmp/primary --workspace /tmp/secondary');

    expect(captured).toEqual(['/tmp/primary', '/tmp/secondary']);
  });
});

describe('serve fast path parity with the yargs command', () => {
  afterEach(async () => {
    await assertNoLateSharedMockCalls();
  });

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
      ['managed', ['--managed']],
      ['managed-only', ['--managed-only']],
      ['managed-data-dir', ['--managed-data-dir', '/tmp/qwen-managed-data']],
      ['managed-approval-mode', ['--managed-approval-mode', 'auto-edit']],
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
      ['rate-limit', ['--rate-limit']],
      ['rate-limit-prompt', ['--rate-limit-prompt', '10']],
      ['rate-limit-mutation', ['--rate-limit-mutation', '30']],
      ['rate-limit-read', ['--rate-limit-read', '120']],
      ['rate-limit-window-ms', ['--rate-limit-window-ms', '60000']],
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
      'managed',
      'managed-only',
      'managed-data-dir',
      'managed-approval-mode',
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

describe('serve rate limit env parsing', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, QWEN_CODE_SUPPRESS_YOLO_WARNING: '1' };
  });

  afterEach(async () => {
    try {
      await assertNoLateSharedMockCalls();
    } finally {
      process.env = originalEnv;
      vi.restoreAllMocks();
    }
  });

  async function invokeServeHandler() {
    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--rate-limit --no-web');
    await handler(argv as Parameters<typeof handler>[0]);
  }

  it.each([
    ['QWEN_SERVE_RATE_LIMIT_PROMPT', '0x10'],
    ['QWEN_SERVE_RATE_LIMIT_MUTATION', '1e3'],
    ['QWEN_SERVE_RATE_LIMIT_READ', '2.5'],
    ['QWEN_SERVE_RATE_LIMIT_WINDOW_MS', '0x3e8'],
  ])('rejects non-decimal %s=%s', async (key, value) => {
    process.env[key] = value;
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    await expect(invokeServeHandler()).rejects.toThrow(
      'process.exit(1) called',
    );
    expect(mockRunQwenServe).not.toHaveBeenCalled();
  });

  it('passes decimal env values to runQwenServe', async () => {
    process.env['QWEN_SERVE_RATE_LIMIT_PROMPT'] = '11';
    process.env['QWEN_SERVE_RATE_LIMIT_MUTATION'] = ' 31 ';
    process.env['QWEN_SERVE_RATE_LIMIT_READ'] = '121';
    process.env['QWEN_SERVE_RATE_LIMIT_WINDOW_MS'] = '60000';
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--rate-limit --no-web');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        rateLimit: true,
        rateLimitPrompt: 11,
        rateLimitMutation: 31,
        rateLimitRead: 121,
        rateLimitWindowMs: 60000,
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it.each([
    ['--experimental-paired-engines --no-web', true],
    ['--no-web', undefined],
  ])('maps "%s" to experimentalPairedEngines', async (args, expected) => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(args);

    expect(
      (
        mockRunQwenServe.mock.calls[0]?.[0] as {
          experimentalPairedEngines?: boolean;
        }
      ).experimentalPairedEngines,
    ).toBe(expected);
  });

  it.each([
    ['', DEFAULT_RING_MAX_BYTES],
    ['--event-ring-max-bytes 1048576', 1024 * 1024],
  ] as const)(
    'forwards the event ring byte cap %s to the daemon',
    async (args, expected) => {
      mockRunQwenServe.mockResolvedValueOnce({
        url: 'http://127.0.0.1:4170/',
        webShellMounted: false,
      });
      await startServeHandlerWithArgs(`--no-web ${args}`);
      expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
        eventRingMaxBytes: expected,
      });
    },
  );

  it.each([
    ['', true],
    ['--no-load-admission', false],
    ['--load-admission', true],
  ] as const)(
    'forwards the load-admission flag %s to the daemon',
    async (args, expected) => {
      mockRunQwenServe.mockResolvedValueOnce({
        url: 'http://127.0.0.1:4170/',
        webShellMounted: false,
      });
      await startServeHandlerWithArgs(`--no-web ${args}`);
      expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
        loadAdmission: expected,
      });
    },
  );

  it('applies authenticated open before the yargs path starts the daemon', async () => {
    let tokenAtBoot: string | undefined;
    mockRunQwenServe.mockImplementationOnce(
      async (options: { token?: string }) => {
        tokenAtBoot = options.token;
        return {
          url: 'http://127.0.0.1:4170/',
          webShellMounted: true,
          runtimeReady: Promise.resolve(),
          resolvedToken: 'generated-token',
        };
      },
    );

    await startServeHandlerWithArgs('--open-with-auth');

    expect(mockApplyOpenWithAuth).toHaveBeenCalledWith(expect.any(Object));
    expect(tokenAtBoot).toBe('generated-token');
  });

  it('prints the authenticated manual URL on the yargs headless path', async () => {
    mockShouldLaunchBrowser.mockReturnValue(false);
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      resolvedToken: 'generated-token',
    });

    await startServeHandlerWithArgs('--open-with-auth', () => {
      expect(stderrWrites.join('')).toContain(
        'http://127.0.0.1:4170/#token=generated-token',
      );
    });
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('omits the journal caps for an unpinned boot so adaptive growth stays enabled', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web');

    const options = mockRunQwenServe.mock.calls[0]?.[0];
    expect(options).not.toHaveProperty('maxJournalEvents');
    expect(options).not.toHaveProperty('maxJournalBytes');
  });

  it('forwards the explicit Conversations root to runQwenServe', async () => {
    process.env['QWEN_CONVERSATIONS_DIR'] = '/environment/conversations';
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });
    await startServeHandlerWithArgs(
      '--conversations-dir "/persistent/Qwen Conversations" --no-web',
    );
    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationsDir: '/persistent/Qwen Conversations',
      }),
      expect.anything(),
    );
  });

  it('forwards pinned journal caps to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --max-journal-events 5000 --max-journal-bytes 1048576',
    );

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        maxJournalEvents: 5000,
        maxJournalBytes: 1048576,
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('forwards a single pinned entry cap without the byte cap', async () => {
    // The two conditional spreads are independent; pinning ONE flag must
    // forward it alone. Coupling them would silently drop the pinned cap.
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --max-journal-events 5000');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ maxJournalEvents: 5000 }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(mockRunQwenServe.mock.calls[0]?.[0]).not.toHaveProperty(
      'maxJournalBytes',
    );
  });

  it('forwards a single pinned byte cap without the entry cap', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --max-journal-bytes 1048576');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ maxJournalBytes: 1048576 }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(mockRunQwenServe.mock.calls[0]?.[0]).not.toHaveProperty(
      'maxJournalEvents',
    );
  });

  it('delegates Local Control to the daemon service and prints its pairing URL', async () => {
    const stdoutWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutWrites.push(String(chunk));
      return true;
    });
    const enable = vi.fn().mockResolvedValue({
      active: true,
      url: 'https://192.168.1.20/#token=pairing',
      interfaceName: 'en0',
      sleepInhibited: true,
      encrypted: true,
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'https://127.0.0.1/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      getLocalControl: () => ({ enable }),
    });

    await startServeHandlerWithArgs(
      '--local-control --open --port 443 --tls-cert cert.pem --tls-key key.pem',
    );

    const options = mockRunQwenServe.mock.calls[0]?.[0];
    expect(options).toEqual(
      expect.objectContaining({
        hostname: '127.0.0.1',
        token: undefined,
      }),
    );
    expect(options).not.toHaveProperty('strictPort');
    expect(enable).toHaveBeenCalledWith({});
    expect(mockQr.setErrorLevel).toHaveBeenCalledWith('Q');
    expect(mockQr.generate).toHaveBeenCalledWith(
      'https://192.168.1.20/#token=pairing',
      { small: true },
      expect.any(Function),
    );
    expect(stdoutWrites.join('')).toContain('Local Control is on');
    expect(stdoutWrites.join('')).toContain('Sleep is inhibited');
    expect(stdoutWrites.join('')).toContain('Traffic is encrypted');
    expect(mockOpenBrowserSecurely).toHaveBeenCalledWith('https://127.0.0.1/');
  });

  it('keeps Local Control pairing separate from the temporary primary token', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const enable = vi.fn().mockResolvedValue({
      active: true,
      url: 'http://192.168.1.20:4170/#token=pairing-token',
      interfaceName: 'en0',
      sleepInhibited: false,
      encrypted: false,
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      resolvedToken: 'generated-token',
      runtimeReady: Promise.resolve(),
      getLocalControl: () => ({ enable }),
    });

    await startServeHandlerWithArgs('--local-control --open-with-auth');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'generated-token' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(mockQr.generate).toHaveBeenCalledWith(
      'http://192.168.1.20:4170/#token=pairing-token',
      { small: true },
      expect.any(Function),
    );
    expect(mockQr.generate).not.toHaveBeenCalledWith(
      expect.stringContaining('generated-token'),
      expect.anything(),
      expect.anything(),
    );
  });

  it('quiesces delayed pairing and browser-open phases inside startServeHandlerWithArgs', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const delay = <T>(ms: number, value: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    const enable = vi.fn(() =>
      delay(60, {
        active: true,
        url: 'http://192.168.1.20:4170/#token=pairing-token',
        interfaceName: 'en0',
        sleepInhibited: false,
        encrypted: false,
      }),
    );
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      resolvedToken: 'generated-token',
      runtimeReady: delay(60, undefined),
      getLocalControl: () => ({ enable }),
    });

    await startServeHandlerWithArgs('--local-control --open-with-auth');

    expect(mockQr.generate).toHaveBeenCalledOnce();
    expect(mockOpenBrowserSecurely).toHaveBeenCalledWith(
      'http://127.0.0.1:4170/#token=generated-token',
    );
  });

  it('detects shared mock calls fired after a test body returns', async () => {
    queueMicrotask(() => {
      mockOpenBrowserSecurely('http://127.0.0.1:4170/');
    });
    await expect(assertNoLateSharedMockCalls()).rejects.toThrow(
      /openBrowserSecurely/,
    );
  });

  it('forwards --token and --allow-origin through to runQwenServe with --local-control', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'https://127.0.0.1/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close: vi.fn().mockResolvedValue(undefined),
      getLocalControl: () => ({
        enable: vi.fn().mockResolvedValue({
          active: true,
          url: 'http://192.168.1.20:4170/#token=pairing',
          interfaceName: 'en0',
          sleepInhibited: false,
          encrypted: false,
        }),
      }),
    });

    await startServeHandlerWithArgs(
      '--local-control --token fixed --allow-origin http://localhost:3000 --port 0',
    );

    const options = mockRunQwenServe.mock.calls[0]?.[0];
    expect(options).toEqual(
      expect.objectContaining({
        token: 'fixed',
        allowOrigins: ['http://localhost:3000'],
      }),
    );
  });

  it('closes the daemon when pairing output fails', async () => {
    const close = vi.fn().mockRejectedValue(new Error('close failed'));
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    mockQr.generate.mockImplementationOnce(() => {
      throw new Error('QR failed');
    });
    const enable = vi.fn().mockResolvedValue({
      active: true,
      url: 'http://192.168.1.20:4170/#token=pairing',
      interfaceName: 'en0',
      sleepInhibited: false,
      encrypted: false,
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--local-control');
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(close).toHaveBeenCalledOnce();
    expect(stderrWrites.join('')).toContain('QR failed');
    expect(stderrWrites.join('')).not.toContain('close failed');
  });

  it('closes Local Control when the authenticated Web Shell is unavailable', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://0.0.0.0:4170/',
      webShellMounted: false,
      runtimeReady: Promise.resolve(),
      close,
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--local-control');
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(close).toHaveBeenCalledOnce();
    expect(mockQr.generate).not.toHaveBeenCalled();
  });

  it('marks --local-control-address as the operator explicit opt-in (#14136)', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const enable = vi.fn().mockResolvedValue({
      active: true,
      url: 'http://203.0.113.10:4170/#token=pairing',
      interfaceName: 'en0',
      sleepInhibited: false,
      encrypted: false,
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      getLocalControl: () => ({ enable }),
    });

    await startServeHandlerWithArgs(
      '--local-control --local-control-address 203.0.113.10',
    );

    // The flag is what distinguishes the operator's explicit pick from an
    // HTTP-posted string; the service records it as the standing grant.
    expect(enable).toHaveBeenCalledWith({
      address: '203.0.113.10',
      allowExplicitAddress: true,
    });
  });

  it('points a no-LAN-interface failure at --local-control-address (#14136)', async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    // No private candidate exists; the escape hatch is exactly the flag the
    // CLI must name. The shared error message stays client-neutral, so the
    // hint is added here and not in NoLanInterfaceError itself.
    const enable = vi.fn().mockRejectedValue(
      Object.assign(new Error('No private IPv4 address is available.'), {
        code: 'no_lan_interface',
      }),
    );
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--local-control');
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain('No private IPv4 address is available.');
    expect(stderr).toContain('--local-control-address');
    expect(close).toHaveBeenCalledOnce();
  });

  it("lists the host's current addresses when a named address is unknown (#14136)", async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    // The named address is gone (typo, or the network changed after the hint
    // was read): the retry must not be a blind guess. The shared error stays
    // client-neutral; the candidate list is the CLI-only remedy, added here.
    const enable = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            '203.0.113.99 is not an IPv4 address this host can expose right now.',
          ),
          { code: 'unknown_lan_interface' },
        ),
      );
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    mockListExplicitCandidates.mockReturnValue([
      { interfaceName: 'eth0', address: '172.21.106.31' },
    ]);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--local-control --local-control-address 203.0.113.99',
    );
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      '203.0.113.99 is not an IPv4 address this host can expose right now.',
    );
    expect(stderr).toContain('eth0 (172.21.106.31)');
    expect(close).toHaveBeenCalledOnce();
    mockListExplicitCandidates.mockReturnValue([]);
  });

  it('enumerates addresses the automatic filter excludes when a named address is unknown (#14136)', async () => {
    // The host shapes --local-control-address was widened for — VPN-only or
    // public-range intranet — have an EMPTY automatic candidate list; listing
    // only that list would tell the operator nothing about what the host
    // holds. The hint enumerates the acceptance space instead.
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    const enable = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            '203.0.113.99 is not an IPv4 address this host can expose right now.',
          ),
          { code: 'unknown_lan_interface' },
        ),
      );
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    mockListLanCandidates.mockReturnValue([]);
    mockListExplicitCandidates.mockReturnValue([
      { interfaceName: 'en0', address: '203.0.113.10' },
    ]);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--local-control --local-control-address 203.0.113.99',
    );
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      '203.0.113.99 is not an IPv4 address this host can expose right now.',
    );
    expect(stderr).toContain('en0 (203.0.113.10)');
    expect(close).toHaveBeenCalledOnce();
    mockListExplicitCandidates.mockReturnValue([]);
  });

  it('omits the enumeration when the host has no exposable address at all (#14136)', async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    const enable = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            '203.0.113.99 is not an IPv4 address this host can expose right now.',
          ),
          { code: 'unknown_lan_interface' },
        ),
      );
    const close = vi.fn().mockResolvedValue(undefined);
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: true,
      runtimeReady: Promise.resolve(),
      close,
      getLocalControl: () => ({ enable }),
    });
    mockListLanCandidates.mockReturnValue([]);
    mockListExplicitCandidates.mockReturnValue([]);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--local-control --local-control-address 203.0.113.99',
    );
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      '203.0.113.99 is not an IPv4 address this host can expose right now.',
    );
    expect(stderr).not.toContain('This host currently has');
    expect(close).toHaveBeenCalledOnce();
  });

  it('passes normalized named channels to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --channel telegram --channel telegram --channel feishu',
    );

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        channelSelection: { mode: 'names', names: ['telegram', 'feishu'] },
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes compacted replay byte cap to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --compacted-replay-max-bytes 1048576',
    );

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        compactedReplayMaxBytes: 1024 * 1024,
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes --max-total-sessions to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --max-total-sessions 42');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ maxTotalSessions: 42 }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes --memory-project-scope to runQwenServe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --memory-project-scope git-root');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ memoryProjectScope: 'git-root' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes required guard config and keeps its token daemon-local', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --external-tool-guard-mode required ' +
        '--external-tool-guard-endpoint http://127.0.0.1:8787 ' +
        '--external-tool-guard-timeout-ms 2500',
    );

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        externalToolGuard: {
          mode: 'required',
          endpoint: 'http://127.0.0.1:8787',
          token: 'guard-secret',
          timeoutMs: 2500,
        },
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN']).toBeUndefined();
  });

  it('does not pass a provider when mode is off even if config exists', async () => {
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--no-web --external-tool-guard-endpoint http://127.0.0.1:8787',
    );

    expect(mockRunQwenServe.mock.calls[0]?.[0]).not.toHaveProperty(
      'externalToolGuard',
    );
    expect(process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN']).toBeUndefined();
  });

  it('passes --memory-pressure-mode to runQwenServe', async () => {
    // Without this, deleting the `memoryPressureMode` line in the handler
    // leaves every other suite green: the fast path parses the flag in its
    // own module, and the status builder supplies the same default itself.
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --memory-pressure-mode off');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ memoryPressureMode: 'off' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it.each(['off', 'admit', 'enforce'])(
    'passes --child-heap-mode %s to runQwenServe',
    async (mode) => {
      mockRunQwenServe.mockResolvedValueOnce({
        url: 'http://127.0.0.1:4170/',
        webShellMounted: false,
      });

      await startServeHandlerWithArgs(`--no-web --child-heap-mode ${mode}`);

      expect(mockRunQwenServe).toHaveBeenCalledWith(
        expect.objectContaining({ childHeapMode: mode }),
        expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
      );
    },
  );

  it('defaults the child heap mode to observe, and rejects an unknown mode', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ childHeapMode: 'observe' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
    expect(() => buildParser().parseSync('--child-heap-mode unknown')).toThrow(
      /Invalid values/,
    );
  });

  it('defaults the memory pressure mode to observe', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ memoryPressureMode: 'observe' }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('rejects a memory pressure mode outside the choices', () => {
    expect(() =>
      buildParser().parseSync('--memory-pressure-mode enforce'),
    ).toThrow(/Invalid values/);
  });

  it('passes --channel all as an all-channel selection', async () => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs('--no-web --channel all');

    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({
        channelSelection: { mode: 'all' },
      }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('rejects --channel all mixed with concrete channels', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--no-web --channel all --channel telegram',
    );

    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(mockRunQwenServe).not.toHaveBeenCalled();
  });

  it.each([
    ['', true],
    ['--managed-runtime-broker-require-tls=false', false],
  ])('passes Hosted Harness Broker TLS policy for "%s"', async (args, tls) => {
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });
    await startServeHandlerWithArgs(
      `--profile hosted-harness --no-web ${args}`,
    );
    expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
      managedRuntimeBrokerRequireTls: tls,
    });
  });

  it('takes the Broker pair from the environment and removes it', async () => {
    process.env['QWEN_MANAGED_RUNTIME_BROKER_URL'] = 'http://127.0.0.1:4182';
    process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] = 'env-broker-secret';
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    // The runtime snapshots process.env for every process it starts, so the
    // pair must already be gone when it begins.
    let brokerEnvAtRuntimeStart: Array<string | undefined> = [];
    mockRunQwenServe.mockImplementationOnce(async () => {
      brokerEnvAtRuntimeStart = [
        process.env['QWEN_MANAGED_RUNTIME_BROKER_URL'],
        process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'],
      ];
      return { url: 'http://127.0.0.1:4170/', webShellMounted: false };
    });

    await startServeHandlerWithArgs('--profile hosted-harness --no-web');

    expect(brokerEnvAtRuntimeStart).toEqual([undefined, undefined]);
    expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
      managedRuntimeBrokerUrl: 'http://127.0.0.1:4182',
      managedRuntimeBrokerToken: 'env-broker-secret',
    });
    expect(process.env['QWEN_MANAGED_RUNTIME_BROKER_URL']).toBeUndefined();
    expect(process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN']).toBeUndefined();
    expect(stderrWrites.join('')).not.toContain(
      '--managed-runtime-broker-token',
    );
  });

  it('prefers the Broker options and warns about the token on the command line', async () => {
    process.env['QWEN_MANAGED_RUNTIME_BROKER_URL'] = 'http://127.0.0.1:4182';
    process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] = 'env-broker-secret';
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });

    await startServeHandlerWithArgs(
      '--profile hosted-harness --no-web' +
        ' --managed-runtime-broker-url http://127.0.0.1:4200' +
        ' --managed-runtime-broker-token flag-broker-secret',
    );

    expect(mockRunQwenServe.mock.calls[0]?.[0]).toMatchObject({
      managedRuntimeBrokerUrl: 'http://127.0.0.1:4200',
      managedRuntimeBrokerToken: 'flag-broker-secret',
    });
    // The unused environment copy is removed too.
    expect(process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN']).toBeUndefined();
    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      'qwen serve: --managed-runtime-broker-token is visible in the process command line; prefer the QWEN_MANAGED_RUNTIME_BROKER_TOKEN env var.',
    );
    expect(stderr).not.toContain('flag-broker-secret');
  });

  it('rejects --managed-only without --managed before dispatch', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--managed-only');
    expect(argv['managed-only']).toBe(true);
    expect(buildParser().parseSync('')['managed-only']).toBe(false);

    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(stderrWrites.join('')).toContain(
      'qwen serve: --managed-only requires --managed.',
    );
    expect(mockRunQwenServe).not.toHaveBeenCalled();
    expect(mockRunManagedLocalServe).not.toHaveBeenCalled();
  });

  it('rejects --managed-approval-mode without --managed before dispatch', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--managed-approval-mode auto-edit');

    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(stderrWrites.join('')).toContain(
      'qwen serve: --managed-approval-mode requires --managed.',
    );
    expect(mockRunQwenServe).not.toHaveBeenCalled();
    expect(mockRunManagedLocalServe).not.toHaveBeenCalled();
  });

  it('warns about a managed --token on the command line without echoing it', async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    // process.exit must throw, not return: a no-op mock would let the handler
    // fall through the managed branch into the normal serve path and hang.
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });
    mockRunManagedLocalServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      finished: Promise.resolve(0),
      close: vi.fn(),
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--managed --port 0 --token managed-flag-secret',
    );
    // The happy path reaches process.exit(0); the managed catch then re-exits 1.
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      'qwen serve: --token is visible in the process command line',
    );
    expect(stderr).toContain('process.exit(0) called');
    expect(stderr).not.toContain('managed-flag-secret');
    expect(mockRunManagedLocalServe).toHaveBeenCalledOnce();
  });

  it('warns on --managed-db-password without echoing it and requires --managed for --managed-db-* flags', async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });
    mockRunManagedLocalServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      finished: Promise.resolve(0),
      close: vi.fn(),
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync(
      '--managed --port 0 --managed-db-url jdbc:mysql://127.0.0.1:3306/app --managed-db-username qwen --managed-db-password top-secret-db-pass',
    );
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    const stderr = stderrWrites.join('');
    expect(stderr).toContain(
      'qwen serve: --managed-db-password is visible in the process command line',
    );
    expect(stderr).not.toContain('top-secret-db-pass');
    expect(mockRunManagedLocalServe).toHaveBeenCalledWith(
      expect.objectContaining({
        databaseUrl: 'jdbc:mysql://127.0.0.1:3306/app',
        databaseUsername: 'qwen',
        databasePassword: 'top-secret-db-pass',
      }),
    );

    stderrWrites.length = 0;
    const withoutManaged = buildParser().parseSync(
      '--port 0 --managed-db-url jdbc:mysql://127.0.0.1:3306/app',
    );
    await expect(
      handler(withoutManaged as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');
    expect(stderrWrites.join('')).toContain(
      'qwen serve: --managed-db-url requires --managed.',
    );
  });

  it('dispatches --managed --managed-only with managedOnly: true to runManagedLocalServe', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });
    mockRunManagedLocalServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170',
      finished: Promise.resolve(0),
      close: vi.fn(),
    });

    const handler = serveCommand.handler;
    if (!handler) throw new Error('serve handler missing');
    const argv = buildParser().parseSync('--managed --managed-only --port 0');
    await expect(
      handler(argv as Parameters<typeof handler>[0]),
    ).rejects.toThrow('process.exit(1) called');

    expect(mockRunQwenServe).not.toHaveBeenCalled();
    expect(mockRunManagedLocalServe).toHaveBeenCalledWith(
      expect.objectContaining({
        port: 0,
        managedOnly: true,
      }),
    );
  });
});

describe('maybeOpenWebShellBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockShouldLaunchBrowser.mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const firstOpenedUrl = () =>
    String(mockOpenBrowserSecurely.mock.calls[0]?.[0]);

  it('does nothing when --open is false', async () => {
    await maybeOpenWebShellBrowser(
      { url: 'http://127.0.0.1:4170/', webShellMounted: true },
      false,
    );
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('does nothing when the Web Shell is not mounted', async () => {
    await maybeOpenWebShellBrowser(
      { url: 'http://127.0.0.1:4170/', webShellMounted: false },
      true,
    );
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('does nothing when shouldLaunchBrowser() is false', async () => {
    mockShouldLaunchBrowser.mockReturnValue(false);
    await maybeOpenWebShellBrowser(
      { url: 'http://127.0.0.1:4170/', webShellMounted: true },
      true,
    );
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  it('prints a fragment URL for authenticated open in headless environments', async () => {
    mockShouldLaunchBrowser.mockReturnValue(false);
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    await maybeOpenWebShellBrowser(
      {
        url: 'http://127.0.0.1:4170/',
        webShellMounted: true,
        resolvedToken: 'temporary-secret',
      },
      true,
      true,
    );

    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    expect(stderrWrites.join('')).toContain(
      'http://127.0.0.1:4170/#token=temporary-secret',
    );
  });

  it('rewrites a wildcard bind host to loopback', async () => {
    await maybeOpenWebShellBrowser(
      { url: 'http://0.0.0.0:4170/', webShellMounted: true },
      true,
    );
    expect(firstOpenedUrl()).toContain('127.0.0.1');
    expect(firstOpenedUrl()).not.toContain('0.0.0.0');
  });

  it('puts the token in the URL fragment, not the query', async () => {
    await maybeOpenWebShellBrowser(
      {
        url: 'http://127.0.0.1:4170/',
        webShellMounted: true,
        resolvedToken: 'secret',
      },
      true,
    );
    expect(firstOpenedUrl()).toContain('#token=secret');
    expect(firstOpenedUrl()).not.toContain('?token=');
  });

  it('skips --open when the runtime failed to mount', async () => {
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    await maybeOpenWebShellBrowser(
      {
        url: 'http://127.0.0.1:4170/',
        webShellMounted: true,
        runtimeReady: Promise.reject(new Error('runtime boom')),
      },
      true,
    );

    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
    expect(stderrWrites.join('')).toContain(
      'qwen serve: Web Shell runtime not ready; skipping --open: runtime boom',
    );
  });

  it('swallows openBrowserSecurely failures (never throws)', async () => {
    mockOpenBrowserSecurely.mockRejectedValueOnce(new Error('boom'));
    await expect(
      maybeOpenWebShellBrowser(
        { url: 'http://127.0.0.1:4170/', webShellMounted: true },
        true,
      ),
    ).resolves.toBeUndefined();
  });

  it('prints the authenticated URL when browser launch fails', async () => {
    mockOpenBrowserSecurely.mockRejectedValueOnce(new Error('boom'));
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    await maybeOpenWebShellBrowser(
      {
        url: 'http://127.0.0.1:4170/',
        webShellMounted: true,
        resolvedToken: 'temporary-secret',
      },
      true,
      true,
    );

    expect(stderrWrites.join('')).toContain(
      'Please open this URL manually: ' +
        'http://127.0.0.1:4170/#token=temporary-secret',
    );
  });
});

describe('serve startup import boundary', () => {
  // The dev entrypoint pays a cold tsx transform before the daemon can listen,
  // so this wait is CPU-bound, not a fixed cost: measured 12s on an idle host
  // and 88s on a shared one running several jobs at once. RUNNER_NAME is unset
  // on some shared pools, so the budget cannot be keyed to it.
  const startupMs = 180_000;
  const testMs = 200_000;

  it(
    'reaches listening through the dev entrypoint without loading interactive Ink internals first',
    async () => {
      const workspace = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qws-import-boundary-')),
      );
      const qwenHome = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qws-import-boundary-home-')),
      );
      const root = path.resolve(process.cwd(), '../..');
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        QWEN_CODE_NO_RELAUNCH: '1',
        QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
        QWEN_HOME: qwenHome,
        QWEN_RUNTIME_DIR: workspace,
        QWEN_SERVE_RATE_LIMIT: '0',
      };
      delete childEnv['VITEST_WORKER_ID'];
      const child = spawn(
        process.execPath,
        [
          path.join(root, 'scripts/dev.js'),
          'serve',
          '--port',
          '0',
          '--hostname',
          '127.0.0.1',
          '--workspace',
          workspace,
          '--no-web',
          '--no-open',
          '--rate-limit-prompt',
          '0',
          '--rate-limit-window-ms',
          '1',
        ],
        {
          cwd: root,
          detached: process.platform !== 'win32',
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      let stdout = '';
      let stderr = '';
      let childExited = false;
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => {
          childExited = true;
          resolve();
        });
      });
      const waitForExit = (ms: number) =>
        Promise.race([
          exited,
          new Promise<'timeout'>((resolve) =>
            setTimeout(resolve, ms, 'timeout'),
          ),
        ]);
      const cleanup = async () => {
        if (child.pid === undefined) return;
        const childPid = child.pid;
        const signalProcessTree = (signal: NodeJS.Signals) => {
          if (process.platform === 'win32') {
            spawnSync('taskkill', ['/pid', String(childPid), '/T', '/F']);
            return;
          }
          process.kill(-childPid, signal);
        };
        try {
          signalProcessTree('SIGTERM');
        } catch {
          // Process may have already exited.
        }
        if (!childExited) {
          await waitForExit(2_000);
        }
        if (process.platform !== 'win32') {
          try {
            signalProcessTree('SIGKILL');
          } catch {
            // Process may have already exited.
          }
          if (!childExited) {
            await waitForExit(2_000);
          }
        }
      };
      const removeTempDir = async (dir: string) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
            return;
          } catch (err) {
            if (attempt === 4) throw err;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      };
      const processGroupHasMembers = (pgid: number): boolean => {
        if (process.platform === 'win32') return false;
        const result = spawnSync('ps', ['-o', 'pid=', '-g', String(pgid)], {
          encoding: 'utf8',
        });
        if (result.status !== 0) return false;
        return result.stdout
          .split(/\s+/)
          .some((pid) => pid.length > 0 && Number(pid) > 0);
      };
      const waitForProcessGroupExit = async (pgid: number) => {
        if (process.platform === 'win32') return;
        for (let attempt = 0; attempt < 20; attempt++) {
          if (!processGroupHasMembers(pgid)) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`serve process group ${pgid} did not exit`);
      };

      try {
        const reachedListening = await new Promise<boolean>(
          (resolve, reject) => {
            const timeout = setTimeout(() => {
              void cleanup();
              reject(
                new Error(
                  `serve did not reach listening\nstdout:\n${stdout}\nstderr:\n${stderr}`,
                ),
              );
            }, startupMs);

            child.stdout.on('data', (chunk: Buffer) => {
              stdout += chunk.toString('utf8');
              if (stdout.includes('qwen serve listening on')) {
                clearTimeout(timeout);
                void cleanup();
                resolve(true);
              }
            });
            child.stderr.on('data', (chunk: Buffer) => {
              stderr += chunk.toString('utf8');
              if (
                stderr.includes('ERR_PACKAGE_PATH_NOT_EXPORTED') ||
                stderr.includes('ink/dom') ||
                stderr.includes('ink/components/CursorContext')
              ) {
                clearTimeout(timeout);
                void cleanup();
                reject(new Error(stderr));
              }
            });
            child.on('error', (err) => {
              clearTimeout(timeout);
              reject(err);
            });
            child.on('exit', (code, signal) => {
              if (stdout.includes('qwen serve listening on')) return;
              clearTimeout(timeout);
              reject(
                new Error(
                  `serve exited before listening: code=${code} signal=${signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
                ),
              );
            });
          },
        );

        expect(reachedListening).toBe(true);
      } finally {
        await cleanup();
        if (child.pid !== undefined) {
          await waitForProcessGroupExit(child.pid);
        }
        await removeTempDir(workspace);
        await removeTempDir(qwenHome);
      }
    },
    testMs,
  );
});

describe('serve tokenQr resolution', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...originalEnv,
      QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
    };
    mockRunQwenServe.mockResolvedValue({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });
  });

  afterEach(async () => {
    try {
      await assertNoLateSharedMockCalls();
    } finally {
      process.env = originalEnv;
      vi.restoreAllMocks();
    }
  });

  it('sets tokenQr from the --token-qr flag', async () => {
    await startServeHandlerWithArgs('--token-qr --no-web');
    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ tokenQr: true }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('passes an explicit --no-token-qr through as false', async () => {
    await startServeHandlerWithArgs('--no-token-qr --no-web');
    expect(mockRunQwenServe).toHaveBeenCalledWith(
      expect.objectContaining({ tokenQr: false }),
      expect.objectContaining({ updateRestartArgv: process.argv.slice(2) }),
    );
  });

  it('leaves tokenQr unset by default', async () => {
    await startServeHandlerWithArgs('--no-web');
    expect(mockRunQwenServe.mock.calls[0]?.[0]).not.toHaveProperty('tokenQr');
  });
});

describe('serve startup malformed workspace settings', () => {
  afterEach(async () => {
    await assertNoLateSharedMockCalls();
  });

  it('keeps malformed workspace settings intact', async () => {
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'serve-malformed-'),
    );
    const settingsPath = path.join(workspace, '.qwen', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const malformed = '{"tools": {';
    fs.writeFileSync(settingsPath, malformed, 'utf8');
    mockRunQwenServe.mockResolvedValueOnce({
      url: 'http://127.0.0.1:4170/',
      webShellMounted: false,
    });
    try {
      await startServeHandlerWithArgs(`--no-web --workspace ${workspace}`);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(malformed);
      expect(fs.existsSync(`${settingsPath}.corrupted`)).toBe(false);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
