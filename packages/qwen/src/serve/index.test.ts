/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resetServeFastPathHomeEnvBootstrapForTesting } from '@qwen-code/serve/fast-path-settings.js';
import { getServeHost, resetServeHost } from '@qwen-code/serve/host.js';
// Loaded here so that their cold import does not count against a test's timeout.
import '@qwen-code/serve/fast-path.js';
import '@qwen-code/serve/support/commands/serve.js';
import '../legacy-tool-settings.js';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { handleUncaughtException, runServeEntry } from './index.js';

const mocks = vi.hoisted(() => ({
  tryRunServeFastPath: vi.fn(),
  serveHandler: vi.fn(),
  daemonHandler: vi.fn(),
}));

vi.mock('@qwen-code/serve/fast-path.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  tryRunServeFastPath: mocks.tryRunServeFastPath,
}));
vi.mock(
  '@qwen-code/serve/support/commands/serve.js',
  async (importOriginal) => {
    const { serveCommand } =
      await importOriginal<
        typeof import('@qwen-code/serve/support/commands/serve.js')
      >();
    return { serveCommand: { ...serveCommand, handler: mocks.serveHandler } };
  },
);
vi.mock('@qwen-code/serve/support/commands/daemon.js', () => ({
  daemonCommand: { command: 'daemon', handler: mocks.daemonHandler },
}));

const GUARD_TOKEN = 'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN';
const SESSION_ENV = ['QWEN_CODE_MESSAGING_SOCKET', 'QWEN_CODE_MESSAGING_TOKEN'];

class Exit extends Error {
  constructor(readonly code: unknown) {
    super(`exit ${String(code)}`);
  }
}

let stderr = '';
let isolatedHome = '';

beforeEach(() => {
  stderr = '';
  isolatedHome = mkdtempSync(path.join(tmpdir(), 'qwen-serve-test-home-'));
  vi.stubEnv('HOME', isolatedHome);
  vi.stubEnv('USERPROFILE', isolatedHome);
  vi.stubEnv('QWEN_HOME', undefined);
  vi.stubEnv('QWEN_CONFIG_DIR', undefined);
  vi.stubEnv('QWEN_CLI_HOME', undefined);
  vi.stubEnv('QWEN_CONFIG_DIR_NAME', undefined);
  vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', '');
  resetServeFastPathHomeEnvBootstrapForTesting();
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Exit(code);
  });
  for (const name of [GUARD_TOKEN, ...SESSION_ENV]) vi.stubEnv(name, 'secret');
  vi.stubEnv('QWEN_SERVE_ACP_STANDBY', undefined);
  mocks.tryRunServeFastPath.mockReset().mockResolvedValue(true);
  mocks.serveHandler.mockReset();
  mocks.daemonHandler.mockReset();
});

afterEach(() => {
  process.removeListener('uncaughtException', handleUncaughtException);
  resetServeHost();
  resetServeFastPathHomeEnvBootstrapForTesting();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(isolatedHome, { recursive: true, force: true });
});

const serve = (...args: string[]) =>
  runServeEntry(['serve', ...args], undefined);

