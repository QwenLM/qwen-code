/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  SHELL_GID_ENV,
  SHELL_UID_ENV,
  ShellPrivilegeDropError,
  type ShellPrivilegeDropLaunch,
} from '@qwen-code/qwen-code-core/services/shell-privilege-drop.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import { runManagedExtensionShell } from './managed-extension-shell.js';
import { ManagedExtensionExecutionUnknownError } from './managed-extension-error.js';

type PrivilegeDropModule =
  typeof import('@qwen-code/qwen-code-core/services/shell-privilege-drop.js');
const privilegeDropOverride = vi.hoisted(() => ({
  actual: undefined as
    | PrivilegeDropModule['applyShellPrivilegeDrop']
    | undefined,
  current: undefined as
    | PrivilegeDropModule['applyShellPrivilegeDrop']
    | undefined,
}));
vi.mock(
  '@qwen-code/qwen-code-core/services/shell-privilege-drop.js',
  async (importOriginal) => {
    const actual = await importOriginal<PrivilegeDropModule>();
    privilegeDropOverride.actual = actual.applyShellPrivilegeDrop;
    return {
      ...actual,
      applyShellPrivilegeDrop: (
        ...args: Parameters<PrivilegeDropModule['applyShellPrivilegeDrop']>
      ) =>
        (privilegeDropOverride.current ?? actual.applyShellPrivilegeDrop)(
          ...args,
        ),
    };
  },
);

afterEach(() => {
  vi.unstubAllEnvs();
  privilegeDropOverride.current = undefined;
});

it('does not wait for a close emitted before the owner start returns', async () => {
  const child = spawn(process.execPath, ['--eval', ''], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  await once(child, 'close');
  const owners = {
    start: vi.fn(async () => ({ ownerId: 'extension-closed', child })),
    stop: vi.fn(async () => ({
      ownerId: 'extension-closed',
      sessionId: 'root',
      configRevision: 1,
      mode: 'developer-process-group' as const,
      scope: 'process_group' as const,
      state: 'stopped' as const,
    })),
  } as unknown as ManagedExtensionProcessOwners;
  await expect(
    runManagedExtensionShell(owners, {
      sessionId: 'root',
      configRevision: 1,
      command: 'printf already-closed',
      cwd: process.cwd(),
      environment: {},
      signal: new AbortController().signal,
    }),
  ).resolves.toMatchObject({ llmContent: '' });
  expect(owners.start).toHaveBeenCalledTimes(1);
});

it('accounts for output emitted before an already-closed child is handed off', async () => {
  const child = spawn(
    process.execPath,
    [
      '--eval',
      "process.stdout.write('stdout-sentinel'); process.stderr.write('stderr-sentinel')",
    ],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
  );
  await once(child, 'close');
  const detachPreread = vi.fn();
  const owners = {
    start: vi.fn(async () => ({
      ownerId: 'extension-closed',
      child,
      preread: {
        stdout: [Buffer.from('stdout-sentinel')],
        stderr: [Buffer.from('stderr-sentinel')],
      },
      detachPreread,
    })),
    stop: vi.fn(async () => ({
      ownerId: 'extension-closed',
      sessionId: 'root',
      configRevision: 1,
      mode: 'developer-process-group' as const,
      scope: 'process_group' as const,
      state: 'stopped' as const,
    })),
  } as unknown as ManagedExtensionProcessOwners;
  const write = vi.fn(
    async (_stream: 'stdout' | 'stderr', _chunk: Buffer) => {},
  );
  const capture = {
    write,
    finish: vi.fn(async () => {}),
    setStarted: vi.fn(),
    setProcessResult: vi.fn(),
  };
  const result = await runManagedExtensionShell(owners, {
    sessionId: 'root',
    configRevision: 1,
    command: 'printf sentinels',
    cwd: process.cwd(),
    environment: {},
    signal: new AbortController().signal,
    capture,
  });
  // The pre-handoff bytes must survive even though the streams closed before
  // the live listeners were installed; empty output here is silent data loss.
  expect(result.llmContent).toContain('stdout-sentinel');
  expect(result.llmContent).toContain('stderr-sentinel');
  expect(detachPreread).toHaveBeenCalledTimes(1);
  expect(
    Buffer.concat(write.mock.calls.map((call) => call[1])).toString(),
  ).toBe('stdout-sentinelstderr-sentinel');
  expect(capture.finish).toHaveBeenCalledWith('stdout', true);
  expect(capture.finish).toHaveBeenCalledWith('stderr', true);
});

it('reports preread overflow as a truncated result, not a complete success', async () => {
  const child = spawn(process.execPath, ['--eval', ''], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  await once(child, 'close');
  const owners = {
    start: vi.fn(async () => ({
      ownerId: 'extension-overflow',
      child,
      preread: {
        stdout: [Buffer.from('retained-prefix')],
        stderr: [],
        overflow: true,
      },
      detachPreread: vi.fn(),
    })),
    stop: vi.fn(async () => ({
      ownerId: 'extension-overflow',
      sessionId: 'root',
      configRevision: 1,
      mode: 'developer-process-group' as const,
      scope: 'process_group' as const,
      state: 'stopped' as const,
    })),
  } as unknown as ManagedExtensionProcessOwners;
  const capture = {
    write: vi.fn(async (_stream: 'stdout' | 'stderr', _chunk: Buffer) => {}),
    finish: vi.fn(async () => {}),
    setStarted: vi.fn(),
    setProcessResult: vi.fn(),
  };
  const result = await runManagedExtensionShell(owners, {
    sessionId: 'root',
    configRevision: 1,
    command: 'printf overflow',
    cwd: process.cwd(),
    environment: {},
    signal: new AbortController().signal,
    capture,
  });
  // The overflow flag must fold into the result: bytes dropped past the budget
  // are reported as truncated, not as a complete success.
  expect(result.llmContent).toContain('[Output truncated]');
  expect(capture.setProcessResult).toHaveBeenCalledWith(
    expect.objectContaining({ outputCaptureLimitExceeded: true }),
  );
});

it.skipIf(process.platform !== 'darwin')(
  'buffers command output from spawn so a fast exit cannot discard it',
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'extension-preread-'),
    );
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(directory, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid: process.pid,
        incarnation: 'test',
        startedAt: Date.now(),
        groupOwned: false,
      },
    });
    const owners = new ManagedExtensionProcessOwners(
      'developer-process-group',
      { ledger, directory: path.join(directory, 'owners') },
    );
    try {
      const { child, preread, detachPreread } = await owners.start({
        sessionId: 'root',
        configRevision: 1,
        executable: '/bin/sh',
        args: ['-c', 'printf stdout-sentinel; printf stderr-sentinel >&2'],
        cwd: directory,
        env: { PATH: '/usr/bin:/bin' },
        prereadOutput: true,
      });
      await once(child, 'close');
      expect(Buffer.concat(preread!.stdout).toString()).toBe('stdout-sentinel');
      expect(Buffer.concat(preread!.stderr).toString()).toBe('stderr-sentinel');
      detachPreread!();
    } finally {
      await owners.stopAll();
      await fs.rm(directory, { force: true, recursive: true });
    }
  },
);

