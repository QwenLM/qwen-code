/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import type { GrepToolParams } from './grep.js';
import { GrepTool } from './grep.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { runWithToolCallSource } from '../code-mode/tool-call-runtime.js';
import type { Config } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { tildeifyPath } from '../utils/paths.js';
import { ToolErrorType } from './tool-error.js';
import type { ToolResult } from './tools.js';
import * as glob from 'glob';
import { FileReadCache } from '../services/fileReadCache.js';
import { PermissionManager } from '../permissions/permission-manager.js';

vi.mock('glob', async (importOriginal) => {
  const actual = await importOriginal<typeof import('glob')>();
  return { ...actual, globStream: vi.fn(actual.globStream) };
});

// Mock the child_process module to control grep/git grep behavior
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      // Create a proper mock EventEmitter-like child process
      const listeners: Map<
        string,
        Set<(...args: unknown[]) => void>
      > = new Map();

      const createStream = () => ({
        on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
          const key = `stream:${event}`;
          if (!listeners.has(key)) listeners.set(key, new Set());
          listeners.get(key)!.add(cb);
        }),
        removeListener: vi.fn(
          (event: string, cb: (...args: unknown[]) => void) => {
            const key = `stream:${event}`;
            listeners.get(key)?.delete(cb);
          },
        ),
      });

      return {
        on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
          const key = `child:${event}`;
          if (!listeners.has(key)) listeners.set(key, new Set());
          listeners.get(key)!.add(cb);

          // Simulate command not found or error for git grep and system grep
          // to force it to fall back to JS implementation.
          if (event === 'error') {
            setTimeout(() => cb(new Error('Command not found')), 0);
          } else if (event === 'close') {
            setTimeout(() => cb(1), 0); // Exit code 1 for error
          }
        }),
        removeListener: vi.fn(
          (event: string, cb: (...args: unknown[]) => void) => {
            const key = `child:${event}`;
            listeners.get(key)?.delete(cb);
          },
        ),
        stdout: createStream(),
        stderr: createStream(),
        connected: false,
        disconnect: vi.fn(),
      };
    }),
    exec: vi.fn(
      (
        cmd: string,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        // Mock exec to fail for git grep commands
        callback(new Error('Command not found'), '', '');
      },
    ),
  };
});

