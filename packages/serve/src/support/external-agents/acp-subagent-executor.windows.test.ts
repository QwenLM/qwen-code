/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { npmLauncher, pnpmLauncher } from './__tests__/windows-launchers.js';
import { acpExternalAgentExecutor } from './acp-subagent-executor.js';

const files = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  stat: async (path: string) => {
    const content = files.get(path.toLowerCase());
    if (content === undefined) {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }
    return { isFile: () => true, size: content.length };
  },
  readFile: async (path: string) => files.get(path.toLowerCase()),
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
    getJsInterpreterCommand: () => ({
      command: 'C:\\Qwen Code\\node.exe',
      runtime: 'node',
    }),
  }),
);

const cwd = 'D:\\work tree';
const bin = 'C:\\agent bin';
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

  it('passes a single absolute executable path and literal arguments', async () => {
    files.set('d:\\work tree\\agent.exe', '');
    files.set('c:\\agent bin\\agent.exe', '');
    files.set('c:\\agent bin\\agent.cmd', 'unsupported');
    expect(await windowsSpawn('agent')).toEqual({
      file: expect.stringMatching(/^C:\\agent bin\\agent\.exe$/i),
      argv: args,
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
      /node\.exe.*agent\.js/,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    npmLauncher('script.js').replace(
      'CALL :find_dp0',
      'CALL :find_dp0\r\n@SET FOO=bar',
    ),
    npmLauncher('script.js').replace('endLocal', 'exit /b 0\r\nendLocal'),
    pnpmLauncher('script.js').replace(') ELSE (', ') ELSE (\r\nset X=Y'),
    pnpmLauncher('script.js').replace('node  "', 'node --inspect "'),
    npmLauncher('D:\\script.js'),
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
      await expect(create('agent')).rejects.toThrow(/node\.exe/);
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