it.skipIf(process.platform !== 'darwin')(
  'runs with exact private environment and seals capture after registered group stop',
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'extension-shell-'),
    );
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(directory, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid: process.pid,
        incarnation: 'test',
        startedAt: Date.now(),
        groupOwned: false,
      },
    });
    const owners = new ManagedExtensionProcessOwners(
      'developer-process-group',
      { ledger, directory: path.join(directory, 'owners') },
    );
    const write = vi.fn(
      async (_stream: 'stdout' | 'stderr', _chunk: Buffer) => {},
    );
    const capture = {
      write,
      finish: vi.fn(async () => {}),
      setStarted: vi.fn(),
      setProcessResult: vi.fn(),
    };
    try {
      const result = await runManagedExtensionShell(owners, {
        sessionId: 'root',
        configRevision: 1,
        command: 'printf "%s" "$EXT_TEST_TOKEN"',
        cwd: directory,
        environment: { EXT_TEST_TOKEN: 'private-value', PATH: '/usr/bin:/bin' },
        signal: new AbortController().signal,
        capture,
      });
      expect(result.llmContent).toBe('private-value');
      expect(
        Buffer.concat(
          write.mock.calls.map((call) => call[1] as Buffer),
        ).toString(),
      ).toBe('private-value');
      expect(capture.finish).toHaveBeenCalledWith('stdout', true);
      expect(await owners.hasLiveSessionOwners('root')).toBe(false);
      capture.finish.mockClear();
      const stop = vi.spyOn(owners, 'stop').mockResolvedValueOnce({
        ownerId: 'unproven',
        sessionId: 'root',
        configRevision: 1,
        mode: 'developer-process-group',
        scope: 'process_group',
        state: 'outcome_unknown',
      });
      try {
        await expect(
          runManagedExtensionShell(owners, {
            sessionId: 'root',
            configRevision: 1,
            command: 'printf unproven',
            cwd: directory,
            environment: { PATH: '/usr/bin:/bin' },
            signal: new AbortController().signal,
            capture,
          }),
        ).rejects.toBeInstanceOf(ManagedExtensionExecutionUnknownError);
        expect(capture.finish).not.toHaveBeenCalled();
      } finally {
        stop.mockRestore();
      }
    } finally {
      await owners.stopAll();
      await fs.rm(directory, { force: true, recursive: true });
    }
  },
);