describe('GrepTool', () => {
  let tempRootDir: string;
  let grepTool: GrepTool;
  let fileReadCache: FileReadCache;
  const abortSignal = new AbortController().signal;

  const mockConfig = {
    getTargetDir: () => tempRootDir,
    getWorkspaceContext: () => createMockWorkspaceContext(tempRootDir),
    getFileExclusions: () => ({
      getGlobExcludes: () => [],
    }),
    getTruncateToolOutputThreshold: () => 25000,
    getTruncateToolOutputLines: () => 1000,
  } as unknown as Config;

  const run = (params: GrepToolParams, tool = grepTool) =>
    tool.build(params).execute(abortSignal);
  const expectContent = (result: ToolResult, ...parts: string[]) => {
    for (const part of parts) expect(result.llmContent).toContain(part);
  };
  const multiDirTool = (extraDirs: string[]) =>
    new GrepTool({
      getTargetDir: () => tempRootDir,
      getWorkspaceContext: () =>
        createMockWorkspaceContext(tempRootDir, extraDirs),
      getFileExclusions: () => ({
        getGlobExcludes: () => [],
      }),
      getTruncateToolOutputThreshold: () => 25000,
      getTruncateToolOutputLines: () => 1000,
    } as unknown as Config);
  const setThreshold = (threshold: number) =>
    Object.assign(mockConfig, {
      getTruncateToolOutputThreshold: () => threshold,
    });

  beforeEach(async () => {
    fileReadCache = new FileReadCache();
    Object.assign(mockConfig, {
      getTruncateToolOutputThreshold: () => 25000,
      getFileReadCache: () => fileReadCache,
      getFileReadCacheDisabled: () => false,
    });
    tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grep-tool-root-'));
    grepTool = new GrepTool(mockConfig);

    await fs.mkdir(path.join(tempRootDir, 'sub'));
    for (const [file, text] of [
      ['fileA.txt', 'hello world\nsecond line with world'],
      ['fileB.js', 'const foo = "bar";\nfunction baz() { return "hello"; }'],
      ['sub/fileC.txt', 'another world in sub dir'],
      ['sub/fileD.md', '# Markdown file\nThis is a test.'],
    ]) {
      await fs.writeFile(path.join(tempRootDir, file), text);
    }
  });

  afterEach(async () => {
    await fs.rm(tempRootDir, { recursive: true, force: true });
  });

  describe('validateToolParams', () => {
    it.each<[string, GrepToolParams]>([
      [
        'should return null for valid params (pattern only)',
        { pattern: 'hello' },
      ],
      [
        'should return null for valid params (pattern and path)',
        { pattern: 'hello', path: '.' },
      ],
      [
        'should return null for valid params (pattern, path, and glob)',
        { pattern: 'hello', path: '.', glob: '*.txt' },
      ],
      [
        'should return null for a positive integer limit',
        { pattern: 'hello', limit: 2 },
      ],
    ])('%s', (_title, params) => {
      expect(grepTool.validateToolParams(params)).toBeNull();
    });

    it.each([
      [0, 'params/limit must be >= 1'],
      [-1, 'params/limit must be >= 1'],
      [1.5, 'params/limit must be integer'],
    ])('should return error for invalid limit %s', (limit, expectedError) => {
      const params: GrepToolParams = { pattern: 'hello', limit };
      expect(grepTool.validateToolParams(params)).toBe(expectedError);
    });

    it('should return error if pattern is missing', () => {
      const params = { path: '.' } as unknown as GrepToolParams;
      expect(grepTool.validateToolParams(params)).toBe(
        `params must have required property 'pattern'`,
      );
    });

    it('should return error for invalid regex pattern', () => {
      expect(grepTool.validateToolParams({ pattern: '[[' })).toContain(
        'Invalid regular expression pattern',
      );
    });

    it('should return error if path does not exist', () => {
      const params: GrepToolParams = { pattern: 'hello', path: 'nonexistent' };
      // Check for the core error message, as the full path might vary
      expect(grepTool.validateToolParams(params)).toContain(
        'Path does not exist:',
      );
      expect(grepTool.validateToolParams(params)).toContain('nonexistent');
    });

    it('should return error if path is a file, not a directory', async () => {
      const filePath = path.join(tempRootDir, 'fileA.txt');
      expect(
        grepTool.validateToolParams({ pattern: 'hello', path: filePath }),
      ).toContain(`Path is not a directory: ${filePath}`);
    });

    it.skipIf(process.platform === 'win32')(
      'should unescape shell-escaped path',
      async () => {
        // Create a directory with a space so the unescaped path exists
        const dirWithSpace = path.join(tempRootDir, 'sub dir');
        await fs.mkdir(dirWithSpace);
        const params: GrepToolParams = {
          pattern: 'hello',
          path: path.join(tempRootDir, 'sub\\ dir'),
        };
        expect(grepTool.validateToolParams(params)).toBeNull();
        expect(params.path).toBe(dirWithSpace);
      },
    );
  });

  describe('execute', () => {
    it('should find matches for a simple pattern in all files', async () => {
      const result = await run({ pattern: 'world' });
      expectContent(
        result,
        'Found 3 matches for pattern "world" in the workspace directory',
        'File: fileA.txt',
        'L1: hello world',
        'L2: second line with world',
        `File: ${path.join('sub', 'fileC.txt')}`,
        'L1: another world in sub dir',
      );
      expect(result.returnDisplay).toBe('Found 3 matches');
      expect(result.codeModeData).toBeUndefined();
      const fileA = path.join(tempRootDir, 'fileA.txt');
      const fileC = path.join(tempRootDir, 'sub', 'fileC.txt');
      expect(result.resultFilePaths).toEqual([fileA, fileC]);

      for (const file of [fileA, fileC]) {
        const read = fileReadCache.check(await fs.stat(file));
        expect(read.state).toBe('fresh');
        if (read.state === 'fresh') {
          expect(read.entry.lastReadWasFull).toBe(false);
          expect(read.entry.lastReadCacheable).toBe(true);
        }
      }
    });

    // parseGrepOutput is private. A match is written as its expected
    // [filePath, line, lineNumber]; absoluteFilePath is derived from it.
    type Match = [string, string, number];
    const parse = (output: string) =>
      (
        grepTool.build({ pattern: 'world' }) as unknown as {
          parseGrepOutput: (output: string, basePath: string) => unknown[];
        }
      ).parseGrepOutput(output, tempRootDir);
    const matchOf = ([filePath, line, lineNumber]: Match) => ({
      absoluteFilePath: path.join(tempRootDir, filePath),
      filePath,
      line,
      lineNumber,
    });

    // These cases check only the first parsed match.
    it.each<[string, string, Match]>([
      [
        'normalizes CRLF fallback grep output without dropping result paths',
        'crlf.txt:1:hello world\r\n',
        ['crlf.txt', 'hello world', 1],
      ],
      [
        'parses plain grep output for paths containing colons',
        `${path.join('dir:name', 'file.txt')}:1:hello: world\n`,
        [path.join('dir:name', 'file.txt'), 'hello: world', 1],
      ],
      [
        'parses git grep -z output for paths containing colons',
        `${path.join('notes', '2026-06-19T09:20:00.txt')}\0${12}\0hello: world\n`,
        [path.join('notes', '2026-06-19T09:20:00.txt'), 'hello: world', 12],
      ],
      [
        'parses system grep --null output for paths containing colons',
        `${path.join('dir:123:file.txt')}\0${12}:hello: world\n`,
        [path.join('dir:123:file.txt'), 'hello: world', 12],
      ],
    ])('%s', (_title, output, first) => {
      expect(parse(output)[0]).toMatchObject(matchOf(first));
    });

    it.each<[string, string, Match[]]>([
      [
        'parses multiple git grep -z matches',
        `first.txt\0${1}\0hello world\nsecond.txt\0${2}\0world again\n`,
        [
          ['first.txt', 'hello world', 1],
          ['second.txt', 'world again', 2],
        ],
      ],
      [
        'parses git grep -z output without a trailing newline',
        `tail.txt\0${3}\0world at eof`,
        [['tail.txt', 'world at eof', 3]],
      ],
      [
        'skips unframed binary notices in git grep -z output',
        `Binary file binary.bin matches\nnormal.txt\0${7}\0hello world\n`,
        [['normal.txt', 'hello world', 7]],
      ],
      [
        'parses multiple system grep --null matches',
        `first.txt\0${1}:hello world\nsecond.txt\0${2}:world again\n`,
        [
          ['first.txt', 'hello world', 1],
          ['second.txt', 'world again', 2],
        ],
      ],
      [
        'parses system grep --null output without a trailing newline',
        `tail.txt\0${3}:world at eof`,
        [['tail.txt', 'world at eof', 3]],
      ],
      [
        'skips malformed system grep --null records and keeps following matches',
        `broken.txt\0missing-separator\nvalid.txt\0${4}:world after malformed\n`,
        [['valid.txt', 'world after malformed', 4]],
      ],
      [
        'skips unframed binary notices in system grep --null output',
        `Binary file ./binary.bin matches\nnormal.txt\0${7}:hello world\n`,
        [['normal.txt', 'hello world', 7]],
      ],
    ])('%s', (_title, output, expected) => {
      const matches = parse(output);
      expect(matches).toHaveLength(expected.length);
      expected.forEach((match, i) => {
        expect(matches[i]).toMatchObject(matchOf(match));
      });
    });

    it('includes result paths for partially rendered match lines', async () => {
      setThreshold(22);
      const partial = path.join(tempRootDir, 'partial.ts');
      await fs.writeFile(partial, 'partial marker');

      const result = await runWithToolCallSource({ kind: 'code_mode' }, () =>
        run({ pattern: 'marker', glob: '*.ts' }),
      );

      expect(result.returnDisplay).toContain('truncated');
      expect(result.resultFilePaths).toEqual([partial]);
      expect(result.codeModeData).toEqual({ matches: [], truncated: true });
    });

    it('only reports result paths for matches visible before character truncation', async () => {
      setThreshold(30);
      const allResultPaths = [
        path.join(tempRootDir, 'a.ts'),
        path.join(tempRootDir, 'z.ts'),
      ];
      await fs.writeFile(allResultPaths[0], 'visible marker');
      await fs.writeFile(allResultPaths[1], 'hidden marker');

      const result = await run({ pattern: 'marker', glob: '*.ts' });

      expect(result.returnDisplay).toContain('truncated');
      expect(result.resultFilePaths?.length).toBeLessThan(
        allResultPaths.length,
      );
      for (const resultPath of result.resultFilePaths ?? []) {
        expect(allResultPaths).toContain(resultPath);
      }
    });

    it('declares its raw size unknown once it bounds its own output', async () => {
      // The scheduler measures an undeclared producer body itself. A bounded
      // render must not be offered as its own pre-reduction size (#13652 R2-5).
      const whole = await run({ pattern: 'world' });
      expect(whole.llmContent).not.toContain('truncated');
      expect(whole.rawOutputSize).toBeUndefined();

      const bounded = await run({ pattern: 'world', limit: 1 });
      expect(bounded.llmContent).toContain('truncated');
      expect(bounded.rawOutputSize).toBeNull();
      expect(bounded.truncatedByProducer).toBe(true);
      expect(whole.truncatedByProducer).toBeUndefined();
    });

    it('should find matches in a specific path', async () => {
      const result = await run({ pattern: 'world', path: 'sub' });
      expectContent(
        result,
        'Found 1 match for pattern "world" in path "sub"',
        'File: fileC.txt', // Path relative to 'sub'
        'L1: another world in sub dir',
      );
      expect(result.returnDisplay).toBe('Found 1 match');
    });

    it('should find matches with a glob filter', async () => {
      const result = await run({ pattern: 'hello', glob: '*.js' });
      expectContent(
        result,
        'Found 1 match for pattern "hello" in the workspace directory (filter: "*.js"):',
        'File: fileB.js',
        'L2: function baz() { return "hello"; }',
      );
      expect(result.returnDisplay).toBe('Found 1 match');
    });

    it('should find matches with a glob filter and path', async () => {
      await fs.writeFile(
        path.join(tempRootDir, 'sub', 'another.js'),
        'const greeting = "hello";',
      );
      const result = await runWithToolCallSource({ kind: 'code_mode' }, () =>
        run({ pattern: 'hello', path: 'sub', glob: '*.js' }),
      );
      expect(result.codeModeData).toEqual({
        matches: [
          {
            path: path.join(tempRootDir, 'sub', 'another.js'),
            line: 1,
            text: 'const greeting = "hello";',
          },
        ],
        truncated: false,
      });
      expectContent(
        result,
        'Found 1 match for pattern "hello" in path "sub" (filter: "*.js")',
        'File: another.js',
        'L1: const greeting = "hello";',
      );
      expect(result.returnDisplay).toBe('Found 1 match');
    });

    it('should return "No matches found" when pattern does not exist', async () => {
      const result = await runWithToolCallSource({ kind: 'code_mode' }, () =>
        run({ pattern: 'nonexistentpattern' }),
      );
      expect(result.codeModeData).toEqual({ matches: [], truncated: false });
      expectContent(
        result,
        'No matches found for pattern "nonexistentpattern" in the workspace directory.',
      );
      expect(result.returnDisplay).toBe('No matches found');
    });

    it.each([
      ['EACCES', true],
      ['ENOENT', false],
    ])(
      'reports fallback search coverage when a source file cannot be read (%s)',
      async (code, truncated) => {
        const unreadable = vi
          .spyOn(fs, 'readFile')
          .mockRejectedValue(Object.assign(new Error('read failed'), { code }));
        try {
          const result = await runWithToolCallSource(
            { kind: 'code_mode' },
            () => run({ pattern: 'needle', glob: '*.js' }),
          );
          expect(unreadable).toHaveBeenCalledWith(
            path.join(tempRootDir, 'fileB.js'),
            'utf8',
          );
          expect(result.codeModeData).toEqual({ matches: [], truncated });
          expect(result.returnDisplay).toBe(
            truncated ? 'Search incomplete' : 'No matches found',
          );
        } finally {
          unreadable.mockRestore();
        }
      },
    );

    it('should handle regex special characters correctly', async () => {
      // Matches 'const foo = "bar";'
      expectContent(
        await run({ pattern: 'foo.*bar' }),
        'Found 1 match for pattern "foo.*bar" in the workspace directory:',
        'File: fileB.js',
        'L1: const foo = "bar";',
      );
    });

    it('should be case-insensitive by default (JS fallback)', async () => {
      expectContent(
        await run({ pattern: 'HELLO' }),
        'Found 2 matches for pattern "HELLO" in the workspace directory:',
        'File: fileA.txt',
        'L1: hello world',
        'File: fileB.js',
        'L2: function baz() { return "hello"; }',
      );
    });

    it('should throw an error if params are invalid', async () => {
      const params = { path: '.' } as unknown as GrepToolParams; // Invalid: pattern missing
      expect(() => grepTool.build(params)).toThrow(
        /params must have required property 'pattern'/,
      );
    });

    it('should return a GREP_EXECUTION_ERROR on failure', async () => {
      vi.mocked(glob.globStream).mockRejectedValue(new Error('Glob failed'));
      const result = await run({ pattern: 'hello' });
      expect(result.error?.type).toBe(ToolErrorType.GREP_EXECUTION_ERROR);
      vi.mocked(glob.globStream).mockReset();
    });
  });

  describe('multi-directory workspace', () => {
    it('should search across all workspace directories when no path is specified', async () => {
      // Despite the title, with no path the search covers only the target
      // directory (first workspace directory), not every workspace directory.
      expectContent(
        await run({ pattern: 'world' }),
        'Found 3 matches for pattern "world" in the workspace directory',
        'fileA.txt',
        'L1: hello world',
        'L2: second line with world',
        'fileC.txt',
        'L1: another world in sub dir',
      );
    });

    it('should search only specified path within workspace directories', async () => {
      const secondDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'grep-tool-second-'),
      );
      await fs.mkdir(path.join(secondDir, 'sub'));
      await fs.writeFile(
        path.join(secondDir, 'sub', 'test.txt'),
        'hello from second sub directory',
      );

      // Search only in the 'sub' directory of the first workspace
      const result = await run(
        { pattern: 'world', path: 'sub' },
        multiDirTool([secondDir]),
      );

      expectContent(
        result,
        'Found 1 match for pattern "world" in path "sub"',
        'File: fileC.txt',
        'L1: another world in sub dir',
      );
      // Should not contain matches from second directory
      expect(result.llmContent).not.toContain('test.txt');

      await fs.rm(secondDir, { recursive: true, force: true });
    });

    it('should convert relative paths to absolute when searching multiple directories', async () => {
      const secondDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'grep-tool-second-'),
      );
      await fs.writeFile(
        path.join(secondDir, 'extra.txt'),
        'world content in second dir',
      );

      // Paths from both directories are absolute.
      expectContent(
        await run({ pattern: 'world' }, multiDirTool([secondDir])),
        'across 2 workspace directories',
        `File: ${path.resolve(secondDir, 'extra.txt')}`,
        `File: ${path.resolve(tempRootDir, 'fileA.txt')}`,
      );

      await fs.rm(secondDir, { recursive: true, force: true });
    });

    it('should deduplicate matches from overlapping workspace directories', async () => {
      // Overlapping workspace dirs (parent + child) must list each file once.
      // 'sub dir' exists only in sub/fileC.txt, which lives under both
      // tempRootDir and subDir, so without deduplication it would appear twice.
      const subDir = path.join(tempRootDir, 'sub');
      const result = await runWithToolCallSource({ kind: 'code_mode' }, () =>
        run({ pattern: 'sub dir' }, multiDirTool([subDir])),
      );
      expect(result.llmContent).toContain('Found 1 match');
      expect(result.codeModeData).toEqual({
        matches: [
          {
            path: path.join(subDir, 'fileC.txt'),
            line: 1,
            text: 'another world in sub dir',
          },
        ],
        truncated: false,
      });
    });
  });

  describe('search binary arguments', () => {
    // The pattern reaches git grep and system grep as an argv entry, so a
    // pattern that begins with a dash is indistinguishable from an option
    // unless it is introduced by `-e`. `validateToolParams` accepts it --
    // `new RegExp('-n')` is a perfectly good regex -- so the tool has to be the
    // one to disambiguate it.
    const argsFor = (bin: string): string[][] =>
      vi
        .mocked(spawn)
        .mock.calls.filter((call) => call[0] === bin)
        .map((call) => call[1] as string[]);

    // True only when `b` directly follows `a`, which is what distinguishes the
    // pattern from the identically-spelled `-n` flag git grep already passes.
    const hasAdjacent = (args: string[], a: string, b: string): boolean =>
      args.some((value, i) => value === a && args[i + 1] === b);

    const expectDashGuard = (bin: string) => async (pattern: string) => {
      await grepTool.build({ pattern }).execute(abortSignal);

      // git is also spawned for `ls-files` (fallback corpus); only grep
      // subcommand invocations carry the search pattern.
      const calls = argsFor(bin).filter(
        (args) => bin !== 'git' || args[4] === 'grep',
      );
      expect(calls).not.toHaveLength(0);
      for (const args of calls) {
        expect(hasAdjacent(args, '-e', pattern)).toBe(true);
      }
    };

    beforeEach(async () => {
      vi.mocked(spawn).mockClear();
      // isGitRepository only looks for a .git entry, so this is enough to make
      // the git grep strategy run before the system grep fallback.
      await fs.mkdir(path.join(tempRootDir, '.git'), { recursive: true });
    });

    it.each([['-n'], ['-i'], ['--color']])(
      'introduces the pattern "%s" with -e for git grep',
      expectDashGuard('git'),
    );

    it.skipIf(process.platform === 'win32').each([['-n'], ['-i'], ['--color']])(
      'introduces the pattern "%s" with -e for system grep',
      expectDashGuard('grep'),
    );

    // Guards against over-correcting: the surrounding argv has to keep its
    // shape. These assertions hold both before and after the fix.
    it('leaves the rest of the argument list unchanged', async () => {
      await grepTool
        .build({ pattern: 'world', glob: '*.ts' })
        .execute(abortSignal);

      for (const args of argsFor('git').filter((a) => a[4] === 'grep')) {
        // Git only reads `-c` before the subcommand, so the guard has to stay
        // ahead of it.
        expect(args.slice(0, 5)).toEqual([
          '-c',
          'core.fsmonitor=',
          '-c',
          'log.showSignature=false',
          'grep',
        ]);
        expect(args).toEqual(
          expect.arrayContaining(['--untracked', '-z', '-E']),
        );
        // The glob stays a pathspec, behind the `--` separator.
        expect(hasAdjacent(args, '--', '*.ts')).toBe(true);
      }
      for (const args of argsFor('grep')) {
        expect(args).toEqual(
          expect.arrayContaining(['-r', '-n', '-H', '-E', '--null']),
        );
        expect(args).toContain('--include=*.ts');
        // The search path stays the final operand.
        expect(args[args.length - 1]).toBe('.');
      }
    });

    it('scopes the system-grep fallback to the git-aware corpus', async () => {
      const okChild = (out: string, code: number) =>
        ({
          on: (event: string, cb: (...a: unknown[]) => void) => {
            if (event === 'close') setTimeout(() => cb(code), 0);
          },
          removeListener: () => {},
          stdout: {
            on: (event: string, cb: (c: Buffer) => void) => {
              if (event === 'data') setTimeout(() => cb(Buffer.from(out)), 0);
            },
          },
          stderr: { on: () => {} },
          kill: () => {},
          connected: false,
          disconnect: () => {},
        }) as unknown as ReturnType<typeof spawn>;
      const previousSpawnImpl = vi.mocked(spawn).getMockImplementation();
      vi.mocked(spawn).mockImplementation(
        (cmd: string, args: readonly string[]) => {
          if (cmd === 'git' && args[4] === 'ls-files') {
            // the corpus is lstat-filtered, so the entry has to be a real file
            return okChild('fileA.txt' + '\0', 0);
          }
          // git grep errors out so the fallback strategies run
          if (cmd === 'git') return okChild('', 2);
          if (cmd === 'grep') {
            return okChild('fileA.txt' + '\0' + '1:hello world\n', 0);
          }
          return okChild('', 2);
        },
      );

      try {
        const result = await grepTool
          .build({ pattern: 'hello' })
          .execute(abortSignal);

        const gitCalls = argsFor('git');
        const lsFiles = gitCalls.find((a) => a[4] === 'ls-files');
        expect(lsFiles).toEqual(
          expect.arrayContaining([
            '--cached',
            '--others',
            '--exclude-standard',
          ]),
        );
        const grepCalls = argsFor('grep');
        expect(grepCalls).not.toHaveLength(0);
        for (const args of grepCalls) {
          // explicit corpus, not a recursive walk over ignored build output
          expect(args).not.toContain('-r');
          expect(args).toContain('fileA.txt');
          expect(hasAdjacent(args, '-e', 'hello')).toBe(true);
        }
        expect(result.llmContent).toContain('Found 1 match');
      } finally {
        // the override must not leak into later describes
        if (previousSpawnImpl) {
          vi.mocked(spawn).mockImplementation(previousSpawnImpl);
        }
      }
    });
  });

  // Each test here pins one way the scoped corpus can fail without the search
  // noticing: a child that rejects, a child that never settles, an operand grep
  // resolves outside the search root, and a corpus entry whose spelling
  // diverges from the one the filesystem walk reports.
  describe('fallback corpus failures', () => {
    const spawnMock = vi.mocked(spawn);
    let previousSpawnImpl: ReturnType<typeof spawnMock.getMockImplementation>;
    let realSpawn: typeof spawn;
    // Per fake child: did anything attach a reader to its stderr? An unread
    // pipe is what blocks the child forever.
    let stderrDrained: boolean[];

    const fakeChild = (out: string | Buffer, code: number, err = '') => {
      stderrDrained.push(false);
      const index = stderrDrained.length - 1;
      return {
        on: (event: string, cb: (...a: unknown[]) => void) => {
          if (event === 'close') setTimeout(() => cb(code), 0);
        },
        removeListener: () => {},
        stdout: {
          removeListener: () => {},
          on: (event: string, cb: (c: Buffer) => void) => {
            if (event === 'data') setTimeout(() => cb(Buffer.from(out)), 0);
          },
        },
        stderr: {
          removeListener: () => {},
          on: (event: string, cb: (c: Buffer) => void) => {
            if (event !== 'data') return;
            stderrDrained[index] = true;
            if (err) setTimeout(() => cb(Buffer.from(err)), 0);
          },
        },
        kill: () => {},
        connected: false,
        disconnect: () => {},
      } as unknown as ReturnType<typeof spawn>;
    };

    // `git grep` fails so the fallbacks run and `git ls-files` reports `corpus`.
    // `grep` then either really runs, fails the way an unsupported pattern does,
    // or exits 2 after printing a match with only tolerated diagnostics.
    const stubGit = (
      corpus: Array<string | Buffer>,
      { grep = 'real' }: { grep?: 'real' | 'fail' | 'benign' } = {},
    ) => {
      spawnMock.mockImplementation(
        (cmd: string, args: readonly string[], options?: unknown) => {
          if (cmd === 'git' && args[4] === 'ls-files') {
            const entries = corpus.flatMap((file) => [
              Buffer.from(file),
              Buffer.of(0),
            ]);
            return fakeChild(Buffer.concat(entries), 0);
          }
          if (cmd === 'git') return fakeChild('', 2);
          if (grep === 'fail') {
            return fakeChild(
              '',
              2,
              'grep: repetition-operator operand invalid',
            );
          }
          if (grep === 'benign') {
            return fakeChild(
              'fileA.txt' + '\0' + '1:hello world\n',
              2,
              'grep: gone.txt: Is a directory',
            );
          }
          return realSpawn(
            cmd,
            args,
            options as Parameters<typeof realSpawn>[2],
          );
        },
      );
    };

    const grepArgv = (): string[][] =>
      spawnMock.mock.calls
        .filter((call) => call[0] === 'grep')
        .map((call) => call[1] as string[]);

    beforeEach(async () => {
      previousSpawnImpl = spawnMock.getMockImplementation();
      spawnMock.mockClear();
      stderrDrained = [];
      realSpawn = (
        await vi.importActual<typeof import('node:child_process')>(
          'node:child_process',
        )
      ).spawn;
      // isGitRepository only looks for a .git entry
      await fs.mkdir(path.join(tempRootDir, '.git'), { recursive: true });
    });

    afterEach(() => {
      if (previousSpawnImpl) spawnMock.mockImplementation(previousSpawnImpl);
    });

    it.skipIf(process.platform === 'win32')(
      'recovers into the JavaScript strategy when the scoped grep rejects a pattern',
      async () => {
        stubGit(['fileA.txt']);

        // grep -E rejects the lookahead; the JavaScript strategy accepts it.
        const result = await grepTool
          .build({ pattern: '(?=world)' })
          .execute(abortSignal);

        expect(result.llmContent).toContain('fileA.txt');
      },
    );

    it.each([0, 1])(
      'recovers into JavaScript on unexpected diagnostics with exit %i',
      async (code) => {
        stubGit(['fileA.txt']);
        const gitImpl = spawnMock.getMockImplementation()!;
        spawnMock.mockImplementation((cmd, args, options) =>
          cmd === 'grep'
            ? fakeChild(
                'fileA.txt' + '\0' + '1:wrong ERE match\n',
                code,
                'grep: warning: ? at start of expression',
              )
            : gitImpl(cmd, args, options),
        );

        const result = await grepTool
          .build({ pattern: 'world' })
          .execute(abortSignal);

        expect(result.llmContent).toContain('hello world');
        expect(result.llmContent).not.toContain('wrong ERE match');
      },
    );

    it.skipIf(process.platform === 'win32')(
      'searches a file named - without reading stdin',
      async () => {
        await fs.writeFile(path.join(tempRootDir, '-'), 'dash-file-content\n');
        stubGit(['-']);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2000);
        try {
          const result = await grepTool
            .build({ pattern: 'dash-file' })
            .execute(controller.signal);

          expect(result.llmContent).toContain('dash-file-content');
          expect(grepArgv().flat()).toContain('./-');
        } finally {
          clearTimeout(timeout);
        }
      },
    );

    // Root reads mode-000 files, so there would be no stderr to overflow.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'settles when grep writes more than a pipe of stderr',
      async () => {
        const dir = path.join(tempRootDir, 'unreadable');
        await fs.mkdir(dir);
        // One diagnostic per operand, ~133 bytes each: 1500 of them fill a
        // batch of the argument budget with ~160KB of stderr, which is over the
        // pipe capacity on both Linux (64KB) and macOS (128KB).
        const longName = 'u'.repeat(90);
        const corpus: string[] = [];
        await Promise.all(
          Array.from({ length: 1500 }, async (_, i) => {
            const rel = path.join('unreadable', `${i}-${longName}.txt`);
            const abs = path.join(tempRootDir, rel);
            await fs.writeFile(abs, 'needle\n');
            await fs.chmod(abs, 0o000);
            corpus.push(rel);
          }),
        );
        stubGit(corpus);

        const settled = await Promise.race([
          runWithToolCallSource({ kind: 'code_mode' }, () =>
            run({ pattern: 'needle' }),
          ).then((result) => result.codeModeData),
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 10_000),
          ),
        ]);

        expect(settled).toEqual({ matches: [], truncated: true });
      },
      30_000,
    );

    it.skipIf(process.platform === 'win32')(
      'does not search through a symlink the corpus lists',
      async () => {
        const outside = await fs.mkdtemp(
          path.join(os.tmpdir(), 'grep-corpus-outside-'),
        );
        try {
          await fs.writeFile(
            path.join(outside, 'secret.txt'),
            'leaked-target-content',
          );
          await fs.symlink(
            path.join(outside, 'secret.txt'),
            path.join(tempRootDir, 'allowed-link.txt'),
          );
          stubGit(['allowed-link.txt']);

          const result = await grepTool
            .build({ pattern: 'leaked-target' })
            .execute(abortSignal);

          // The no-match message echoes the pattern, so assert on the target's
          // content, which only a dereferenced symlink could surface.
          expect(result.llmContent).not.toContain('leaked-target-content');
          expect(grepArgv().flat()).not.toContain('allowed-link.txt');
        } finally {
          await fs.rm(outside, { recursive: true, force: true });
        }
      },
    );

    it('searches a case-divergent corpus entry only where the filesystem folds case', async () => {
      await fs.writeFile(
        path.join(tempRootDir, 'needle.txt'),
        'case-divergent-content',
      );
      // `fileA.txt` keeps the corpus non-empty on a case-sensitive filesystem,
      // where `Needle.txt` resolves to nothing and is dropped.
      stubGit(['fileA.txt', 'Needle.txt'], { grep: 'fail' });

      const result = await grepTool
        .build({ pattern: 'case-divergent' })
        .execute(abortSignal);

      // The no-match message echoes the pattern, so assert on the file content,
      // which only appears if the divergent entry was actually searched.
      if (process.platform === 'darwin' || process.platform === 'win32') {
        // git reports the index spelling while the walk reports the on-disk one,
        // and `--others` lists only the first because git treats them as one file.
        expect(result.llmContent).toContain('case-divergent-content');
      } else {
        // The spellings are distinct paths here, so an entry git did not list
        // must stay outside the corpus.
        expect(result.llmContent).not.toContain('case-divergent-content');
      }
    });

    it('keeps the matches grep printed when it exits 2 on tolerated diagnostics', async () => {
      stubGit(['fileA.txt'], { grep: 'benign' });

      // Nothing on disk matches this pattern, so a result at all proves the
      // batch was resolved with the stdout grep produced instead of rejected.
      const result = await grepTool
        .build({ pattern: 'absent-from-disk' })
        .execute(abortSignal);

      expect(result.llmContent).toContain('hello world');
      expect(result.llmContent).not.toContain('No matches found');
    });

    it('attaches a stderr reader to every child it spawns', async () => {
      stubGit(['fileA.txt']);

      await grepTool.build({ pattern: 'hello' }).execute(abortSignal);

      expect(stderrDrained).not.toHaveLength(0);
      expect(stderrDrained).not.toContain(false);
    });

    it('searches the corpus case-insensitively, as the tool description promises', async () => {
      stubGit(['fileA.txt']);

      const result = await grepTool
        .build({ pattern: 'HELLO WORLD' })
        .execute(abortSignal);

      const argv = grepArgv();
      expect(argv).not.toHaveLength(0);
      for (const args of argv) {
        expect(args).toContain('--ignore-case');
      }
      expect(result.llmContent).toContain('hello world');
    });

    it('drops excluded directories from the corpus, which --exclude-dir cannot', async () => {
      const previousExclusions = mockConfig.getFileExclusions;
      Object.assign(mockConfig, {
        getFileExclusions: () => ({
          getGlobExcludes: () => ['**/node_modules/**'],
        }),
      });
      try {
        await fs.mkdir(path.join(tempRootDir, 'node_modules'));
        await fs.writeFile(
          path.join(tempRootDir, 'node_modules', 'dep.js'),
          'needle',
        );
        stubGit(['node_modules/dep.js', 'fileA.txt']);

        await grepTool.build({ pattern: 'needle' }).execute(abortSignal);

        const argv = grepArgv();
        expect(argv).not.toHaveLength(0);
        for (const args of argv) {
          expect(args).not.toContain('node_modules/dep.js');
          expect(args).toContain('fileA.txt');
        }
      } finally {
        Object.assign(mockConfig, {
          getFileExclusions: previousExclusions,
        });
      }
    });

    it('passes the glob to the corpus branch as --include and never as -r', async () => {
      stubGit(['fileA.txt', 'fileB.js']);

      await grepTool
        .build({ pattern: 'hello', glob: '*.txt' })
        .execute(abortSignal);

      const argv = grepArgv();
      expect(argv).not.toHaveLength(0);
      for (const args of argv) {
        expect(args).toContain('--include=*.txt');
        expect(args).not.toContain('-r');
      }
    });

    it('batches the corpus over the argument budget and merges the matches', async () => {
      const dir = path.join(tempRootDir, 'batch');
      await fs.mkdir(dir);
      // 600 operands of ~255 bytes exceed the 128KiB budget, so this needs two
      // grep runs and has to merge what they return.
      const longName = 'u'.repeat(240);
      const corpus: string[] = [];
      await Promise.all(
        Array.from({ length: 600 }, async (_, i) => {
          const rel = path.join('batch', `${i}-${longName}.txt`);
          await fs.writeFile(path.join(tempRootDir, rel), 'needle');
          corpus.push(rel);
        }),
      );
      stubGit(corpus, { grep: 'benign' });

      const result = await grepTool
        .build({ pattern: 'needle' })
        .execute(abortSignal);

      expect(grepArgv().length).toBeGreaterThan(1);
      expect(result.llmContent).toContain('hello world');
    });

    describe.skipIf(process.platform !== 'linux')('non-UTF-8 paths', () => {
      const raw = Buffer.from('caf\xff.txt', 'latin1');
      const replacement = 'caf�.txt';
      const absolute = (file: Buffer) =>
        Buffer.concat([Buffer.from(tempRootDir + '/'), file]);

      it.each(['real', 'fail'] as const)(
        'keeps bytes distinct with system grep mode %s',
        async (grep) => {
          const valid = path.join(tempRootDir, replacement);
          await fs.writeFile(absolute(raw), 'needle raw\n');
          await fs.writeFile(valid, 'needle valid\n');
          stubGit([raw, replacement], { grep });
          const result = await runWithToolCallSource(
            { kind: 'code_mode' },
            () => run({ pattern: 'NEEDLE', glob: '*.txt' }),
          );

          expect(result.returnDisplay).toBe('Found 2 matches');
          expectContent(
            result,
            raw.toString('hex'),
            'L1: needle raw',
            'L1: needle valid',
          );
          expect(result.resultFilePaths).toEqual([valid]);
          expect(String(result.llmContent).split('\n')).toContain(
            'File (non-UTF-8, hex): ' + raw.toString('hex'),
          );
          expect(fileReadCache.check(await fs.stat(valid)).state).toBe('fresh');
          expect(result.codeModeData).toEqual({
            matches: [{ path: valid, line: 1, text: 'needle valid' }],
            truncated: true,
          });
          expect(
            spawnMock.mock.calls.filter(
              ([cmd, args]) =>
                cmd === 'git' && (args as string[])[4] === 'ls-files',
            ),
          ).toHaveLength(1);
          await fs.writeFile(absolute(raw), 'needle raw\nneedle second\n');
          stubGit([raw], { grep });
          const limited = await run({
            pattern: 'NEEDLE',
            glob: '*.txt',
            limit: 1,
          });
          expectContent(
            limited,
            'File (non-UTF-8, hex): ' + raw.toString('hex'),
          );
          expect(limited.llmContent).toContain('[1 line truncated] ...');
        },
      );

      it.each(['real', 'fail'] as const)(
        'searches only listed bytes and applies the glob with system grep mode %s',
        async (grep) => {
          await fs.writeFile(absolute(raw), 'needle raw');
          await fs.writeFile(
            path.join(tempRootDir, replacement),
            'needle decoy',
          );
          const dir = Buffer.from('sub/d\xfe', 'latin1');
          const nested = Buffer.concat([
            dir,
            Buffer.from('/-\xfd.txt', 'latin1'),
          ]);
          await fs.mkdir(absolute(dir));
          await fs.writeFile(absolute(nested), 'needle nested');
          const link = Buffer.from('link\xff.txt', 'latin1');
          await fs.symlink(path.join(tempRootDir, replacement), absolute(link));
          const parent = Buffer.from('dir\xff', 'latin1');
          await fs.symlink(tempRootDir, absolute(parent));
          const viaLink = Buffer.concat([
            parent,
            Buffer.from('/' + replacement),
          ]);
          stubGit([raw, nested, link, viaLink, 'fileA.txt'], { grep });

          const result = await run({ pattern: 'needle' });
          expect(result.returnDisplay).toBe('Found 2 matches');
          expectContent(result, 'L1: needle raw', 'L1: needle nested');
          expect(result.resultFilePaths).toEqual([]);
          expect(
            fileReadCache.check(
              await fs.stat(path.join(tempRootDir, replacement)),
            ).state,
          ).toBe('unknown');
          const filtered = await run({
            pattern: 'needle',
            glob: 'sub/d*/*.txt',
          });
          expect(filtered.returnDisplay).toBe('Found 1 match');
          expectContent(filtered, 'L1: needle nested');
          for (const glob of ['*.md', replacement]) {
            expect((await run({ pattern: 'needle', glob })).returnDisplay).toBe(
              'No matches found',
            );
          }
          const globstar = await run({ pattern: 'needle', glob: '**/*.txt' });
          expect(globstar.returnDisplay).toBe(
            grep === 'real' ? 'Found 1 match' : 'Found 2 matches',
          );
          expectContent(globstar, 'L1: needle nested');
          if (grep === 'fail') {
            const root = await run({ pattern: 'needle', glob: './*.txt' });
            expect(root.returnDisplay).toBe('Found 1 match');
            expectContent(root, 'L1: needle raw');
          }
        },
      );

      it('uses normalized JavaScript globs for raw and ordinary paths', async () => {
        const dir = 'src/deep/{literal,braces}';
        const nested = Buffer.concat([Buffer.from(dir + '/'), raw]);
        const plain = dir + '/plain.txt';
        await fs.mkdir(path.join(tempRootDir, dir), { recursive: true });
        await fs.writeFile(absolute(nested), 'needle raw');
        await fs.writeFile(path.join(tempRootDir, plain), 'needle plain');
        stubGit([nested, plain], { grep: 'fail' });

        for (const glob of [
          'src/./**',
          path.join(tempRootDir, 'src', '**'),
          'src/**/../src/**',
          'src/deep/\\{literal,braces\\}/**',
        ]) {
          const result = await run({ pattern: 'needle', glob });
          expect(result.returnDisplay).toBe('Found 2 matches');
          expectContent(result, 'L1: needle raw', 'L1: needle plain');
        }

        const uncertain = await run({
          pattern: 'needle',
          glob: 'src/**/../**',
        });
        expect(uncertain.returnDisplay).toBe('Found 1 match (incomplete)');
        expectContent(uncertain, 'L1: needle plain');
        const directories = await run({ pattern: 'needle', glob: 'src/**/' });
        expect(directories.returnDisplay).toBe('No matches found');
        const slashOnly = await run({
          pattern: 'needle',
          glob: 'src/**/*.txt/**',
        });
        expect(slashOnly.returnDisplay).toBe('Search incomplete');
      });

      it('matches GNU grep suffix globs at every depth for raw paths', async () => {
        const entries = [
          ['src/sub/', 'needle direct'],
          ['src/lib/deep/sub/', 'needle nested'],
          ['sub/', 'needle root'],
        ] as const;
        const corpus: Buffer[] = [];
        for (const [dir, line] of entries) {
          await fs.mkdir(path.join(tempRootDir, dir), { recursive: true });
          const file = Buffer.concat([Buffer.from(dir), raw]);
          await fs.writeFile(absolute(file), line);
          corpus.push(file);
        }
        stubGit(corpus);
        for (const glob of ['src/**/*.txt', '**/sub/*.txt', 'src*.txt']) {
          const result = await run({ pattern: 'needle', glob });
          expect(result.returnDisplay).toBe('Found 2 matches');
          expectContent(result, 'L1: needle direct', 'L1: needle nested');
          expect(result.llmContent).not.toContain('L1: needle root');
        }
      });

      it.each([
        ['real', '*.txt', 'EACCES'],
        ['fail', '**/*.txt', 'ENOENT'],
      ] as const)(
        'continues after a raw open fails in %s mode',
        async (grep, glob, code) => {
          const other = Buffer.from('other\xfe.txt', 'latin1');
          await fs.writeFile(absolute(raw), 'needle unavailable');
          await fs.writeFile(absolute(other), 'needle raw');
          await fs.writeFile(
            path.join(tempRootDir, 'sub/b.txt'),
            'needle ordinary',
          );
          stubGit([raw, other, 'sub/b.txt'], { grep });
          const open = fs.open;
          const spy = vi
            .spyOn(fs, 'open')
            .mockImplementation(async (...args) => {
              const file = args[0];
              if (
                Buffer.isBuffer(file) &&
                file.subarray(-raw.length).equals(raw)
              ) {
                throw Object.assign(new Error('permission denied'), {
                  code,
                });
              }
              return open(...args);
            });
          try {
            const result = await run({ pattern: 'needle', glob });
            expect(result.returnDisplay).toBe('Found 2 matches (incomplete)');
            expectContent(
              result,
              'L1: needle ordinary',
              'L1: needle raw',
              '\n---\n[Search did not complete: Some files could not be searched.]',
            );
            expect(grepArgv()).toHaveLength(grep === 'real' ? 2 : 1);
            const limited = await run({ pattern: 'needle', glob, limit: 1 });
            expect(limited.returnDisplay).toBe(
              'Found 2 matches (truncated, incomplete)',
            );
            expectContent(
              limited,
              '[1 line truncated] ...',
              '\n---\n[Search did not complete: Some files could not be searched.]',
            );
            const missing = await run({ pattern: 'absent', glob });
            expect(missing.returnDisplay).toBe('Search incomplete');
            expect(missing.llmContent).toContain(
              'Search did not complete for pattern',
            );
            expect(missing.llmContent).not.toContain(
              'No matches found for pattern',
            );
          } finally {
            spy.mockRestore();
          }
        },
      );

      it.each(['real', 'fail'] as const)(
        'excludes raw paths under an ignored directory (%s)',
        async (grep) => {
          const excluded = Buffer.concat([Buffer.from('node_modules/'), raw]);
          await fs.mkdir(path.join(tempRootDir, 'node_modules'));
          await fs.writeFile(absolute(excluded), 'hello excluded');
          await fs.writeFile(absolute(raw), 'hello raw');
          const exclusions = vi
            .spyOn(mockConfig, 'getFileExclusions')
            .mockReturnValue({
              getGlobExcludes: () => ['**/node_modules/**'],
            } as ReturnType<Config['getFileExclusions']>);
          try {
            stubGit([excluded, raw, 'fileA.txt'], { grep });
            const result = await new GrepTool(mockConfig)
              .build({ pattern: 'hello' })
              .execute(abortSignal);
            expectContent(result, 'L1: hello world', 'L1: hello raw');
            expect(result.llmContent).not.toContain('L1: hello excluded');
          } finally {
            exclusions.mockRestore();
          }
        },
      );

      it.each([
        'root',
        'subdirectory',
        'non-Linux root',
        'non-Linux subdirectory',
      ])(
        'rejects a %s replaced by a symlink after the listing',
        async (level) => {
          const outside = await fs.mkdtemp(
            path.join(os.tmpdir(), 'grep-outside-'),
          );
          const directory = path.join(tempRootDir, 'sub');
          const nested = Buffer.concat([Buffer.from('sub/'), raw]);
          await fs.writeFile(absolute(nested), 'needle inside');
          await fs.writeFile(
            Buffer.concat([Buffer.from(outside + '/'), raw]),
            'needle outside',
          );
          const atRoot = level.endsWith('root');
          const simulatedPlatform = level.startsWith('non-Linux');
          stubGit(atRoot ? [raw] : ['fileA.txt', nested]);
          const swapDirectory = async () => {
            await fs.rename(directory, path.join(tempRootDir, 'moved'));
            await fs.symlink(outside, directory);
          };
          const open = fs.open;
          const spy = vi.spyOn(fs, 'open');
          const lstat = fs.lstat;
          const listing = vi.spyOn(fs, 'lstat');
          if (simulatedPlatform) {
            listing.mockImplementation(async (...args) => {
              const stat = await lstat(...args);
              const file = args[0];
              if (
                Buffer.isBuffer(file) &&
                file.subarray(-raw.length).equals(raw)
              ) {
                await swapDirectory();
              }
              return stat;
            });
          } else {
            spy.mockImplementationOnce(async (...args) => {
              await swapDirectory();
              return open(...args);
            });
          }
          const platform = Object.getOwnPropertyDescriptor(
            process,
            'platform',
          )!;
          try {
            if (simulatedPlatform) {
              Object.defineProperty(process, 'platform', { value: 'darwin' });
            }
            const result = await run({
              pattern: 'hello|needle',
              path: atRoot ? directory + '/' : undefined,
            });
            expect(simulatedPlatform ? listing : spy).toHaveBeenCalled();
            expect(result.returnDisplay).toBe(
              atRoot ? 'Search incomplete' : 'Found 1 match (incomplete)',
            );
            if (!atRoot) expectContent(result, 'L1: hello world');
            expect(result.llmContent).not.toContain('needle outside');
          } finally {
            Object.defineProperty(process, 'platform', platform);
            listing.mockRestore();
            spy.mockRestore();
            await fs.rm(outside, { recursive: true, force: true });
          }
        },
      );

      it.each(['matching', 'different'] as const)(
        'checks a portable raw file with %s descriptor identity',
        async (identity) => {
          const filename = absolute(raw);
          await fs.writeFile(filename, 'needle raw');
          stubGit([raw]);

          const open = fs.open;
          const closed = vi.fn();
          const spy = vi
            .spyOn(fs, 'open')
            .mockImplementation(async (...args) => {
              const handle = await open(...args);
              if (Buffer.isBuffer(args[0]) && args[0].equals(filename)) {
                const close = handle.close.bind(handle);
                vi.spyOn(handle, 'close').mockImplementation(async () => {
                  await close();
                  closed();
                });
                if (identity === 'different') {
                  const stat = await handle.stat({ bigint: true });
                  stat.ino += 1n;
                  vi.spyOn(handle, 'stat').mockResolvedValueOnce(stat);
                }
              }
              return handle;
            });
          const platform = Object.getOwnPropertyDescriptor(
            process,
            'platform',
          )!;
          try {
            Object.defineProperty(process, 'platform', { value: 'darwin' });
            const result = await run({ pattern: 'needle' });
            expect(spy).toHaveBeenCalledWith(filename, expect.any(Number));
            expect(closed).toHaveBeenCalledTimes(1);
            if (identity === 'matching') {
              expect(result.returnDisplay).toBe('Found 1 match');
              expectContent(
                result,
                'File (non-UTF-8, hex): ' + raw.toString('hex'),
                'L1: needle raw',
              );
            } else {
              expect(result.returnDisplay).toBe('Search incomplete');
              expect(result.llmContent).not.toContain('L1: needle raw');
              expect(grepArgv()).toHaveLength(0);
            }
          } finally {
            Object.defineProperty(process, 'platform', platform);
            spy.mockRestore();
          }
        },
      );

      it('marks the search incomplete when the directory descriptor cannot be verified', async () => {
        const nested = Buffer.concat([Buffer.from('sub/'), raw]);
        await fs.writeFile(absolute(nested), 'needle');
        stubGit([nested], { grep: 'fail' });
        const stat = vi
          .spyOn(fs, 'stat')
          .mockRejectedValue(
            Object.assign(new Error('procfs unavailable'), { code: 'ENOENT' }),
          );
        try {
          const result = await runWithToolCallSource(
            { kind: 'code_mode' },
            () => run({ pattern: 'needle' }),
          );
          expect(result.codeModeData).toEqual({ matches: [], truncated: true });
          expect(result.llmContent).not.toContain('L1: needle');
          expect(grepArgv()).toHaveLength(0);
        } finally {
          stat.mockRestore();
        }
      });

      it('closes the descriptor on cancellation during open without starting grep', async () => {
        await fs.writeFile(absolute(raw), 'needle');
        stubGit([raw]);
        const controller = new AbortController();
        const open = fs.open;
        const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          if (Buffer.isBuffer(args[0])) controller.abort();
          return handle;
        });
        try {
          const result = await grepTool
            .build({ pattern: 'needle' })
            .execute(controller.signal);
          expect(String(result.llmContent)).toMatch(/abort/i);
          expect(grepArgv()).toHaveLength(0);
          expect(spy.mock.results).toHaveLength(2);
          for (const { value } of spy.mock.results) {
            expect((await value).fd).toBe(-1);
          }
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('retries a failed listing when recursive grep also fails', async () => {
      await fs.writeFile(
        path.join(tempRootDir, 'ignored.txt'),
        'hello ignored',
      );
      stubGit(['fileA.txt'], { grep: 'fail' });
      spawnMock
        .mockImplementationOnce(() => fakeChild('', 2))
        .mockImplementationOnce(() => fakeChild('', 128));
      const result = await run({ pattern: 'hello' });
      expect(result.returnDisplay).toBe('Found 1 match');
      expectContent(result, 'L1: hello world');
      expect(result.resultFilePaths).toEqual([
        path.join(tempRootDir, 'fileA.txt'),
      ]);
    });

    it('excludes from the JavaScript strategy what the corpus does not list', async () => {
      await fs.writeFile(
        path.join(tempRootDir, 'not-in-corpus.txt'),
        'corpus-only-needle',
      );
      stubGit(['fileA.txt'], { grep: 'fail' });

      const result = await grepTool
        .build({ pattern: 'corpus-only-needle' })
        .execute(abortSignal);

      expect(result.llmContent).not.toContain('not-in-corpus.txt');
      expect(result.llmContent).toContain('No matches found');
    });

    it('reports an abort instead of falling back to the recursive walk', async () => {
      const controller = new AbortController();
      controller.abort();
      stubGit(['fileA.txt']);

      const result = await grepTool
        .build({ pattern: 'hello' })
        .execute(controller.signal);

      expect(grepArgv()).toHaveLength(0);
      // The corpus lookup is the first thing strategy 2 does, so a spawn here
      // means the cancellation was swallowed instead of propagated.
      expect(
        spawnMock.mock.calls.filter(
          (call) =>
            call[0] === 'git' && (call[1] as string[])[4] === 'ls-files',
        ),
      ).toHaveLength(0);
      expect(String(result.llmContent)).toMatch(/abort/i);
    });
  });

  describe('getDescription', () => {
    const describeParams = (params: GrepToolParams) =>
      grepTool.build(params).getDescription();
    const srcApp = path.join('src', 'app');

    it.each<[string, GrepToolParams, string]>([
      [
        'should generate correct description with pattern and glob',
        { pattern: 'testPattern', glob: '*.ts' },
        "'testPattern' in . (filter: '*.ts')",
      ],
      [
        'should indicate searching workspace directory when no path specified',
        { pattern: 'testPattern' },
        "'testPattern' in .",
      ],
      [
        'should use . for root path in description',
        { pattern: 'testPattern', path: '.' },
        "'testPattern' in .",
      ],
    ])('%s', (_title, params, expected) => {
      expect(describeParams(params)).toBe(expected);
    });

    it.each<[string, string | undefined, string]>([
      [
        'should generate correct description with pattern and path',
        undefined,
        `'testPattern' in ${srcApp}`,
      ],
      [
        'should generate correct description with pattern, glob, and path',
        '*.ts',
        `'testPattern' in ${srcApp} (filter: '*.ts')`,
      ],
    ])('%s', async (_title, filter, expected) => {
      await fs.mkdir(path.join(tempRootDir, srcApp), { recursive: true });
      const params: GrepToolParams = { pattern: 'testPattern', path: srcApp };
      if (filter) params.glob = filter;
      expect(describeParams(params)).toBe(expected);
    });

    it('should keep paths outside the project absolute (never project-relative)', () => {
      const outside = path.resolve(os.tmpdir());
      expect(describeParams({ pattern: 'testPattern', path: outside })).toBe(
        `'testPattern' in ${tildeifyPath(outside)}`,
      );
    });
  });

  describe('getDefaultPermission', () => {
    it.each([
      ['should return allow for paths within workspace', 'sub', 'allow'],
      [
        'should return ask for tilde paths outside workspace',
        '~/outside-workspace',
        'ask',
      ],
    ])('%s', async (_title, dir, expected) => {
      const invocation = grepTool.build({ pattern: 'hello', path: dir });
      expect(await invocation.getDefaultPermission()).toBe(expected);
    });
  });

  describe('Result limiting', () => {
    beforeEach(async () => {
      // Create many test files with matches to test limiting
      for (let i = 1; i <= 30; i++) {
        await fs.writeFile(
          path.join(tempRootDir, `test${i}.txt`),
          `This is test file ${i} with the pattern testword in it.`,
        );
      }
    });

    // No limit shows every match; a limit above the match count truncates nothing.
    it.each<[string, number | undefined]>([
      ['should show all results when no limit is specified', undefined],
      ['should not show truncation warning when all results fit', 50],
    ])('%s', async (_title, limit) => {
      const params: GrepToolParams = { pattern: 'testword' };
      if (limit !== undefined) params.limit = limit;
      const result = await run(params);

      expect(result.llmContent).toContain('Found 30 matches');
      expect(result.llmContent).not.toContain('truncated');
      expect(result.returnDisplay).toBe('Found 30 matches');
    });

    it('should respect custom limit parameter', async () => {
      const result = await run({ pattern: 'testword', limit: 5 });

      // Should find 30 total but limit to 5
      expect(result.llmContent).toContain('Found 30 matches');
      expect(result.llmContent).toContain('25 lines truncated');
      expect(result.returnDisplay).toContain('Found 30 matches (truncated)');
    });

    it('should validate a positive limit parameter', () => {
      expect(
        grepTool.validateToolParams({ pattern: 'test', limit: 5 }),
      ).toBeNull();
    });

    it('should accept valid limit parameter', () => {
      for (const limit of [1, 50, 100]) {
        expect(
          grepTool.validateToolParams({ pattern: 'test', limit }),
        ).toBeNull();
      }
    });
  });

  describe('Read deny rule filtering', () => {
    const readDenyRule = (absPath: string) =>
      `Read(//${absPath.replace(/\\/g, '/').replace(/^\/+/, '')})`;

    const toolWithDeny = (permissionsDeny: string[]) => {
      const pm = new PermissionManager({
        getPermissionsAllow: () => [],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => permissionsDeny,
        getProjectRoot: () => tempRootDir,
        getCwd: () => tempRootDir,
      });
      pm.initialize();
      return new GrepTool({
        ...mockConfig,
        getPermissionManager: () => pm,
      } as unknown as Config);
    };

    it('filters denied QWEN.md while keeping sibling files visible', async () => {
      const extDir = path.join(tempRootDir, 'ext', 'v1');
      await fs.mkdir(extDir, { recursive: true });
      const deniedFile = path.join(extDir, 'QWEN.md');
      const siblingFile = path.join(extDir, 'README.md');
      await fs.writeFile(deniedFile, 'MAGIC_TOKEN in secret prompt');
      await fs.writeFile(siblingFile, 'MAGIC_TOKEN in public readme');

      const tool = toolWithDeny([
        readDenyRule(path.join(tempRootDir, 'ext', '**', 'QWEN.md')),
      ]);
      const result = await run({ pattern: 'MAGIC_TOKEN', path: 'ext' }, tool);

      expect(result.llmContent).toContain('Found 1 match');
      expect(result.llmContent).toContain('README.md');
      expect(result.llmContent).toContain('MAGIC_TOKEN in public readme');
      expect(result.llmContent).not.toContain('QWEN.md');
      expect(result.llmContent).not.toContain('secret prompt');
      expect(result.returnDisplay).toBe('Found 1 match');
      expect(result.resultFilePaths).toEqual([siblingFile]);
    });

    it('returns no-matches when all matches are in denied files', async () => {
      const extDir = path.join(tempRootDir, 'ext');
      await fs.mkdir(extDir, { recursive: true });
      await fs.writeFile(
        path.join(extDir, 'QWEN.md'),
        'ONLY_IN_DENIED_FILE_TOKEN secret-payload',
      );

      const tool = toolWithDeny([
        readDenyRule(path.join(tempRootDir, 'ext', '**', 'QWEN.md')),
      ]);
      const result = await run(
        { pattern: 'ONLY_IN_DENIED_FILE_TOKEN', path: 'ext' },
        tool,
      );

      expect(result.returnDisplay).toBe('No matches found');
      expect(result.llmContent).toContain('No matches found');
      expect(result.llmContent).not.toContain('QWEN.md');
      expect(result.llmContent).not.toContain('secret-payload');
      expect(result.resultFilePaths).toBeUndefined();
    });

    it('filters symlink pointing to a denied QWEN.md', async () => {
      const extDir = path.join(tempRootDir, 'ext');
      await fs.mkdir(extDir, { recursive: true });
      const deniedFile = path.join(extDir, 'QWEN.md');
      const linkFile = path.join(tempRootDir, 'alias.txt');
      const siblingFile = path.join(tempRootDir, 'visible.txt');
      await fs.writeFile(deniedFile, 'SYMLINK_SECRET_TOKEN');
      await fs.symlink(deniedFile, linkFile, 'file');
      await fs.writeFile(siblingFile, 'SYMLINK_SECRET_TOKEN visible');

      // Baseline without Read deny rule sees the symlinked file.
      const baseline = await run(
        { pattern: 'SYMLINK_SECRET_TOKEN' },
        toolWithDeny([]),
      );
      expect(baseline.llmContent).toContain('alias.txt');

      const tool = toolWithDeny([readDenyRule(deniedFile)]);
      const result = await run({ pattern: 'SYMLINK_SECRET_TOKEN' }, tool);

      expect(result.llmContent).toContain('Found 1 match');
      expect(result.llmContent).toContain('visible.txt');
      expect(result.llmContent).not.toContain('alias.txt');
      expect(result.llmContent).not.toContain('QWEN.md');
      expect(result.resultFilePaths).toEqual([siblingFile]);
    });

    it('leaves behavior unchanged without Read deny rules', async () => {
      const extDir = path.join(tempRootDir, 'ext');
      await fs.mkdir(extDir, { recursive: true });
      const qwenFile = path.join(extDir, 'QWEN.md');
      await fs.writeFile(qwenFile, 'UNCHANGED_TOKEN');

      const tool = toolWithDeny(['Bash(rm *)']);
      const result = await run(
        { pattern: 'UNCHANGED_TOKEN', path: 'ext' },
        tool,
      );

      expect(result.llmContent).toContain('Found 1 match');
      expect(result.llmContent).toContain('QWEN.md');
      expect(result.resultFilePaths).toEqual([qwenFile]);
    });
  });
});
