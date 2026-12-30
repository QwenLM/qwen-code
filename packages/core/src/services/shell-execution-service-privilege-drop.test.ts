/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import EventEmitter from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import pkg from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ShellExecutionService,
  type ShellExecutionConfig,
} from './shellExecutionService.js';
import {
  SHELL_GID_ENV,
  SHELL_UID_ENV,
  ShellPrivilegeDropError,
  type ShellPrivilegeDropLaunch,
} from './shell-privilege-drop.js';

const { Terminal } = pkg;

const mockPtySpawn = vi.hoisted(() => vi.fn());
const mockCpSpawn = vi.hoisted(() => vi.fn());
const mockPlatform = vi.hoisted(() => vi.fn());
const mockGetPty = vi.hoisted(() => vi.fn());
const mockLoadXtermHeadless = vi.hoisted(() => vi.fn());
const mockGetShellConfiguration = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    executable: 'bash',
    argsPrefix: ['-c'],
    shell: 'bash',
  }),
);
const privilegeDropMocks = vi.hoisted(() => ({
  actual: undefined as
    | typeof import('./shell-privilege-drop.js').applyShellPrivilegeDrop
    | undefined,
  apply: vi.fn(),
}));

vi.mock('./shell-privilege-drop.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./shell-privilege-drop.js')>();
  privilegeDropMocks.actual = actual.applyShellPrivilegeDrop;
  privilegeDropMocks.apply.mockImplementation(actual.applyShellPrivilegeDrop);
  return {
    ...actual,
    applyShellPrivilegeDrop: privilegeDropMocks.apply,
  };
});

vi.mock('@lydell/node-pty', () => ({ spawn: mockPtySpawn }));
vi.mock('child_process', () => ({ spawn: mockCpSpawn, spawnSync: vi.fn() }));
vi.mock('os', () => ({
  default: {
    platform: mockPlatform,
    constants: { signals: { SIGTERM: 15, SIGKILL: 9 } },
  },
  platform: mockPlatform,
  constants: { signals: { SIGTERM: 15, SIGKILL: 9 } },
}));
vi.mock('../utils/getPty.js', () => ({ getPty: mockGetPty }));
vi.mock('../utils/load-xterm-headless.js', () => ({
  loadXtermHeadless: mockLoadXtermHeadless,
}));
vi.mock('../utils/shell-utils.js', () => ({
  getShellConfiguration: mockGetShellConfiguration,
}));

const makeChild = (pid = 4321) => {
  const child = new EventEmitter() as EventEmitter & Partial<ChildProcess>;
  child.stdout = new EventEmitter() as Readable;
  child.stderr = new EventEmitter() as Readable;
  child.kill = vi.fn();
  Object.defineProperty(child, 'pid', { value: pid, configurable: true });
  Object.defineProperty(child, 'exitCode', { value: null, writable: true });
  Object.defineProperty(child, 'signalCode', { value: null, writable: true });
  return child;
};