describe('qwen serve', () => {
  it('starts on the fast path with the package version and keeps the guard token', async () => {
    let env: Array<string | undefined> = [];
    let standby: string | undefined;
    mocks.tryRunServeFastPath.mockImplementation(async () => {
      env = [GUARD_TOKEN, ...SESSION_ENV].map((name) => process.env[name]);
      standby = process.env['QWEN_SERVE_ACP_STANDBY'];
      return true;
    });
    await serve('--port', '0');

    expect(mocks.tryRunServeFastPath).toHaveBeenCalledWith([
      'serve',
      '--port',
      '0',
    ]);
    expect(env).toEqual(['secret', undefined, undefined]);
    expect(standby).toBe('0');
    expect(mocks.serveHandler).not.toHaveBeenCalled();
    const { version } = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(await getServeHost().getVersion()).toBe(version);
    expect(getServeHost().selfUpdate).toBeUndefined();
    expect(getServeHost().loadExtensionManagerFactory).toBeUndefined();
  });

  it('parses the full options when the fast path declines', async () => {
    mocks.tryRunServeFastPath.mockResolvedValue(false);
    await serve('--profile', 'default', '--port', '0');
    expect(mocks.serveHandler).toHaveBeenCalledWith(
      expect.objectContaining({ profile: 'default', port: 0 }),
    );
  });

  it.each([
    ['--experimental-lsp', []],
    ['--restore-ask-user-question', []],
    ['--openai-logging-dir', ['logs']],
    ['--standby-only', []],
    ['--standby-pool-size', ['1']],
    ['--standby-replenish', ['idle']],
  ])('refuses %s on both paths', async (flag, value) => {
    await expect(serve(flag, ...value)).rejects.toMatchObject({ code: 1 });
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();

    mocks.tryRunServeFastPath.mockResolvedValue(false);
    await expect(
      serve('--profile', 'default', flag, ...value),
    ).rejects.toMatchObject({ code: 1 });
    expect(mocks.serveHandler).not.toHaveBeenCalled();
    expect(stderr.split(`qwen serve: ${flag} is not supported`)).toHaveLength(
      3,
    );
  });

  it.each([
    ['--channel', ['telegram']],
    ['--experimental-paired-engines', []],
  ])('refuses %s, which only the full parser knows', async (flag, value) => {
    mocks.tryRunServeFastPath.mockResolvedValue(false);
    await expect(serve(flag, ...value)).rejects.toMatchObject({ code: 1 });
    expect(mocks.serveHandler).not.toHaveBeenCalled();
    expect(stderr).toContain(`${flag} is not supported`);
  });

  it('accepts the options when they are turned off', async () => {
    await serve('--no-experimental-lsp', '--restore-ask-user-question=false');
    expect(mocks.tryRunServeFastPath).toHaveBeenCalledOnce();
  });

  it('exits with the code a startup error carries', async () => {
    mocks.tryRunServeFastPath.mockRejectedValue(
      Object.assign(new Error('bad sandbox'), { exitCode: 52 }),
    );
    await expect(serve()).rejects.toMatchObject({ code: 52 });
    expect(stderr).toBe('bad sandbox\n');
  });

  it('fails fast with exit 52 when user settings have 0.28 hook matchers on fast and full paths', async () => {
    const qwenDir = path.join(isolatedHome, '.qwen');
    mkdirSync(qwenDir, { recursive: true });
    writeFileSync(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'run_shell_command',
              hooks: [{ type: 'command', command: 'true' }],
            },
          ],
        },
      }),
    );

    await expect(serve('--port', '0')).rejects.toMatchObject({ code: 52 });
    expect(mocks.tryRunServeFastPath).not.toHaveBeenCalled();
    expect(stderr).toContain('Settings name 0.28 tools:');
    expect(stderr).toContain('hooks.PreToolUse[0].matcher');
    expect(stderr).toContain(
      '`run_shell_command` is a 0.28 tool name; use `Bash` instead.',
    );
    expect(stderr).toContain(
      'Please fix the configuration file(s) and try again.',
    );

    stderr = '';
    mocks.tryRunServeFastPath.mockResolvedValue(false);
    await expect(
      serve('--profile', 'default', '--port', '0'),
    ).rejects.toMatchObject({ code: 52 });
    expect(mocks.serveHandler).not.toHaveBeenCalled();
    expect(stderr).toContain('hooks.PreToolUse[0].matcher');
  });

  it('does not block --managed-only or --managed-web-config on local 0.28 tool settings', async () => {
    const qwenDir = path.join(isolatedHome, '.qwen');
    mkdirSync(qwenDir, { recursive: true });
    writeFileSync(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'run_shell_command', hooks: [] }] },
      }),
    );
    mocks.tryRunServeFastPath.mockResolvedValue(false);

    await serve('--managed', '--managed-only');
    await serve('--managed-only');
    await serve('--managed-web-config', path.join(isolatedHome, 'web.json'));
    expect(mocks.serveHandler).toHaveBeenCalledTimes(3);
  });

  it('still fails fast with exit 52 for plain --managed (dual-track) on 0.28 tool settings', async () => {
    const qwenDir = path.join(isolatedHome, '.qwen');
    mkdirSync(qwenDir, { recursive: true });
    writeFileSync(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'run_shell_command',
              hooks: [{ type: 'command', command: 'true' }],
            },
          ],
        },
      }),
    );
    mocks.tryRunServeFastPath.mockResolvedValue(false);

    await expect(serve('--managed')).rejects.toMatchObject({ code: 52 });
    expect(mocks.serveHandler).not.toHaveBeenCalled();
    expect(stderr).toContain('Settings name 0.28 tools:');
    expect(stderr).toContain('hooks.PreToolUse[0].matcher');
  });

  it.each([
    'read EIO',
    'write EIO',
    'read EAGAIN',
    'ioctl(2) failed, EBADF',
    'Cannot resize a pty that has already exited',
  ])('survives a terminal that closed under it: %s', (message) => {
    handleUncaughtException(new Error(message));
    expect(stderr).toBe('');
  });

  it('exits on any other uncaught error', () => {
    expect(() => handleUncaughtException(new Error('boom'))).toThrow(Exit);
    expect(stderr).toContain('boom');
  });
});

