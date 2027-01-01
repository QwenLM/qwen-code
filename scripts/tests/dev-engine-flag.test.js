/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  spawnMock,
  existsSyncMock,
  readFileSyncMock,
  writeFileSyncMock,
  httpGetMock,
} = vi.hoisted(() => ({
  spawnMock: vi.fn(() => ({ on: vi.fn(), exitCode: null, signalCode: null })),
  existsSyncMock: vi.fn(() => false),
  readFileSyncMock: vi.fn(() => JSON.stringify({ version: '0.35.1-test' })),
  writeFileSyncMock: vi.fn(),
  httpGetMock: vi.fn((_url, cb) => {
    cb({ statusCode: 200, resume: vi.fn() });
    return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
  }),
}));

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

vi.mock('node:http', () => ({
  default: {
    get: httpGetMock,
  },
}));

vi.mock('node:fs', () => ({
  writeFileSync: writeFileSyncMock,
  mkdtempSync: vi.fn(() => '/tmp/qwen-dev-engine-test'),
  rmSync: vi.fn(),
  existsSync: existsSyncMock,
  symlinkSync: vi.fn(),
  mkdirSync: vi.fn(),
  readFileSync: readFileSyncMock,
  readdirSync: vi.fn(() => []),
}));

const normalizePath = (p) => String(p).replaceAll('\\', '/');

