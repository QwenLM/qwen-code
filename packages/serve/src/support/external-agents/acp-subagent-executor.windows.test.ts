/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  legacyNpmLauncher,
  npm6Launcher,
  npm12Launcher,
  npmLauncher,
  pnpmLauncher,
  projectPnpmLauncher,
} from './__tests__/windows-launchers.js';
import { acpExternalAgentExecutor } from './acp-subagent-executor.js';
import { resolveWindowsAcpCommand } from './windows-acp-command.js';

const files = vi.hoisted(() => new Map<string, string | Error | null>());
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  stat: async (path: string) => {
    const content = files.get(path.toLowerCase());
    if (content instanceof Error) throw content;
    if (content === undefined) {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }
    return { isFile: () => content !== null, size: content?.length ?? 0 };
  },
  readFile: vi.fn(async (path: string) => files.get(path.toLowerCase())),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));
vi.mock(
  '@qwen-code/qwen-code-core/utils/runtime-info.js',
  async (original) => ({
    ...(await original<
      typeof import('@qwen-code/qwen-code-core/utils/runtime-info.js')
    >()),
    getJsInterpreterCommand: vi.fn(() => ({
      command: 'C:\\Qwen Code\\node.exe',
      runtime: 'node',
    })),
  }),
);

const cwd = 'D:\\work tree';
const bin = 'C:\\agent bin';
const modules = 'C:\\agent bin\\node_modules;C:\\project\\.pnpm\\node_modules';
const args = ['', 'two words', 'a"b', '50%', '& | < >', '尾部\\'];
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

function create(command: string) {
  return acpExternalAgentExecutor.create({
    name: 'adapter',
    spec: { kind: 'acp', command, args: [...args] },
    runConfig: {},
    promptConfig: { systemPrompt: '' },
    modelConfig: { model: 'unused' },
    runtimeContext: { getTargetDir: () => cwd } as Config,
  });
}

