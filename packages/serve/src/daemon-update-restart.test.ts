/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  closeDaemonForUpdateRestart,
  createDaemonUpdateRestarter,
} from './daemon-update-restart.js';
import { validateAndCanonicalizeWorkspaceInput } from './startup-workspaces.js';
import { WorkspaceRegistrationStore } from './workspace-registration-store.js';

const execve = vi.fn<NonNullable<typeof process.execve>>();

describe('daemon update restart', () => {
  let directory: string;
  beforeEach(async () => {
    execve.mockReset();
    vi.stubGlobal('process', { ...process, execve });
    directory = await mkdtemp(join(os.tmpdir(), 'qwen-update-restart-'));
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  });

  it('preserves the CLI configuration and effective port/token while clearing version pins', async () => {
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    const events: string[] = [];
    execve.mockImplementation(() => {
      events.push('exec');
      return undefined as never;
    });
    const close = vi.fn(async () => {
      events.push('close');
    });
    const env = {
      QWEN_SERVER_TOKEN: 'stale',
      QWEN_CODE_MANAGED_NPM_PIN: 'old',
      QWEN_CODE_STARTUP_VERSION: '1.0.0',
      QWEN_CODE_RELAUNCH_ARGS: '[]',
      CLI_VERSION: '1.0.0',
      QWEN_HOME: '/home/qwen',
    };
    let port = 0;
    const restart = createDaemonUpdateRestarter({
      argv: [
        'serve',
        '--workspace',
        '/project one',
        '--workspace=/project-two',
        '--port=0',
        '--hostname',
        '0.0.0.0',
        '--token',
        'argv-secret',
        '--open-with-auth',
        '--allow-origin',
        'https://host',
        '--require-auth',
        '--tls-cert=/cert.pem',
        '--tls-key=/key.pem',
      ],
      env,
      token: 'effective-secret',
      externalToolGuardToken: 'guard-secret',
      managedRuntimeBrokerUrl: 'http://127.0.0.1:4182',
      managedRuntimeBrokerToken: 'broker-secret',
      getPort: () => port,
      close,
    });
    port = 48123;
    expect(restart).toBeTypeOf('function');
    await restart!(launcher);
    expect(events).toEqual(['close', 'exec']);
    expect(execve).toHaveBeenCalledWith(
      process.execPath,
      [
        process.execPath,
        ...process.execArgv,
        launcher,
        'serve',
        '--workspace',
        '/project one',
        '--workspace=/project-two',
        '--hostname',
        '0.0.0.0',
        '--allow-origin',
        'https://host',
        '--require-auth',
        '--tls-cert=/cert.pem',
        '--tls-key=/key.pem',
        '--port',
        '48123',
      ],
      {
        QWEN_HOME: '/home/qwen',
        QWEN_SERVER_TOKEN: 'effective-secret',
        QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'guard-secret',
        QWEN_MANAGED_RUNTIME_BROKER_URL: 'http://127.0.0.1:4182',
        QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'broker-secret',
      },
    );
    expect(env.QWEN_CODE_MANAGED_NPM_PIN).toBe('old');
    const verified = JSON.stringify({
      bootstrap: launcher,
      updateRoot: directory,
      version: '2.0.0',
    });
    await restart!(launcher, verified);
    expect(execve.mock.calls.at(-1)?.[2]?.['QWEN_CODE_MANAGED_NPM_PIN']).toBe(
      verified,
    );
  });

  it('strips one-shot managed-local flags and moves --managed-db-password to env', async () => {
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    execve.mockReturnValue(undefined as never);
    const restart = createDaemonUpdateRestarter({
      argv: [
        'serve',
        '--managed',
        '--managed-only',
        '--managed-data-dir',
        '/var/lib/qwen-managed',
        '--reset-local-storage',
        '--no-reset-local-storage',
        '--reset-local-storage=true',
        '--reset-local-storage',
        'false',
        '--managed-db-url',
        'jdbc:mysql://127.0.0.1:3306/qwen',
        '--managed-db-username',
        'qwen',
        '--managed-db-password',
        'cli-db-secret',
        '--managed-db-password=inline-secret',
        '--port',
        '0',
      ],
      env: {
        QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE: '/etc/mysql.pw',
        CUSTOM_DB_ENV: 'kept-secret',
      },
      token: 'managed-token',
      managedLocalDbPassword: 'cli-db-secret',
      getPort: () => 4175,
      close: async () => {},
    });
    expect(restart).toBeTypeOf('function');
    await restart!(launcher);
    expect(execve).toHaveBeenCalledWith(
      process.execPath,
      [
        process.execPath,
        ...process.execArgv,
        launcher,
        'serve',
        '--managed',
        '--managed-only',
        '--managed-data-dir',
        '/var/lib/qwen-managed',
        '--managed-db-url',
        'jdbc:mysql://127.0.0.1:3306/qwen',
        '--managed-db-username',
        'qwen',
        '--port',
        '4175',
      ],
      {
        CUSTOM_DB_ENV: 'kept-secret',
        QWEN_SERVER_TOKEN: 'managed-token',
        QWEN_MANAGED_LOCAL_DB_PASSWORD: 'cli-db-secret',
      },
    );
  });

  it('propagates processStartedAt as a PID-bound env marker and drops stale markers when omitted', async () => {
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    execve.mockReturnValue(undefined as never);

    const restartWithStart = createDaemonUpdateRestarter({
      argv: ['serve', '--managed', '--port', '0'],
      env: {
        QWEN_SERVE_PROCESS_STARTED_AT: '9999:2026-01-01T00:00:00.000Z',
      },
      processStartedAt: '2026-12-23T01:00:00.000Z',
      getPort: () => 4176,
      close: async () => {},
    });
    await restartWithStart!(launcher);
    const [, , envWithStart] = execve.mock.calls[0] as [
      string,
      string[],
      NodeJS.ProcessEnv,
    ];
    expect(envWithStart['QWEN_SERVE_PROCESS_STARTED_AT']).toBe(
      `${process.pid}:2026-12-23T01:00:00.000Z`,
    );

    execve.mockClear();
    const restartWithoutStart = createDaemonUpdateRestarter({
      argv: ['serve', '--port', '0'],
      env: {
        QWEN_SERVE_PROCESS_STARTED_AT: '9999:2026-01-01T00:00:00.000Z',
      },
      getPort: () => 4177,
      close: async () => {},
    });
    await restartWithoutStart!(launcher);
    const [, , envWithoutStart] = execve.mock.calls[0] as [
      string,
      string[],
      NodeJS.ProcessEnv,
    ];
    expect(envWithoutStart['QWEN_SERVE_PROCESS_STARTED_AT']).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'executes the standalone shim and preserves trusted tokenless mode',
    async () => {
      const launcher = join(directory, 'qwen');
      await writeFile(launcher, '#!/usr/bin/env sh\nprintf "0.24.6\\n"\n');
      await chmod(launcher, 0o755);
      execve.mockReturnValue(undefined as never);
      const restart = createDaemonUpdateRestarter({
        argv: [
          'serve',
          '--port',
          '0',
          '--open',
          'true',
          '--open-with-auth=false',
          '--no-open',
        ],
        env: { QWEN_SERVER_TOKEN: 'unused' },
        getPort: () => 4170,
        close: async () => {},
      });
      await restart!(launcher);
      expect(execve).toHaveBeenCalledWith(
        launcher,
        [launcher, 'serve', '--port', '4170'],
        {},
      );
    },
  );

  it.each(['win32', 'os400'] as const)(
    'does not provide a restart callback on %s',
    (platform) => {
      vi.spyOn(os, 'platform').mockReturnValue(platform as NodeJS.Platform);
      expect(
        createDaemonUpdateRestarter({
          argv: ['serve'],
          env: {},
          getPort: () => 4170,
          close: async () => {},
        }),
      ).toBeUndefined();
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['missing shebang', 'printf "0.24.6\\n"\n'],
    ['failed startup', '#!/usr/bin/env sh\nexit 3\n'],
    ['invalid version', '#!/usr/bin/env sh\nprintf "invalid\\n"\n'],
  ])('does not close the daemon for %s', async (_reason, content) => {
    const launcher = join(directory, 'qwen');
    await writeFile(launcher, content);
    await chmod(launcher, 0o755);
    const close = vi.fn();
    const restart = createDaemonUpdateRestarter({
      argv: ['serve'],
      env: { PATH: '/usr/bin:/bin' },
      getPort: () => 4170,
      close,
    });
    await expect(restart!(launcher)).rejects.toThrow();
    expect(close).not.toHaveBeenCalled();
    expect(execve).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'checks the launcher with the environment used for restart',
    async () => {
      const launcher = join(directory, 'qwen');
      await writeFile(launcher, '#!/usr/bin/env sh\nprintf "0.24.6\\n"\n');
      await chmod(launcher, 0o755);
      const close = vi.fn();
      const restart = createDaemonUpdateRestarter({
        argv: ['serve'],
        env: { PATH: directory },
        getPort: () => 4170,
        close,
      });
      await expect(restart!(launcher)).rejects.toThrow();
      expect(close).not.toHaveBeenCalled();
      expect(execve).not.toHaveBeenCalled();
    },
  );

  it('requires execve and an unambiguous serve entrypoint', () => {
    const options = { env: {}, getPort: () => 4170, close: async () => {} };
    expect(
      createDaemonUpdateRestarter({ ...options, argv: ['other-app'] }),
    ).toBeUndefined();
    expect(
      createDaemonUpdateRestarter({
        ...options,
        argv: ['serve', '--', '--port', '0'],
      }),
    ).toBeUndefined();
    vi.stubGlobal('process', { ...process, execve: undefined });
    expect(
      createDaemonUpdateRestarter({ ...options, argv: ['serve'] }),
    ).toBeUndefined();
  });

  it.each(['inline', 'separate'])(
    'checks the %s scratch root before close and leaves creation to the replacement',
    async (format) => {
      const launcher = join(directory, 'cli-entry.js');
      await writeFile(launcher, '');
      execve.mockReturnValue(undefined as never);
      const root = join(directory, 'scratch=root');
      const flag =
        format === 'inline'
          ? [`--scratch-root=${root}`]
          : ['--scratch-root', root];
      const close = vi.fn(async () => {});
      await mkdir(root, { mode: 0o700 });
      const restart = createDaemonUpdateRestarter({
        argv: ['serve', ...flag],
        env: { QWEN_HOME: directory },
        getPort: () => 4170,
        close,
      });

      await rename(root, join(directory, 'old-root'));
      await writeFile(root, '');
      await expect(restart!(launcher)).rejects.toThrow(
        /scratch root.*directory/i,
      );
      expect(close).not.toHaveBeenCalled();
      expect(execve).not.toHaveBeenCalled();

      await rm(root);
      await restart!(launcher);
      expect(close).toHaveBeenCalledOnce();
      expect(existsSync(root)).toBe(false);
      expect(execve).toHaveBeenCalledOnce();
      expect(execve).toHaveBeenCalledWith(
        process.execPath,
        [
          process.execPath,
          ...process.execArgv,
          launcher,
          'serve',
          ...flag,
          '--port',
          '4170',
        ],
        expect.any(Object),
      );
    },
  );

  it.each(['live', 'restored', 'boot'])(
    'refuses a scratch root inside a %s workspace before close',
    async (source) => {
      const launcher = join(directory, 'cli-entry.js');
      await writeFile(launcher, '');
      const primary = join(directory, 'primary');
      const other = join(directory, 'other');
      const root = join(other, 'scratch');
      await mkdir(primary);
      await mkdir(other);
      const close = vi.fn(async () => {});
      const restart = createDaemonUpdateRestarter({
        argv: [
          'serve',
          '--workspace',
          primary,
          ...(source === 'boot' ? [other] : []),
          '--scratch-root',
          root,
        ],
        env: { QWEN_HOME: directory },
        getPort: () => 4170,
        getStartupWorkspaces: () =>
          source === 'live' ? [primary, other] : [primary],
        validateWorkspace:
          source === 'boot' ? undefined : validateAndCanonicalizeWorkspaceInput,
        close,
      });
      if (source === 'restored') {
        const store = new WorkspaceRegistrationStore(
          realpathSync.native(primary),
          directory,
        );
        await store.add(realpathSync.native(other));
      }

      await expect(restart!(launcher)).rejects.toThrow(
        /scratch root.*conflict/i,
      );
      expect(close).not.toHaveBeenCalled();
      expect(execve).not.toHaveBeenCalled();
      expect(existsSync(root)).toBe(false);
    },
  );

  it('does not close the daemon for a missing launcher or execute after failed drain', async () => {
    execve.mockReturnValue(undefined as never);
    const close = vi.fn().mockRejectedValue(new Error('Drain failed'));
    const restart = createDaemonUpdateRestarter({
      argv: ['serve'],
      env: {},
      getPort: () => 4170,
      close,
    });
    await expect(restart!(join(directory, 'missing'))).rejects.toThrow();
    expect(close).not.toHaveBeenCalled();
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    await expect(restart!(launcher)).rejects.toThrow('Drain failed');
    expect(execve).not.toHaveBeenCalled();
  });

  it('continues to execve after a non-blocking post-listener close error and force-kills remaining children', async () => {
    execve.mockReturnValue(undefined as never);
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    const firstTarget = {
      killAllSync: vi.fn(() => {
        throw new Error('first target failed');
      }),
    };
    const secondTarget = { killAllSync: vi.fn() };
    const warnings: string[] = [];
    const aggregate = new AggregateError(
      [
        new Error(
          'ACP child pid=914784 process-tree snapshot exceeded 4096 processes or depth 32',
        ),
      ],
      'ACP child process shutdown failed',
    );
    const restart = createDaemonUpdateRestarter({
      argv: ['serve'],
      env: {},
      getPort: () => 4170,
      close: () =>
        closeDaemonForUpdateRestart({
          lifecycle: {
            close: async () => {
              throw aggregate;
            },
            isListenerClosed: () => true,
          },
          hasBlockingShutdownState: () => false,
          getCleanupTargets: () => [firstTarget, undefined, secondTarget],
          logWarning: (message) => warnings.push(message),
        }),
    });

    await restart!(launcher);

    expect(firstTarget.killAllSync).toHaveBeenCalledOnce();
    expect(secondTarget.killAllSync).toHaveBeenCalledOnce();
    expect(warnings).toEqual([
      'qwen serve: continuing update restart after incomplete shutdown: ACP child process shutdown failed: ACP child pid=914784 process-tree snapshot exceeded 4096 processes or depth 32',
    ]);
    expect(execve).toHaveBeenCalledOnce();
  });

  it('waits for the swept children to be reaped before execve replaces the image', async () => {
    execve.mockReturnValue(undefined as never);
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    // Only a real timer flips this, so microtask hops between the sweep and
    // execve cannot satisfy it — that is the permanent-<defunct> hazard.
    let reaped = false;
    const settleTimer = setTimeout(() => {
      reaped = true;
    }, 120);
    let execveSawReaped: boolean | undefined;
    execve.mockImplementation((() => {
      execveSawReaped = reaped;
    }) as never);
    const target = {
      killAllSync: vi.fn(),
      get activeProcessCount() {
        return reaped ? 0 : 1;
      },
    };
    try {
      const restart = createDaemonUpdateRestarter({
        argv: ['serve'],
        env: {},
        getPort: () => 4170,
        close: () =>
          closeDaemonForUpdateRestart({
            lifecycle: {
              close: async () => {
                throw new Error('ACP child process shutdown failed');
              },
              isListenerClosed: () => true,
            },
            hasBlockingShutdownState: () => false,
            getCleanupTargets: () => [target],
            logWarning: () => {},
          }),
      });

      await restart!(launcher);

      expect(target.killAllSync).toHaveBeenCalledOnce();
      expect(execveSawReaped).toBe(true);
    } finally {
      clearTimeout(settleTimer);
    }
  });

  it('still replaces the image when a swept child never settles', async () => {
    execve.mockReturnValue(undefined as never);
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    const wedged = { killAllSync: vi.fn(), activeProcessCount: 1 };
    const restart = createDaemonUpdateRestarter({
      argv: ['serve'],
      env: {},
      getPort: () => 4170,
      close: () =>
        closeDaemonForUpdateRestart({
          lifecycle: {
            close: async () => {
              throw new Error('ACP child process shutdown failed');
            },
            isListenerClosed: () => true,
          },
          hasBlockingShutdownState: () => false,
          getCleanupTargets: () => [wedged],
          logWarning: () => {},
        }),
    });

    await restart!(launcher);

    expect(execve).toHaveBeenCalledOnce();
  });

  it('keeps the innermost cause when close rejects with nested aggregates', async () => {
    execve.mockReturnValue(undefined as never);
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    const warnings: string[] = [];
    const nested = new AggregateError(
      [
        new Error('Worktree retention drain is incomplete.'),
        new AggregateError(
          [
            new Error(
              'ACP child pid=914784 process-tree snapshot exceeded 4096 processes or depth 32',
            ),
          ],
          'ACP child process shutdown failed',
        ),
      ],
      'Serve app shutdown is incomplete.',
    );
    const restart = createDaemonUpdateRestarter({
      argv: ['serve'],
      env: {},
      getPort: () => 4170,
      close: () =>
        closeDaemonForUpdateRestart({
          lifecycle: {
            close: async () => {
              throw nested;
            },
            isListenerClosed: () => true,
          },
          hasBlockingShutdownState: () => false,
          getCleanupTargets: () => [],
          logWarning: (message) => warnings.push(message),
        }),
    });

    await restart!(launcher);

    expect(warnings).toEqual([
      'qwen serve: continuing update restart after incomplete shutdown: Serve app shutdown is incomplete.: Worktree retention drain is incomplete.; ACP child process shutdown failed: ACP child pid=914784 process-tree snapshot exceeded 4096 processes or depth 32',
    ]);
  });

  it('skips recovery cleanup and warnings when close succeeds cleanly', async () => {
    execve.mockReturnValue(undefined as never);
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    const isListenerClosed = vi.fn(() => false);
    const hasBlockingShutdownState = vi.fn(() => true);
    const getCleanupTargets = vi.fn(() => []);
    const logWarning = vi.fn();
    const restart = createDaemonUpdateRestarter({
      argv: ['serve'],
      env: {},
      getPort: () => 4170,
      close: () =>
        closeDaemonForUpdateRestart({
          lifecycle: {
            close: async () => {},
            isListenerClosed,
          },
          hasBlockingShutdownState,
          getCleanupTargets,
          logWarning,
        }),
    });

    await restart!(launcher);

    expect(isListenerClosed).not.toHaveBeenCalled();
    expect(hasBlockingShutdownState).not.toHaveBeenCalled();
    expect(getCleanupTargets).not.toHaveBeenCalled();
    expect(logWarning).not.toHaveBeenCalled();
    expect(execve).toHaveBeenCalledOnce();
  });

  it.each([
    ['listener did not close', false, false],
    ['blocking channel worker lease error', true, true],
  ] as const)(
    'aborts execve when close fails due to %s',
    async (_reason, listenerClosed, blocking) => {
      execve.mockReturnValue(undefined as never);
      const launcher = join(directory, 'cli-entry.js');
      await writeFile(launcher, '');
      const target = { killAllSync: vi.fn() };
      const logWarning = vi.fn();
      const restart = createDaemonUpdateRestarter({
        argv: ['serve'],
        env: {},
        getPort: () => 4170,
        close: () =>
          closeDaemonForUpdateRestart({
            lifecycle: {
              close: async () => {
                throw new Error('cannot replace yet');
              },
              isListenerClosed: () => listenerClosed,
            },
            hasBlockingShutdownState: () => blocking,
            getCleanupTargets: () => [target],
            logWarning,
          }),
      });

      await expect(restart!(launcher)).rejects.toThrow('cannot replace yet');
      expect(target.killAllSync).not.toHaveBeenCalled();
      expect(logWarning).not.toHaveBeenCalled();
      expect(execve).not.toHaveBeenCalled();
    },
  );
});

it.skipIf(!process.execve || ['win32', 'os400'].includes(process.platform))(
  'keeps the listener alive when a real executable has a missing interpreter',
  async () => {
    const directory = await mkdtemp(join(os.tmpdir(), 'qwen-update-native-'));
    try {
      const launcher = join(directory, 'qwen');
      await writeFile(
        launcher,
        `#!${join(directory, 'missing-interpreter')}\n`,
      );
      await chmod(launcher, 0o755);
      const source = `
        import assert from 'node:assert/strict';
        import { createServer } from 'node:http';
        import { createDaemonUpdateRestarter } from ${JSON.stringify(new URL('./daemon-update-restart.ts', import.meta.url).href)};
        const server = createServer((_req, res) => res.end('alive'));
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        let closed = false;
        const restart = createDaemonUpdateRestarter({
          argv: ['serve'], env: process.env, getPort: () => port,
          close: async () => {
            closed = true;
            await new Promise(resolve => server.close(resolve));
          },
        });
        try {
          await assert.rejects(restart(${JSON.stringify(launcher)}));
          const response = await fetch('http://127.0.0.1:' + port);
          console.log(JSON.stringify({ closed, status: response.status, body: await response.text() }));
        } finally {
          server.closeAllConnections();
          await new Promise(resolve => server.close(resolve));
        }
      `;
      const { stdout } = await promisify(execFile)(
        '/bin/sh',
        [
          '-c',
          'ulimit -c 0; exec "$@"',
          'qwen-update-test',
          process.execPath,
          '--import',
          createRequire(import.meta.url).resolve('tsx'),
          '--input-type=module',
          '--eval',
          source,
        ],
        { timeout: 15_000 },
      );
      expect(JSON.parse(stdout)).toEqual({
        closed: false,
        status: 200,
        body: 'alive',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);

it.skipIf(!process.execve || ['win32', 'os400'].includes(process.platform))(
  'reaps in-flight gh subprocesses before execve so no defunct children survive restart',
  async () => {
    const directory = await mkdtemp(join(os.tmpdir(), 'qwen-update-reap-'));
    try {
      const repoDir = join(directory, 'repo');
      const binDir = join(directory, 'bin');
      const marker = join(directory, 'gh-pid');
      await mkdir(join(repoDir, '.git'), { recursive: true });
      await mkdir(binDir, { recursive: true });

      const fakeGh = join(binDir, 'gh');
      await writeFile(
        fakeGh,
        `#!/bin/sh
trap '' TERM
echo $$ > ${JSON.stringify(marker)}
sleep 30
printf '[]\\n'
`,
      );
      await chmod(fakeGh, 0o755);

      const nextLauncher = join(directory, 'next-daemon.js');
      await writeFile(
        nextLauncher,
        `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
setTimeout(() => {
  const ghPid = fs.readFileSync(${JSON.stringify(marker)}, 'utf8').trim();
  let psForGh = '';
  try {
    psForGh = execFileSync('ps', ['-o', 'pid=,ppid=,stat=,comm=', '-p', ghPid], { encoding: 'utf8' }).trim();
  } catch {
    psForGh = '';
  }
  const defunctChildren = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat=,comm='], { encoding: 'utf8' })
    .split('\\n')
    .map((line) => line.trim())
    .filter((line) => {
      const m = line.match(/^(\\d+)\\s+(\\d+)\\s+(\\S+)/);
      return m !== null && Number(m[2]) === process.pid && /^Z/.test(m[3]);
    });
  console.log(JSON.stringify({ ghPid, psForGh, defunctChildren }));
  process.exit(0);
}, 200);
`,
      );

      const githubPrsHref = pathToFileURL(
        createRequire(import.meta.url).resolve(
          '@qwen-code/qwen-code-core/utils/github-prs.js',
        ),
      ).href;
      const driverPath = join(directory, 'driver.mjs');
      await writeFile(
        driverPath,
        `
import fs from 'node:fs';
import { fetchGitHubPullRequests } from ${JSON.stringify(githubPrsHref)};
import { createDaemonUpdateRestarter } from ${JSON.stringify(new URL('./daemon-update-restart.ts', import.meta.url).href)};

const restart = createDaemonUpdateRestarter({
  argv: ['serve'],
  env: process.env,
  getPort: () => 4170,
  close: async () => {},
});

void fetchGitHubPullRequests(${JSON.stringify(repoDir)}, {
  ...process.env,
  PATH: ${JSON.stringify(binDir)} + ':' + (process.env.PATH ?? ''),
});

const deadline = Date.now() + 5_000;
while (!fs.existsSync(${JSON.stringify(marker)}) && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 20));
}
await restart(${JSON.stringify(nextLauncher)});
`,
      );

      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--import', createRequire(import.meta.url).resolve('tsx'), driverPath],
        { timeout: 15_000 },
      );
      expect(JSON.parse(stdout.trim())).toMatchObject({
        psForGh: '',
        defunctChildren: [],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);