describe('--engine flag in scripts/dev.js and scripts/daemon-dev.js', () => {
  const originalArgv = process.argv;
  const originalQwenEngine = process.env.QWEN_ENGINE;
  const originalNodeOptions = process.env.NODE_OPTIONS;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    existsSyncMock.mockImplementation(() => false);
    readFileSyncMock.mockImplementation(() =>
      JSON.stringify({ version: '0.35.1-test' }),
    );
    delete process.env.QWEN_ENGINE;
    delete process.env.NODE_OPTIONS;
    process.argv = ['node', '/vitest-worker.js'];
  });

  afterEach(() => {
    process.argv = originalArgv;
    if (originalQwenEngine === undefined) {
      delete process.env.QWEN_ENGINE;
    } else {
      process.env.QWEN_ENGINE = originalQwenEngine;
    }
    if (originalNodeOptions === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = originalNodeOptions;
    }
  });

  describe('parseDevEngineArgs (scripts/dev.js)', () => {
    it('defaults to legacy and strips --engine before -- while preserving args after --', async () => {
      const { parseDevEngineArgs } = await import('../dev.js');

      expect(parseDevEngineArgs(['--help'], undefined)).toEqual({
        engine: 'legacy',
        args: ['--help'],
      });
      expect(
        parseDevEngineArgs(['--engine=next', 'serve', '--port', '4170']),
      ).toEqual({
        engine: 'next',
        args: ['serve', '--port', '4170'],
      });
      expect(
        parseDevEngineArgs([
          '--engine=next',
          'review',
          '--engine',
          'legacy',
          '--',
          '--engine=bogus',
        ]),
      ).toEqual({
        engine: 'legacy',
        args: ['review', '--', '--engine=bogus'],
      });
      expect(parseDevEngineArgs(['serve'], '  next  ')).toEqual({
        engine: 'next',
        args: ['serve'],
      });
      expect(parseDevEngineArgs(['--engine=legacy', 'serve'], 'next')).toEqual({
        engine: 'legacy',
        args: ['serve'],
      });
    });

    it('rejects missing or invalid --engine / QWEN_ENGINE values', async () => {
      const { parseDevEngineArgs } = await import('../dev.js');

      expect(() => parseDevEngineArgs(['--engine=foo'])).toThrow(
        'invalid --engine value "foo". Expected "next" or "legacy".',
      );
      expect(() => parseDevEngineArgs(['--engine'])).toThrow(
        '--engine requires a value (expected "next" or "legacy").',
      );
      expect(() => parseDevEngineArgs(['--engine='])).toThrow(
        '--engine requires a value (expected "next" or "legacy").',
      );
      expect(() => parseDevEngineArgs(['--engine', '--', 'help'])).toThrow(
        '--engine requires a value (expected "next" or "legacy").',
      );
      expect(() => parseDevEngineArgs(['help'], 'foo')).toThrow(
        'invalid QWEN_ENGINE value "foo". Expected "next" or "legacy".',
      );
    });

    it('treats --engine as a selector only outside another option value', async () => {
      const { parseDevEngineArgs } = await import('../dev.js');

      // The prompt is user text: reading it as a second selector overrode the
      // explicit engine and dropped the prompt from the forwarded argv.
      expect(
        parseDevEngineArgs(['--engine=next', '--prompt', '--engine=legacy']),
      ).toEqual({
        engine: 'next',
        args: ['--prompt', '--engine=legacy'],
      });
      expect(parseDevEngineArgs(['--prompt', '--engine=example'])).toEqual({
        engine: 'legacy',
        args: ['--prompt', '--engine=example'],
      });
      expect(parseDevEngineArgs(['-f', '--engine=example'], 'next')).toEqual({
        engine: 'next',
        args: ['-f', '--engine=example'],
      });
      expect(parseDevEngineArgs(['-p', '--engine=next'])).toEqual({
        engine: 'next',
        args: ['-p'],
      });
      expect(
        parseDevEngineArgs(['--system-prompt', '--engine', 'legacy']),
      ).toEqual({
        engine: 'legacy',
        args: ['--system-prompt', '--engine', 'legacy'],
      });
      // A flag that takes no value must not swallow the selector after it.
      expect(parseDevEngineArgs(['--debug', '--engine=next'])).toEqual({
        engine: 'next',
        args: ['--debug'],
      });
    });

    it.each([
      'daemon logs -f',
      'daemon logs --follow',
      'daemon audit -f',
      'worker service logs -f',
    ])('reads --engine after %s', async (command) => {
      const { parseDevEngineArgs } = await import('../dev.js');
      const args = command.split(' ');
      expect(
        parseDevEngineArgs([...args, '--engine', 'legacy'], 'next'),
      ).toEqual({
        engine: 'legacy',
        args,
      });
    });

    it('launches packages/qwen/src/main.ts with tsx ESM hook and harness exports map when --engine=next', async () => {
      const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
      const [harnessCorePkg, harnessCliPkg, harnessResourcePkg] =
        await Promise.all([
          readFile(
            join(repoRoot, 'packages/harness/core/package.json'),
            'utf-8',
          ),
          readFile(
            join(repoRoot, 'packages/harness/cli/package.json'),
            'utf-8',
          ),
          readFile(
            join(repoRoot, 'packages/harness/resource/package.json'),
            'utf-8',
          ),
        ]);

      readFileSyncMock.mockImplementation((filePath) => {
        const normalized = normalizePath(filePath);
        if (normalized.endsWith('packages/harness/core/package.json')) {
          return harnessCorePkg;
        }
        if (normalized.endsWith('packages/harness/cli/package.json')) {
          return harnessCliPkg;
        }
        if (normalized.endsWith('packages/harness/resource/package.json')) {
          return harnessResourcePkg;
        }
        return JSON.stringify({ version: '0.35.1-test' });
      });
      existsSyncMock.mockImplementation(
        (filePath) =>
          normalizePath(filePath).endsWith('node_modules/tsx/dist/cli.mjs') ||
          normalizePath(filePath).endsWith(
            'node_modules/tsx/dist/esm/index.mjs',
          ),
      );

      process.argv = [
        'node',
        'scripts/dev.js',
        '--engine=next',
        'serve',
        '--port',
        '4170',
      ];
      await import('../dev.js?launch-next');

      expect(spawnMock).toHaveBeenCalledOnce();
      const [, tsxArgs, spawnOpts] = spawnMock.mock.calls[0];
      expect(tsxArgs.map(normalizePath)).toEqual([
        expect.stringContaining('node_modules/tsx/dist/cli.mjs'),
        '--tsconfig',
        expect.stringContaining('packages/qwen/tsconfig.json'),
        expect.stringContaining('packages/qwen/src/main.ts'),
        'serve',
        '--port',
        '4170',
      ]);
      expect(spawnOpts.env.QWEN_ENGINE).toBe('next');
      expect(spawnOpts.env.QWEN_CLI_ENTRY).toBe(tsxArgs[3]);
      expect(spawnOpts.env.NODE_OPTIONS).toContain(
        'node_modules/tsx/dist/esm/index.mjs',
      );

      const loaderCall = writeFileSyncMock.mock.calls.find(([filePath]) =>
        normalizePath(filePath).endsWith('loader.mjs'),
      );
      expect(loaderCall).toBeDefined();
      const loader = await import(
        `data:text/javascript;base64,${Buffer.from(loaderCall[1]).toString('base64')}`
      );
      const nextResolve = (specifier) => ({
        url: `fallthrough:${specifier}`,
        format: 'module',
        shortCircuit: false,
      });

      for (const [specifier, expectedSuffix] of [
        ['@qwen-code/core', 'packages/harness/core/dist/index.js'],
        ['@qwen-code/core/sessions', 'packages/harness/core/dist/sessions.js'],
        ['@qwen-code/cli', 'packages/harness/cli/dist/index.js'],
        ['@qwen-code/cli/framework', 'packages/harness/cli/dist/framework.js'],
        ['@qwen-code/resource', 'packages/harness/resource/dist/index.js'],
      ]) {
        const resolved = loader.resolve(specifier, {}, nextResolve);
        expect(resolved.shortCircuit, specifier).toBe(true);
        expect(resolved.format, specifier).toBe('module');
        expect(normalizePath(fileURLToPath(resolved.url)), specifier).toContain(
          expectedSuffix,
        );
      }

      const cliPkgJson = loader.resolve(
        '@qwen-code/cli/package.json',
        {},
        nextResolve,
      );
      expect(cliPkgJson.shortCircuit).toBe(true);
      expect(cliPkgJson.format).toBe('json');
      expect(normalizePath(fileURLToPath(cliPkgJson.url))).toContain(
        'packages/harness/cli/package.json',
      );
    });

    it('exits 1 without spawning tsx when direct run gets invalid --engine=foo', async () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined);
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      process.argv = ['node', 'scripts/dev', '--engine=foo'];
      try {
        await import('../dev.js?invalid-direct-run');

        expect(stderrSpy).toHaveBeenCalledWith(
          'dev: invalid --engine value "foo". Expected "next" or "legacy".\n',
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        exitSpy.mockRestore();
        stderrSpy.mockRestore();
      }
    });
  });

  describe('scripts/daemon-dev.js engine validation and forwarding', () => {
    it('validates --engine / QWEN_ENGINE and strips --engine from serveArgs', async () => {
      const { validateLauncherArgs } = await import('../daemon-dev.js');
      expect(validateLauncherArgs(['--port', '4170'])).toEqual({
        engine: 'legacy',
        serveArgs: ['serve', '--port', '4170'],
      });
      expect(validateLauncherArgs(['--engine=next', '--port=4170'])).toEqual({
        engine: 'next',
        serveArgs: ['serve', '--port=4170'],
      });
      expect(
        validateLauncherArgs(['--engine', 'next', '--require-auth'], 'legacy'),
      ).toEqual({
        engine: 'next',
        serveArgs: ['serve', '--require-auth'],
      });
      expect(validateLauncherArgs(['--port=4170'], 'next').engine).toBe('next');
      expect(() => validateLauncherArgs(['--port', '--engine=next'])).toThrow(
        '--port requires a value.',
      );
      expect(() => validateLauncherArgs(['--engine=foo'])).toThrow(
        'invalid --engine value "foo". Expected "next" or "legacy".',
      );
      expect(() => validateLauncherArgs(['--engine'])).toThrow(
        '--engine requires a value.',
      );
      expect(() => validateLauncherArgs([], 'foo')).toThrow(
        'invalid QWEN_ENGINE value "foo". Expected "next" or "legacy".',
      );
    });

    it('passes the engine through the environment and logs the engine banner', async () => {
      const sigintBefore = process.listeners('SIGINT');
      const sigtermBefore = process.listeners('SIGTERM');
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      process.argv = [
        'node',
        'scripts/daemon-dev.js',
        '--engine',
        'next',
        '--port',
        '4170',
        '--workspace',
        '/tmp/ws',
      ];
      try {
        await import('../daemon-dev.js?launch-next-daemon');
        await Promise.resolve();

        const loggedLines = logSpy.mock.calls.map(([line]) => line);
        const engineIdx = loggedLines.indexOf('  engine:    next');
        const daemonIdx = loggedLines.findIndex((line) =>
          String(line).startsWith('  daemon:   '),
        );
        expect(engineIdx).toBeGreaterThan(-1);
        expect(engineIdx).toBe(daemonIdx - 1);

        expect(spawnMock).toHaveBeenCalled();
        const [cmd, cmdArgs, opts] = spawnMock.mock.calls[0];
        expect(cmd).toBe('node');
        expect(cmdArgs).toEqual([
          'scripts/dev.js',
          'serve',
          '--port',
          '4170',
          '--workspace',
          '/tmp/ws',
        ]);
        expect(opts.env.QWEN_ENGINE).toBe('next');
      } finally {
        logSpy.mockRestore();
        for (const fn of process.listeners('SIGINT')) {
          if (!sigintBefore.includes(fn)) process.removeListener('SIGINT', fn);
        }
        for (const fn of process.listeners('SIGTERM')) {
          if (!sigtermBefore.includes(fn)) {
            process.removeListener('SIGTERM', fn);
          }
        }
      }
    });

    it('logs [daemon-dev] error and exits 1 on invalid --engine=foo', async () => {
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation(() => undefined);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      process.argv = ['node', 'scripts/daemon-dev', '--engine=foo'];
      try {
        await import('../daemon-dev.js?invalid-engine-daemon');

        expect(errorSpy).toHaveBeenCalledWith(
          '[daemon-dev] invalid --engine value "foo". Expected "next" or "legacy".',
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(spawnMock).not.toHaveBeenCalled();
      } finally {
        exitSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });
});