async function windowsSpawn(command: string) {
  await expect(create(command)).rejects.toThrow('spawn reached');
  expect(spawn).toHaveBeenCalledTimes(1);
  const [file, argv, options] = vi.mocked(spawn).mock.calls[0]!;
  expect(options).toMatchObject({
    cwd,
    windowsHide: true,
    detached: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  expect(options?.shell).toBeFalsy();
  expect(options?.windowsVerbatimArguments).toBeFalsy();
  expect(options?.env).not.toHaveProperty('QWEN_SERVER_TOKEN');
  return { file, argv };
}

describe('Windows ACP spawn', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.stubEnv('PATH', ';.;relative;"' + bin + '";C:\\other');
    vi.stubEnv('PATHEXT', '.EXE;.CMD;.BAT;.COM');
    vi.stubEnv('QWEN_SERVER_TOKEN', 'private');
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('spawn reached');
    });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    vi.unstubAllEnvs();
    vi.mocked(spawn).mockReset();
    vi.mocked(readFile).mockClear();
    files.clear();
  });

  it('keeps the original command and detached process group on POSIX', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await expect(create('agent')).rejects.toThrow('spawn reached');
    expect(spawn).toHaveBeenCalledWith(
      'agent',
      args,
      expect.objectContaining({ cwd, detached: true }),
    );
  });

  it.each([true, false])(
    'closes output pipes and flushes stderr once on early exit (inherited %s)',
    async (inherited) => {
      files.set('c:\\agent bin\\agent.exe', '');
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      vi.mocked(spawn).mockImplementationOnce(() => {
        queueMicrotask(() => {
          child.emit('spawn');
          child.stderr.write('first\nlast');
          // A descendant can keep both write ends open past the root exit.
          if (inherited) {
            child.emit('exit', 0, null);
          } else {
            child.stderr.once('end', () => child.emit('exit', 0, null));
            child.stderr.end();
          }
        });
        return child as unknown as ChildProcess;
      });
      try {
        await expect(create('agent.exe')).rejects.toThrow(
          'external agent "adapter" exited',
        );
        expect(child.stdout.destroyed).toBe(true);
        expect(child.stderr.destroyed).toBe(true);
        expect(stderr.mock.calls.map(([line]) => line)).toEqual([
          '[external-agent adapter] first\n',
          '[external-agent adapter] last\n',
        ]);
      } finally {
        stderr.mockRestore();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
    },
  );

  it('passes a single absolute executable path and literal arguments', async () => {
    files.set('d:\\work tree\\agent.exe', '');
    files.set('c:\\agent bin\\agent.exe', '');
    files.set('c:\\agent bin\\agent.cmd', 'unsupported');
    expect(await windowsSpawn('agent')).toEqual({
      file: expect.stringMatching(/^C:\\agent bin\\agent\.exe$/i),
      argv: args,
    });
  });

  it.each(['agent', bin + '\\agent.COM'])(
    'launches %s as a native COM executable with literal arguments',
    async (command) => {
      vi.stubEnv('PATHEXT', '.COM;.EXE');
      files.set('c:\\agent bin\\agent.com', '');
      files.set('c:\\agent bin\\agent.exe', '');
      expect(await windowsSpawn(command)).toEqual({
        file: bin + '\\agent.COM',
        argv: args,
      });
      expect(readFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    'C:\\tools\\agent\\',
    'C:/tools/agent/',
    'C:\\tools\\agent\\.',
    'C:/tools/agent/..',
    '.',
    '..',
    '\\\\host\\share',
  ])(
    'rejects a directory reference %s before appending PATHEXT',
    async (command) => {
      vi.stubEnv('PATH', 'C:\\tools\\agent');
      files.set('c:\\tools\\agent.exe', '');
      files.set('c:\\tools.exe', '');
      files.set('\\\\host\\share\\.exe', '');
      await expect(create(command)).rejects.toThrow(/not found/i);
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('skips a directory with an executable name', async () => {
    files.set('c:\\agent bin\\agent.exe', null);
    files.set('c:\\other\\agent.exe', '');
    expect(await windowsSpawn('agent')).toEqual({
      file: 'C:\\other\\agent.EXE',
      argv: args,
    });
  });

  it('only infers default extensions when PATHEXT is absent', async () => {
    files.set('c:\\agent bin\\agent.exe', '');
    files.set('c:\\agent bin\\agent.com', '');
    vi.stubEnv('PATHEXT', '');
    await expect(create('agent')).rejects.toThrow(
      'Windows ACP command not found: agent',
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(await windowsSpawn('agent.exe')).toEqual({
      file: bin + '\\agent.exe',
      argv: args,
    });

    await expect(
      resolveWindowsAcpCommand({ command: 'agent', args }, cwd, { Path: bin }),
    ).resolves.toEqual({ command: bin + '\\agent.COM', args });
  });

  it('honors mixed-case Path and PathExt when a BAT precedes an EXE', async () => {
    files.set('c:\\agent bin\\agent.bat', npmLauncher('cli.js'));
    files.set('c:\\agent bin\\agent.exe', '');
    files.set('c:\\agent bin\\cli.js', '');
    const expected = {
      command: 'C:\\Qwen Code\\node.exe',
      args: [bin + '\\cli.js', ...args],
    };
    await expect(
      resolveWindowsAcpCommand({ command: 'agent', args }, cwd, {
        Path: bin,
        PathExt: '.BAT;.EXE',
      }),
    ).resolves.toEqual(expected);
    expect(await windowsSpawn(bin + '\\agent.bat')).toEqual({
      file: expected.command,
      argv: expected.args,
    });
  });

  it('resolves a relative command against the target workspace', async () => {
    files.set('d:\\work tree\\bin\\agent.exe', '');
    expect(await windowsSpawn('.\\bin\\agent.exe')).toEqual({
      file: cwd + '\\bin\\agent.exe',
      argv: args,
    });
  });

  it('launches the npm entry point without running its batch file', async () => {
    files.set('c:\\agent bin\\agent', '#!/bin/sh');
    files.set(
      'c:\\agent bin\\agent.cmd',
      npmLauncher('node_modules\\adapter\\index.js'),
    );
    files.set('c:\\agent bin\\node_modules\\adapter\\index.js', '');
    files.set('c:\\other\\agent.exe', '');
    expect(await windowsSpawn('agent')).toEqual({
      file: 'C:\\Qwen Code\\node.exe',
      argv: [bin + '\\node_modules\\adapter\\index.js', ...args],
    });
  });

  it.each(['agent', bin + '\\agent.cmd'])(
    'accepts the npm 12 invocation-line PATHEXT update for %s',
    async (command) => {
      files.set(
        'c:\\agent bin\\agent.cmd',
        npm12Launcher('..\\adapter\\cli.js'),
      );
      files.set('c:\\adapter\\cli.js', '');
      expect(await windowsSpawn(command)).toEqual({
        file: 'C:\\Qwen Code\\node.exe',
        argv: ['C:\\adapter\\cli.js', ...args],
      });
    },
  );

  it.each([
    ['agent', undefined],
    [bin + '\\agent.cmd', 'D:\\existing;D:\\other modules'],
  ] as const)(
    'prepends the pnpm project paths only for the child of %s',
    async (command, inherited) => {
      vi.stubEnv('NODE_PATH', undefined);
      vi.stubEnv('Node_Path', inherited);
      files.set(
        'c:\\agent bin\\agent.cmd',
        projectPnpmLauncher('..\\adapter\\cli.mjs', modules),
      );
      files.set('c:\\adapter\\cli.mjs', '');
      expect(await windowsSpawn(command)).toEqual({
        file: 'C:\\Qwen Code\\node.exe',
        argv: ['C:\\adapter\\cli.mjs', ...args],
      });
      const child = vi.mocked(spawn).mock.calls[0]![2]!.env!;
      expect(
        Object.keys(child).filter((key) => key.toUpperCase() === 'NODE_PATH'),
      ).toEqual(['NODE_PATH']);
      expect(child['NODE_PATH']).toBe(
        inherited ? modules + ';' + inherited : modules,
      );
      expect(process.env['Node_Path']).toBe(inherited);
    },
  );

  it('accepts cmd-shim launchers with SETLOCAL inside the fallback branch', async () => {
    files.set(
      'c:\\agent bin\\agent.cmd',
      legacyNpmLauncher('node_modules\\adapter\\cli.js'),
    );
    files.set('c:\\agent bin\\node_modules\\adapter\\cli.js', '');
    expect(await windowsSpawn('agent')).toEqual({
      file: 'C:\\Qwen Code\\node.exe',
      argv: [bin + '\\node_modules\\adapter\\cli.js', ...args],
    });
  });

  it.each(['EACCES', 'EPERM', 'ELOOP'])(
    'continues a PATH search when a directory is inaccessible (%s)',
    async (code) => {
      vi.stubEnv('PATHEXT', '.EXE;.CMD');
      const denied = Object.assign(new Error('denied'), { code });
      files.set('c:\\agent bin\\agent.exe', denied);
      files.set('c:\\agent bin\\agent.cmd', denied);
      files.set('c:\\other\\agent.exe', '');

      expect(await windowsSpawn('agent')).toEqual({
        file: 'C:\\other\\agent.EXE',
        argv: args,
      });
    },
  );

  it.each(['EACCES', 'EPERM', 'ELOOP', 'ENOENT', 'ENOTDIR', 'EBUSY'])(
    'skips a launcher that became unreadable only during PATH search (%s)',
    async (code) => {
      const denied = Object.assign(new Error('read failed'), { code });
      files.set('c:\\agent bin\\agent.cmd', npmLauncher('cli.js'));
      files.set('c:\\other\\agent.exe', '');
      vi.mocked(readFile)
        .mockRejectedValueOnce(denied)
        .mockRejectedValueOnce(denied);
      await expect(create(bin + '\\agent.cmd')).rejects.toBe(denied);
      expect(await windowsSpawn('agent')).toEqual({
        file: 'C:\\other\\agent.EXE',
        argv: args,
      });
    },
  );

  it('preserves unexpected I/O errors during PATH search', async () => {
    const error = Object.assign(new Error('read failed'), { code: 'EIO' });
    files.set('c:\\agent bin\\agent.cmd', npmLauncher('cli.js'));
    files.set('c:\\other\\agent.exe', '');
    vi.mocked(readFile).mockRejectedValueOnce(error);
    await expect(create('agent')).rejects.toBe(error);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('preserves errors for explicit paths and a matched launcher target', async () => {
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    files.set('c:\\agent bin\\agent.cmd', npmLauncher('cli.js'));
    files.set('c:\\agent bin\\cli.js', denied);
    files.set('c:\\locked\\agent.cmd', denied);
    files.set('c:\\other\\agent.exe', '');

    await expect(create('C:\\locked\\agent.cmd')).rejects.toBe(denied);
    await expect(create(bin + '\\cli.js')).rejects.toBe(denied);
    await expect(create('agent')).rejects.toBe(denied);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('skips unsupported PATHEXT entries before a valid launcher', async () => {
    vi.stubEnv('PATHEXT', '.JS;.CMD');
    files.set('c:\\agent bin\\agent.js', '');
    files.set('c:\\agent bin\\agent.cmd', npmLauncher('cli.js'));
    files.set('c:\\agent bin\\cli.js', '');
    expect(await windowsSpawn('agent')).toEqual({
      file: 'C:\\Qwen Code\\node.exe',
      argv: [bin + '\\cli.js', ...args],
    });
  });

  it('rejects a launcher beyond 64 KiB before reading it', async () => {
    files.set(
      'c:\\agent bin\\agent.cmd',
      npmLauncher('cli.js') + '\r\n'.repeat(32 * 1024),
    );
    files.set('c:\\agent bin\\cli.js', '');
    await expect(create('agent')).rejects.toThrow(
      'Unsupported Windows ACP launcher',
    );
    expect(readFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['SETLOCAL', /^@SETLOCAL\r\n/],
    ['PATHEXT', /^ +@SET PATHEXT=.*\r\n/m],
  ] as const)('accepts a pnpm launcher without %s', async (_line, pattern) => {
    const original = pnpmLauncher('..\\adapter\\cli.mjs');
    const shortened = original.replace(pattern, '');
    expect(shortened).not.toBe(original);
    files.set('c:\\agent bin\\agent.cmd', shortened);
    files.set('c:\\adapter\\cli.mjs', '');
    expect(await windowsSpawn('agent')).toEqual({
      file: 'C:\\Qwen Code\\node.exe',
      argv: ['C:\\adapter\\cli.mjs', ...args],
    });
  });

  it('resolves an explicit pnpm Node launcher with parent segments', async () => {
    files.set('c:\\agent bin\\agent.cmd', pnpmLauncher('..\\adapter\\cli.mjs'));
    files.set('c:\\adapter\\cli.mjs', '');
    expect(await windowsSpawn(bin + '\\agent.cmd')).toEqual({
      file: 'C:\\Qwen Code\\node.exe',
      argv: ['C:\\adapter\\cli.mjs', ...args],
    });
  });

  it.each([
    ['npm', npmLauncher],
    ['npm 6', npm6Launcher],
    ['pnpm', pnpmLauncher],
  ] as const)(
    'runs an extensionless Node entry from %s',
    async (_name, launcher) => {
      files.set('c:\\agent bin\\agent.cmd', launcher('..\\adapter\\bin\\cli'));
      files.set('c:\\adapter\\bin\\cli', '#!/usr/bin/env node\n');
      expect(await windowsSpawn('agent')).toEqual({
        file: 'C:\\Qwen Code\\node.exe',
        argv: ['C:\\adapter\\bin\\cli', ...args],
      });
    },
  );

  it('explains how to launch an explicit JavaScript file', async () => {
    files.set('d:\\work tree\\bin\\agent.js', '');
    await expect(create('.\\bin\\agent.js')).rejects.toThrow(
      'Set executor.command to "C:\\Qwen Code\\node.exe" and put "D:\\work tree\\bin\\agent.js" first in executor.args.',
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps the launcher error if the installation has no interpreter', async () => {
    files.set('c:\\agent bin\\agent.cmd', 'echo %*');
    vi.mocked(getJsInterpreterCommand).mockImplementationOnce(() => {
      throw new Error('single-file executable');
    });
    await expect(create('agent')).rejects.toThrow(
      'Unsupported Windows ACP launcher "C:\\agent bin\\agent.CMD". Set executor.command to the absolute path of a JavaScript interpreter',
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    npm12Launcher('script.js').replace('set PATHEXT=', 'set OTHER='),
    npmLauncher('script.js').replace(
      '"%_prog%"',
      'set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"',
    ),
    npm12Launcher('script.js').replace('"%_prog%"', 'echo X & "%_prog%"'),
    projectPnpmLauncher('script.js', modules).replace(modules, 'D:\\different'),
    projectPnpmLauncher('script.js', modules).replace(';%NODE_PATH%', ''),
    projectPnpmLauncher('script.js', modules).replace(
      '@IF EXIST',
      'exit /b\r\n@IF EXIST',
    ),
    projectPnpmLauncher('script.js', 'D:\\%OTHER%\\node_modules'),
    projectPnpmLauncher('script.js', '.\\relative'),
    npm6Launcher('script.js').replace('ENDLOCAL', 'echo X\r\nENDLOCAL'),
    npm6Launcher('script.js').replace('"%_prog%"', '"%_prog%" --inspect'),
    npmLauncher('script.js').replace(
      'CALL :find_dp0',
      'CALL :find_dp0\r\n@SET FOO=bar',
    ),
    npmLauncher('script.js').replace('endLocal', 'exit /b 0\r\nendLocal'),
    pnpmLauncher('script.js').replace(') ELSE (', ') ELSE (\r\nset X=Y'),
    legacyNpmLauncher('script.js').replace('@SETLOCAL', '@SETLOCAL & set X=Y'),
    legacyNpmLauncher('script.js').replace(
      '@SETLOCAL',
      '@SETLOCAL\r\n@SETLOCAL',
    ),
    pnpmLauncher('script.js').replace('node  "', 'node --inspect "'),
    npmLauncher('D:\\script.js'),
    npmLauncher('\\\\server\\share\\script.js'),
    npmLauncher('\\script.js'),
    npmLauncher('C:script.js'),
    pnpmLauncher('C:script.js'),
    npmLauncher('script\0.js'),
    npmLauncher('script.cmd'),
    'echo %*',
    'node "%~dp0\\script.js" %* & echo extra',
    '"%~dp0\\node.exe" "%~dp0\\other.js" %*\n) ELSE (\nnode "%~dp0\\script.js" %*\n)',
  ])(
    'rejects unsupported launchers without falling through to a later match (#%#)',
    async (contents) => {
      files.set('c:\\agent bin\\agent.cmd', contents);
      files.set('c:\\agent bin\\script.js', '');
      files.set('c:\\other\\agent.exe', '');
      await expect(create('agent')).rejects.toThrow(
        'Set executor.command to "C:\\Qwen Code\\node.exe"',
      );
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('respects PATHEXT order within a directory even for a broken shim', async () => {
    vi.stubEnv('PATHEXT', '.CMD;.EXE');
    files.set('c:\\agent bin\\agent.exe', '');
    files.set(
      'c:\\agent bin\\agent.cmd',
      npmLauncher('node_modules\\adapter\\missing.cjs'),
    );
    await expect(create('agent')).rejects.toThrow(
      /missing.*node_modules\\adapter\\missing\.cjs/i,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it('rejects drive-relative paths that depend on the host working directory', async () => {
    files.set('d:\\work tree\\agent.exe', '');
    await expect(create('D:agent.exe')).rejects.toThrow(/drive-relative/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not implicitly search the workspace or use a bare shell script', async () => {
    files.set('d:\\work tree\\agent.exe', '');
    files.set('c:\\agent bin\\agent', '#!/bin/sh');
    await expect(create('agent')).rejects.toThrow(/not found/i);
    expect(spawn).not.toHaveBeenCalled();
  });
});