describe('qwen daemon and workers', () => {
  it('runs a daemon command without inherited credentials', async () => {
    let env: Array<string | undefined> = [];
    mocks.daemonHandler.mockImplementation(() => {
      env = [GUARD_TOKEN, ...SESSION_ENV].map((name) => process.env[name]);
    });
    await expect(runServeEntry(['daemon'], undefined)).rejects.toThrow(Exit);
    expect(env).toEqual([undefined, undefined, undefined]);
  });

  it.each([
    ['daemon', mocks.daemonHandler],
    ['serve', mocks.serveHandler],
  ])(
    '%s uses the runtime directory the user .env names',
    async (name, handler) => {
      mocks.tryRunServeFastPath.mockResolvedValue(false);
      const home = mkdtempSync(path.join(tmpdir(), 'qwen-serve-home-'));
      onTestFinished(() => {
        rmSync(home, { recursive: true, force: true });
        resetServeFastPathHomeEnvBootstrapForTesting();
      });
      const runtimeDir = path.join(home, 'runtime');
      mkdirSync(path.join(home, '.qwen'));
      writeFileSync(
        path.join(home, '.qwen', '.env'),
        `QWEN_RUNTIME_DIR='${runtimeDir}'\n`,
      );
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('QWEN_HOME', undefined);
      vi.stubEnv('QWEN_RUNTIME_DIR', undefined);
      resetServeFastPathHomeEnvBootstrapForTesting();
      let seen: string | undefined;
      handler.mockImplementation(() => {
        seen = process.env['QWEN_RUNTIME_DIR'];
      });
      // Only `daemon` exits when its command returns.
      await runServeEntry([name], undefined).catch((error: unknown) => {
        if (!(error instanceof Exit)) throw error;
      });
      expect(seen).toBe(runtimeDir);
    },
  );

  it.each([
    [true, 'secret'],
    [false, undefined],
  ])(
    'runs a worker (skipsStartup: %s) with inherited credentials: %s',
    async (skipsStartup, value) => {
      const run = vi.fn(async () => {
        expect(
          [GUARD_TOKEN, ...SESSION_ENV].map((name) => process.env[name]),
        ).toEqual([value, value, value]);
      });
      await runServeEntry(['worker'], { skipsStartup, run });
      expect(run).toHaveBeenCalledOnce();
    },
  );
});

describe('Managed mode in the single-file executable', () => {
  const run = vi.fn(async () => {});
  const role = { skipsStartup: true, run };
  beforeEach(() => {
    run.mockClear();
    mocks.tryRunServeFastPath.mockResolvedValue(false);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is refused', async () => {
    vi.stubGlobal('__QWEN_VERSION__', '1.0.0');
    await expect(
      runServeEntry(['managed-runtime-bootstrap'], role),
    ).rejects.toMatchObject({ code: 1 });
    await expect(serve('--profile', 'hosted-harness')).rejects.toMatchObject({
      code: 1,
    });
    expect(run).not.toHaveBeenCalled();
    expect(mocks.serveHandler).not.toHaveBeenCalled();
    expect(
      stderr.split('is not supported in the single-file executable'),
    ).toHaveLength(3);
  });

  it('does not affect the other workers', async () => {
    vi.stubGlobal('__QWEN_VERSION__', '1.0.0');
    await runServeEntry(['agents', 'session-send-mcp'], role);
    await runServeEntry(['--workspace-recovery-worker'], role);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('still starts on Node', async () => {
    await runServeEntry(['managed-runtime-bootstrap'], role);
    await serve('--profile', 'hosted-harness');
    expect(run).toHaveBeenCalledOnce();
    expect(mocks.serveHandler).toHaveBeenCalledOnce();
  });
});