it('applies shell privilege drop with operator env precedence and scrubs operator env before owners.start', async () => {
  vi.stubEnv(SHELL_UID_ENV, '1000');
  vi.stubEnv(SHELL_GID_ENV, '1001');
  privilegeDropOverride.current = (launch: ShellPrivilegeDropLaunch) =>
    privilegeDropOverride.actual!(launch, {
      platform: 'linux',
      getuid: () => 0,
      geteuid: () => 0,
      getgid: () => 0,
      getegid: () => 0,
      getgroups: () => [0],
      setprivPath: '/usr/bin/setpriv',
      passwdReader: () => 'worker:x:1000:1001::/home/worker:/bin/bash\n',
    });

  const child = spawn(process.execPath, ['--eval', ''], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  await once(child, 'close');
  const start = vi.fn(
    async (_input: {
      executable: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
    }) => ({ ownerId: 'extension-priv-drop', child }),
  );
  const owners = {
    start,
    stop: vi.fn(async () => ({
      ownerId: 'extension-priv-drop',
      sessionId: 'root',
      configRevision: 1,
      mode: 'linux-cgroup' as const,
      scope: 'process_tree' as const,
      state: 'stopped' as const,
    })),
  } as unknown as ManagedExtensionProcessOwners;

  const shell = getShellConfiguration();
  await runManagedExtensionShell(owners, {
    sessionId: 'root',
    configRevision: 1,
    command: 'echo hi',
    cwd: process.cwd(),
    environment: {
      PATH: '/usr/bin:/bin',
      [SHELL_UID_ENV]: '2000',
      [SHELL_GID_ENV]: '2000',
      QWEN_CODE_REDACT_EXTENSION_PATHS: '1',
      QWEN_CODE_PROTECT_EXTENSION_CONTEXT: '1',
      EXT_TOKEN: 'keep',
    },
    signal: new AbortController().signal,
  });

  expect(start).toHaveBeenCalledOnce();
  const startArg = start.mock.calls[0]![0];
  expect(startArg.executable).toBe('/usr/bin/setpriv');
  expect(startArg.args).toEqual([
    '--reuid',
    '1000',
    '--regid',
    '1001',
    '--clear-groups',
    '--no-new-privs',
    '--',
    shell.executable,
    ...shell.argsPrefix,
    'echo hi',
  ]);
  expect(startArg.env).toMatchObject({
    PATH: '/usr/bin:/bin',
    HOME: '/home/worker',
    USER: 'worker',
    LOGNAME: 'worker',
    EXT_TOKEN: 'keep',
  });
  expect(startArg.env[SHELL_UID_ENV]).toBeUndefined();
  expect(startArg.env[SHELL_GID_ENV]).toBeUndefined();
  expect(startArg.env['QWEN_CODE_REDACT_EXTENSION_PATHS']).toBeUndefined();
  expect(startArg.env['QWEN_CODE_PROTECT_EXTENSION_CONTEXT']).toBeUndefined();
});

it('fails closed before owners.start when privilege drop config is invalid or partial', async () => {
  vi.stubEnv(SHELL_UID_ENV, '1000');
  const start = vi.fn();
  const owners = {
    start,
    stop: vi.fn(),
  } as unknown as ManagedExtensionProcessOwners;

  await expect(
    runManagedExtensionShell(owners, {
      sessionId: 'root',
      configRevision: 1,
      command: 'echo hi',
      cwd: process.cwd(),
      environment: {
        PATH: '/usr/bin:/bin',
        [SHELL_GID_ENV]: '2000',
      },
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(ShellPrivilegeDropError);

  expect(start).not.toHaveBeenCalled();
});