describe('ShellExecutionService privilege drop', () => {
  let ptyExitCb: ((e: { exitCode: number; signal?: number }) => void) | null =
    null;

  const dropAsLinuxRoot = (launchSpec: ShellPrivilegeDropLaunch) =>
    privilegeDropMocks.actual!(launchSpec, {
      platform: 'linux',
      getuid: () => 0,
      getgid: () => 0,
      setprivPath: '/usr/bin/setpriv',
    });

  const config: ShellExecutionConfig = {
    terminalWidth: 80,
    terminalHeight: 24,
    pager: 'cat',
    showColor: false,
    defaultFg: '#ffffff',
    defaultBg: '#000000',
    disableDynamicLineTrimming: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCpSpawn.mockReset();
    mockPtySpawn.mockReset();
    ptyExitCb = null;
    mockPlatform.mockReturnValue('linux');
    mockGetPty.mockResolvedValue({
      module: { spawn: mockPtySpawn },
      name: 'mock-pty',
    });
    mockLoadXtermHeadless.mockResolvedValue({ Terminal });
    mockPtySpawn.mockReturnValue({
      pid: 1234,
      kill: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
      onData: vi.fn(() => ({ dispose: vi.fn() })),
      onExit: vi.fn((cb) => {
        ptyExitCb = cb;
        return { dispose: vi.fn() };
      }),
    });
    if (privilegeDropMocks.actual) {
      privilegeDropMocks.apply.mockImplementation(privilegeDropMocks.actual);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mockCpSpawn.mockReturnValue(undefined);
  });

  it('fails closed without child_process fallback on PTY and child_process paths', async () => {
    vi.stubEnv(SHELL_UID_ENV, '0');
    vi.stubEnv(SHELL_GID_ENV, '1000');

    await expect(
      ShellExecutionService.execute(
        'echo hi',
        '/test/dir',
        vi.fn(),
        new AbortController().signal,
        true,
        config,
      ),
    ).rejects.toThrow(ShellPrivilegeDropError);
    expect(mockPtySpawn).not.toHaveBeenCalled();
    expect(mockCpSpawn).not.toHaveBeenCalled();

    mockPlatform.mockReturnValue('win32');
    vi.stubEnv(SHELL_UID_ENV, '1000');
    vi.stubEnv(SHELL_GID_ENV, '1000');
    await expect(
      ShellExecutionService.execute(
        'echo hi',
        '/test/dir',
        vi.fn(),
        new AbortController().signal,
        true,
        config,
      ),
    ).rejects.toThrow(ShellPrivilegeDropError);
    expect(mockPtySpawn).not.toHaveBeenCalled();
    expect(mockCpSpawn).not.toHaveBeenCalled();

    mockPlatform.mockReturnValue('linux');
    vi.stubEnv(SHELL_GID_ENV, '');
    await expect(
      ShellExecutionService.execute(
        'echo hi',
        '/test/dir',
        vi.fn(),
        new AbortController().signal,
        false,
        config,
      ),
    ).rejects.toThrow(ShellPrivilegeDropError);
    expect(mockCpSpawn).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'wraps execute() with setpriv and scrubs operator env when PTY=%s',
    async (usePty) => {
      vi.stubEnv(SHELL_UID_ENV, '1000');
      vi.stubEnv(SHELL_GID_ENV, '1000');
      vi.stubEnv('QWEN_CODE_PROTECT_EXTENSION_CONTEXT', '1');
      privilegeDropMocks.apply.mockImplementationOnce(dropAsLinuxRoot);

      const child = usePty ? undefined : makeChild();
      if (child) {
        mockCpSpawn.mockReturnValueOnce(child);
      }

      const handle = await ShellExecutionService.execute(
        'echo hi',
        '/test/dir',
        vi.fn(),
        new AbortController().signal,
        usePty,
        config,
      );
      const spawnMock = usePty ? mockPtySpawn : mockCpSpawn;

      expect(spawnMock).toHaveBeenCalledWith(
        '/usr/bin/setpriv',
        [
          '--reuid',
          '1000',
          '--regid',
          '1000',
          '--clear-groups',
          '--no-new-privs',
          '--',
          'bash',
          '-c',
          'echo hi',
        ],
        expect.objectContaining({
          cwd: '/test/dir',
          env: expect.objectContaining({
            HOME: '/test/dir',
            USER: '1000',
            LOGNAME: '1000',
          }),
        }),
      );
      const spawnedEnv = spawnMock.mock.calls[0][2].env as NodeJS.ProcessEnv;
      expect(spawnedEnv[SHELL_UID_ENV]).toBeUndefined();
      expect(spawnedEnv[SHELL_GID_ENV]).toBeUndefined();
      expect(spawnedEnv['QWEN_CODE_PROTECT_EXTENSION_CONTEXT']).toBeUndefined();

      if (usePty) {
        ptyExitCb?.({ exitCode: 0 });
      } else {
        child!.emit('exit', 0, null);
        child!.emit('close', 0, null);
      }
      expect((await handle.result).exitCode).toBe(0);
    },
  );

  it('keeps setpriv wrapping on child_process fallback after PTY posix_spawnp failure', async () => {
    vi.stubEnv(SHELL_UID_ENV, '1000');
    vi.stubEnv(SHELL_GID_ENV, '1000');
    privilegeDropMocks.apply
      .mockImplementationOnce(dropAsLinuxRoot)
      .mockImplementationOnce(dropAsLinuxRoot);
    mockPtySpawn.mockImplementationOnce(() => {
      throw new Error('posix_spawnp failed.');
    });
    const child = makeChild();
    mockCpSpawn.mockReturnValueOnce(child);

    const handle = await ShellExecutionService.execute(
      'echo hi',
      '/test/dir',
      vi.fn(),
      new AbortController().signal,
      true,
      config,
    );

    expect(mockCpSpawn).toHaveBeenCalledWith(
      '/usr/bin/setpriv',
      [
        '--reuid',
        '1000',
        '--regid',
        '1000',
        '--clear-groups',
        '--no-new-privs',
        '--',
        'bash',
        '-c',
        'echo hi',
      ],
      expect.objectContaining({ cwd: '/test/dir' }),
    );
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    const result = await handle.result;
    expect(result.executionMethod).toBe('child_process');
    expect(result.exitCode).toBe(0);
  });

  it.each([false, true])(
    'leaves executeLaunch() unaffected when PTY=%s even if privilege drop env is invalid',
    async (usePty) => {
      vi.stubEnv(SHELL_UID_ENV, '0');
      vi.stubEnv(SHELL_GID_ENV, '1000');

      const child = makeChild();
      mockCpSpawn.mockReturnValueOnce(child);
      const input = {
        executable: '/usr/bin/node',
        args: ['-e', 'process.exit(0)'],
        cwd: '/test/dir',
        env: { PATH: '/usr/bin', TERM: 'xterm-256color', PWD: '/test/dir' },
      };

      const handle = await ShellExecutionService.executeLaunch(
        input,
        vi.fn(),
        new AbortController().signal,
        usePty,
        config,
      );

      expect(privilegeDropMocks.apply).not.toHaveBeenCalled();
      expect(usePty ? mockPtySpawn : mockCpSpawn).toHaveBeenCalledWith(
        input.executable,
        input.args,
        expect.objectContaining({ cwd: input.cwd, env: input.env }),
      );
      if (usePty) {
        ptyExitCb?.({ exitCode: 0 });
      } else {
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }
      expect((await handle.result).exitCode).toBe(0);
    },
  );
});
