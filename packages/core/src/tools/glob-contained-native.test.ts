/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Config } from '../config/config.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  type SessionScannerSpawn,
} from '../services/session-scanner.js';
import {
  acquireSessionScannerWorkerMode,
  getSessionScannerWorkerStatsForTesting,
  resetSessionScannerWorkersForTesting,
  type SessionScannerWorkerStats,
} from '../services/session-scanner-worker.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import type { FileFilteringOptions } from '../utils/file-filtering-options.js';
import {
  resetContainedGlobNativeForTesting,
  searchGlobDirectoryContainedNative,
  setContainedGlobNativeHookForTesting,
  setContainedGlobSpawnForTesting,
  type ContainedGlobNativeEvent,
} from './glob-contained-native.js';
import {
  searchGlobDirectory,
  type GlobDirectorySearch,
} from './glob-search.js';
import { GlobTool, setGlobSearchWorkerFactoryForTesting } from './glob.js';
import { ToolErrorType } from './tool-error.js';

const globWorkerAssets = vi.hoisted(() => ({ directory: '' }));
vi.mock('../utils/bundlePaths.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/bundlePaths.js')>();
  return {
    ...actual,
    resolveBundleDir: (importMetaUrl: string) =>
      globWorkerAssets.directory && importMetaUrl.endsWith('/glob.ts')
        ? globWorkerAssets.directory
        : actual.resolveBundleDir(importMetaUrl),
  };
});

const binary = resolveSessionScanner();

const DEFAULT_FILTERING: FileFilteringOptions = {
  respectGitIgnore: true,
  respectQwenIgnore: true,
};

function getWorkerStats(
  binaryPath: string,
): SessionScannerWorkerStats | undefined {
  const stats = getSessionScannerWorkerStatsForTesting(binaryPath);
  return Array.isArray(stats)
    ? undefined
    : (stats as SessionScannerWorkerStats | undefined);
}

describe.skipIf(!binary)('searchGlobDirectoryContainedNative', () => {
  let tmpDir: string;
  let sessionDir: string;
  let outsideDir: string;
  let releaseWorkerMode: (() => void) | undefined;

  const put = async (base: string, rel: string, content = 'x') => {
    const full = path.join(base, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
    return full;
  };

  const sortedPaths = (entries: ReadonlyArray<{ fullpath(): string }>) =>
    entries.map((entry) => entry.fullpath()).sort();

  const makeSearch = (
    overrides: Partial<GlobDirectorySearch> = {},
  ): GlobDirectorySearch => ({
    searchDir: sessionDir,
    pattern: '**/*',
    entryLimit: 1000,
    projectRoot: sessionDir,
    fileFilteringOptions: DEFAULT_FILTERING,
    containmentRoot: sessionDir,
    ...overrides,
  });

  const makeConfig = (
    rootDir: string,
    filtering: FileFilteringOptions = DEFAULT_FILTERING,
  ): Config =>
    ({
      getTargetDir: () => rootDir,
      getTruncateToolOutputLines: () => 1000,
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getFileService: () =>
        new FileDiscoveryService(rootDir, filtering.customIgnoreFiles),
      getFileFilteringOptions: () => filtering,
    }) as unknown as Config;

  beforeAll(async () => {
    globWorkerAssets.directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'glob-contained-worker-asset-'),
    );
    const { build } = await import('esbuild');
    await build({
      entryPoints: [path.join(import.meta.dirname, 'glob-search-worker.ts')],
      outfile: path.join(globWorkerAssets.directory, 'glob-search-worker.js'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
    });
  }, 30_000);

  afterAll(async () => {
    if (globWorkerAssets.directory) {
      await fs.rm(globWorkerAssets.directory, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    setGlobSearchWorkerFactoryForTesting(undefined);
    resetContainedGlobNativeForTesting();
    resetSessionScannerCacheForTesting();
    await resetSessionScannerWorkersForTesting();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glob-contained-native-'));
    sessionDir = path.join(tmpDir, 'session');
    outsideDir = path.join(tmpDir, 'outside');
    await fs.mkdir(path.join(sessionDir, '.git', 'info'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    releaseWorkerMode?.();
    releaseWorkerMode = undefined;
    setGlobSearchWorkerFactoryForTesting(undefined);
    vi.unstubAllEnvs();
    resetContainedGlobNativeForTesting();
    resetSessionScannerCacheForTesting();
    await resetSessionScannerWorkersForTesting();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('enforces containment invariants, preserves outward symlinks, and matches JS parity', async () => {
    const insideFile = await put(sessionDir, 'src/index.ts', 'inside');
    const outsideFile = await put(outsideDir, 'secret.txt', 'secret');
    const oldTargetTime = new Date('2020-01-01T00:00:00.000Z');
    await fs.utimes(outsideFile, oldTargetTime, oldTargetTime);

    const peekDirLink = path.join(sessionDir, 'peek');
    const venvPythonLink = path.join(sessionDir, 'venv_python');
    const loopLink = path.join(sessionDir, 'loop_self');
    await fs.symlink(outsideDir, peekDirLink, 'dir');
    await fs.symlink(outsideFile, venvPythonLink, 'file');
    await fs.symlink(sessionDir, loopLink, 'dir');

    const events: ContainedGlobNativeEvent[] = [];
    setContainedGlobNativeHookForTesting((e) => events.push(e));
    const fds = new FileDiscoveryService(sessionDir);
    const signal = new AbortController().signal;

    // 1. `**/*` lists regular files and symlinks (including outward symlinks),
    //    never descends into directory symlinks, and carries lstat mtimeMs.
    const nativeAll = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: '**/*' }),
      fds,
      signal,
      5_000,
    );
    const jsAll = await searchGlobDirectory(
      makeSearch({ pattern: '**/*' }),
      fds,
      signal,
    );
    expect(nativeAll).not.toBeNull();
    expect(events[0]?.mode).toBe('oneshot');
    expect(sortedPaths(nativeAll!.entries)).toEqual(sortedPaths(jsAll.entries));
    expect(sortedPaths(nativeAll!.entries)).toContain(insideFile);
    expect(sortedPaths(nativeAll!.entries)).toContain(peekDirLink);
    expect(sortedPaths(nativeAll!.entries)).toContain(venvPythonLink);
    expect(sortedPaths(nativeAll!.entries)).not.toContain(
      path.join(peekDirLink, 'secret.txt'),
    );

    const linkEntry = nativeAll!.entries.find(
      (e) => e.fullpath() === venvPythonLink,
    );
    expect(linkEntry?.mtimeMs).toBeTypeOf('number');
    // mtimeMs must come from lstat on the symlink itself, not the old target.
    expect(linkEntry!.mtimeMs!).toBeGreaterThan(oldTargetTime.getTime() + 1000);

    // 2. Outward symlink literal prefix (`peek/**/*`) returns empty on native
    //    without leaking outside entries.
    const nativePeek = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: 'peek/**/*' }),
      fds,
      signal,
      5_000,
    );
    expect(nativePeek).not.toBeNull();
    expect(nativePeek!.entries).toEqual([]);

    // 3. Direct searchDir outside containmentRoot (including sibling prefix
    //    collision `/session-2`) short-circuits empty with zero leaks.
    const siblingPrefix = path.join(tmpDir, 'session-2');
    await put(siblingPrefix, 'leak.ts', 'leak');
    for (const escapedDir of [outsideDir, siblingPrefix, peekDirLink]) {
      const escaped = await searchGlobDirectoryContainedNative(
        makeSearch({ searchDir: escapedDir, pattern: '**/*' }),
        fds,
        signal,
        5_000,
      );
      expect(escaped).toEqual({ entries: [], hitLimit: false });
    }
  });

  it('matches JS FileDiscoveryService across nested .gitignore, negations, customIgnoreFiles, and unsafe bracket rules', async () => {
    await put(
      sessionDir,
      '.gitignore',
      [
        'node_modules',
        'dist/',
        '.qwen/*',
        '!.qwen/skills/',
        '!.qwen/skills/**',
        '.qwen/skills/auto-skill-*/',
        '**/.gemini/',
        '!/.gemini/',
        'build/',
        '[!a]bracketdir/',
        '*.log',
        '!keep.log',
      ].join('\n'),
    );
    await put(sessionDir, '.qwenignore', 'qwen_secret/\n');
    await put(sessionDir, '.customignore', 'custom_secret/\n');
    await put(sessionDir, 'packages/a/.gitignore', '!build/\n');

    await put(sessionDir, 'node_modules/pkg/index.js', 'nm');
    await put(sessionDir, 'dist/app.js', 'dist');
    await put(sessionDir, 'qwen_secret/token.txt', 'qs');
    await put(sessionDir, 'custom_secret/key.txt', 'cs');
    await put(sessionDir, '.qwen/tmp/scratch.txt', 'tmp');
    await put(sessionDir, '.qwen/skills/good/SKILL.md', 'good');
    await put(sessionDir, '.qwen/skills/auto-skill-1/SKILL.md', 'auto');
    await put(sessionDir, '.gemini/config.yaml', 'root-gemini');
    await put(sessionDir, 'sub/.gemini/nested.yaml', 'nested-gemini');
    await put(sessionDir, 'build/root.ts', 'root-build');
    await put(sessionDir, 'packages/a/build/keep.ts', 'nested-unignored');
    await put(sessionDir, 'bbracketdir/in.ts', 'bracket-b');
    await put(sessionDir, '!bracketdir/in.ts', 'bracket-bang');
    await put(sessionDir, 'skip.log', 'skip-log');
    await put(sessionDir, 'keep.log', 'keep-log');
    await put(sessionDir, 'src/main.ts', 'main');

    const filtering: FileFilteringOptions = {
      respectGitIgnore: true,
      respectQwenIgnore: true,
      customIgnoreFiles: ['.customignore'],
    };
    const fds = new FileDiscoveryService(sessionDir, ['.customignore']);
    const signal = new AbortController().signal;

    for (const pattern of ['**/*', '**/*.ts', '*.log', '.qwen/**/*']) {
      const search = makeSearch({ pattern, fileFilteringOptions: filtering });
      const nativeRes = await searchGlobDirectoryContainedNative(
        search,
        fds,
        signal,
        5_000,
      );
      const jsRes = await searchGlobDirectory(search, fds, signal);
      expect(nativeRes).not.toBeNull();
      expect(sortedPaths(nativeRes!.entries)).toEqual(
        sortedPaths(jsRes.entries),
      );
    }

    // Ancestor directory already ignored short-circuits cleanly.
    const underIgnored = await searchGlobDirectoryContainedNative(
      makeSearch({
        searchDir: path.join(sessionDir, 'dist'),
        pattern: '**/*',
        fileFilteringOptions: filtering,
      }),
      fds,
      signal,
      5_000,
    );
    expect(underIgnored).toEqual({ entries: [], hitLimit: false });
  });

  it('enforces exact entryLimit (N vs N+1) and reuses persistent worker with spawnCount === 1', async () => {
    for (let i = 1; i <= 5; i++) {
      await put(sessionDir, `f${i}.ts`, `c${i}`);
    }

    releaseWorkerMode = acquireSessionScannerWorkerMode();
    const events: ContainedGlobNativeEvent[] = [];
    setContainedGlobNativeHookForTesting((e) => events.push(e));

    const fds = new FileDiscoveryService(sessionDir);
    const signal = new AbortController().signal;

    const exact = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: '*.ts', entryLimit: 5 }),
      fds,
      signal,
      5_000,
    );
    expect(exact).not.toBeNull();
    expect(exact!.entries).toHaveLength(5);
    expect(exact!.hitLimit).toBe(false);
    expect(events[0]?.mode).toBe('worker');

    await put(sessionDir, 'f6.ts', 'c6');
    const over = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: '*.ts', entryLimit: 5 }),
      fds,
      signal,
      5_000,
    );
    expect(over).not.toBeNull();
    expect(over!.entries).toHaveLength(5);
    expect(over!.hitLimit).toBe(true);
    expect(events[1]?.mode).toBe('worker');

    const stats = getWorkerStats(binary!);
    expect(stats?.alive).toBe(true);
    expect(stats?.spawnCount).toBe(1);
    expect(stats?.capabilities).toContain('walk-contained');

    // Regression: when the persistent worker finishes streaming a large burst
    // into PassThrough, hitting entryLimit after a 4ms drain yield (which
    // pauses stdout) must still resume/drain and close promptly without timing out.
    const burstDir = path.join(tmpDir, 'worker-burst');
    await fs.mkdir(burstDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 120 }, (_, i) =>
        put(burstDir, `sub${i % 8}/item-${i}.ts`, 'x'),
      ),
    );
    const slowFds = new FileDiscoveryService(burstDir);
    const origFilter = slowFds.filterFiles.bind(slowFds);
    vi.spyOn(slowFds, 'filterFiles').mockImplementation((paths, opts) => {
      const end = performance.now() + 0.4;
      while (performance.now() < end) {
        // Force a 4ms drain yield so stdout transitions to paused mid-stream.
      }
      return origFilter(paths, opts);
    });
    const burst = await searchGlobDirectoryContainedNative(
      makeSearch({
        searchDir: burstDir,
        projectRoot: burstDir,
        containmentRoot: burstDir,
        pattern: '**/*.ts',
        entryLimit: 25,
      }),
      slowFds,
      signal,
      2_000,
    );
    expect(burst).not.toBeNull();
    expect(burst!.entries).toHaveLength(25);
    expect(burst!.hitLimit).toBe(true);
  });

  it('enforces executionTimeoutMs and AbortSignal strictly without masking via JS fallback', async () => {
    await put(sessionDir, 'safe.ts', 'safe');

    let killCount = 0;
    const hangingSpawn = (() => {
      const child = new EventEmitter() as EventEmitter & {
        stdin: null;
        stdout: PassThrough;
        stderr: PassThrough;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        kill: (sig?: NodeJS.Signals | number) => boolean;
        unref: () => void;
      };
      child.stdin = null;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = (sig) => {
        killCount += 1;
        child.signalCode = typeof sig === 'string' ? sig : 'SIGKILL';
        setImmediate(() => child.emit('close', null, child.signalCode));
        return true;
      };
      child.unref = () => {};
      return child;
    }) as unknown as SessionScannerSpawn;

    setContainedGlobSpawnForTesting(hangingSpawn);
    const tool = new GlobTool(makeConfig(sessionDir), {
      containmentRoot: sessionDir,
      executionTimeoutMs: 250,
    });

    // 1. Timeout must surface as GLOB_EXECUTION_ERROR with the exact message
    //    and must never fall back to JS to return safe.ts.
    const timedOut = await tool
      .build({ pattern: 'safe.ts' })
      .execute(new AbortController().signal);
    expect(timedOut.error?.type).toBe(ToolErrorType.GLOB_EXECUTION_ERROR);
    expect(timedOut.llmContent).toContain('Glob search exceeded 0.25 seconds.');
    expect(killCount).toBeGreaterThanOrEqual(1);

    // 2. AbortSignal cancellation must reject with signal.reason immediately.
    const ac = new AbortController();
    const cancelTimer = setTimeout(
      () => ac.abort(new Error('native cancel reason')),
      80,
    );
    try {
      const longTool = new GlobTool(makeConfig(sessionDir), {
        containmentRoot: sessionDir,
        executionTimeoutMs: 5_000,
      });
      const aborted = await longTool
        .build({ pattern: 'safe.ts' })
        .execute(ac.signal);
      expect(aborted.error?.type).toBe(ToolErrorType.GLOB_EXECUTION_ERROR);
      expect(aborted.llmContent).toContain('native cancel reason');
    } finally {
      clearTimeout(cancelTimer);
    }

    // 3. Restoring real spawn immediately permits subsequent searches.
    setContainedGlobSpawnForTesting(undefined);
    const recovered = await tool
      .build({ pattern: 'safe.ts' })
      .execute(new AbortController().signal);
    expect(recovered.error).toBeUndefined();
    expect(recovered.collectedFilePaths).toEqual([
      path.join(sessionDir, 'safe.ts'),
    ]);
  });

  it('decodes multi-byte UTF-8 paths split across stdout chunk boundaries intact', async () => {
    const cjkRel = '目录/测试文件🚀.ts';
    const specialRel = '[id]/测试🚀.ts';
    const lineBytes = Buffer.from(
      `${cjkRel}\t1700000000000\n${JSON.stringify([specialRel, 1700000000500])}\n{"version":1,"kind":"done","truncated":false,"emitted":2}\n`,
      'utf8',
    );
    // Split directly inside a 3-byte UTF-8 character (`目`).
    const splitIdx = lineBytes.indexOf(Buffer.from('目', 'utf8')) + 1;

    setContainedGlobSpawnForTesting((() => {
      const child = new EventEmitter() as EventEmitter & {
        stdin: null;
        stdout: PassThrough;
        stderr: PassThrough;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        kill: () => boolean;
        unref: () => void;
      };
      child.stdin = null;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = () => true;
      child.unref = () => {};
      setImmediate(() => {
        child.stdout.write(lineBytes.subarray(0, splitIdx));
        setImmediate(() => {
          child.stdout.end(lineBytes.subarray(splitIdx));
          child.exitCode = 0;
          child.emit('close', 0, null);
        });
      });
      return child;
    }) as unknown as SessionScannerSpawn);

    const res = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: '**/*.ts' }),
      new FileDiscoveryService(sessionDir),
      new AbortController().signal,
      5_000,
    );
    expect(res).not.toBeNull();
    expect(sortedPaths(res!.entries)).toEqual(
      [path.join(sessionDir, cjkRel), path.join(sessionDir, specialRel)].sort(),
    );
  });

  it('transparently falls back to JS and caches legacy binaries lacking walk-contained', async () => {
    if (process.platform === 'win32') return;
    await put(sessionDir, 'src/hello.ts', 'hello');

    const legacyBin = path.join(tmpDir, 'legacy-scanner');
    const callsLog = path.join(tmpDir, 'legacy-calls.log');
    await fs.writeFile(
      legacyBin,
      [
        `#!${process.execPath}`,
        `const fs = require('node:fs');`,
        `fs.appendFileSync(${JSON.stringify(callsLog)}, process.argv.slice(2).join(' ') + '\\n');`,
        `process.stderr.write('unknown subcommand: walk-contained\\n');`,
        `process.exit(2);`,
      ].join('\n'),
      { mode: 0o755 },
    );
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', legacyBin);
    resetSessionScannerCacheForTesting();

    const fds = new FileDiscoveryService(sessionDir);
    const signal = new AbortController().signal;

    // First call probes legacy binary, gets exitCode 2, caches unsupported, returns null.
    const first = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: '**/*.ts' }),
      fds,
      signal,
      5_000,
    );
    expect(first).toBeNull();

    // Second call skips spawning legacy binary completely.
    const second = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: '**/*.ts' }),
      fds,
      signal,
      5_000,
    );
    expect(second).toBeNull();

    const callLines = (await fs.readFile(callsLog, 'utf8')).trim().split('\n');
    expect(callLines).toHaveLength(1);

    // End-to-end GlobTool seamlessly falls back to JS and returns the match.
    const tool = new GlobTool(makeConfig(sessionDir), {
      containmentRoot: sessionDir,
      executionTimeoutMs: 5_000,
    });
    const result = await tool
      .build({ pattern: '**/*.ts' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.collectedFilePaths).toEqual([
      path.join(sessionDir, 'src/hello.ts'),
    ]);
  });

  it('falls back to JS for inward symlink literal prefixes and climbing patterns with full parity', async () => {
    const insideSubFile = await put(sessionDir, 'real_sub/target.ts', 'sub');
    await fs.symlink(
      path.join(sessionDir, 'real_sub'),
      path.join(sessionDir, 'inlink'),
      'dir',
    );

    const events: ContainedGlobNativeEvent[] = [];
    setContainedGlobNativeHookForTesting((e) => events.push(e));
    const tool = new GlobTool(makeConfig(sessionDir), {
      containmentRoot: sessionDir,
      executionTimeoutMs: 5_000,
    });

    // Inward symlink literal prefix must fall back so JS enters `inlink/`.
    const res = await tool
      .build({ pattern: 'inlink/*.ts' })
      .execute(new AbortController().signal);
    expect(res.error).toBeUndefined();
    expect(res.collectedFilePaths).toEqual([
      path.join(sessionDir, 'inlink/target.ts'),
    ]);
    expect(events.some((e) => e.mode === 'fallback')).toBe(true);
    expect(await fs.realpath(res.collectedFilePaths![0])).toBe(
      await fs.realpath(insideSubFile),
    );
  });

  it('falls back to JS when containmentRoot is omitted and searchDir is itself a symlink', async () => {
    await put(sessionDir, 'realdir/nested.ts', 'nested');
    const symlinkSearchDir = path.join(sessionDir, 'inlink-search');
    await fs.symlink(path.join(sessionDir, 'realdir'), symlinkSearchDir);

    const events: ContainedGlobNativeEvent[] = [];
    setContainedGlobNativeHookForTesting((e) => events.push(e));

    const opts = makeSearch({
      searchDir: symlinkSearchDir,
      projectRoot: sessionDir,
      containmentRoot: undefined,
      pattern: '**/*.ts',
    });
    const fileService = new FileDiscoveryService(sessionDir);
    const nativeRes = await searchGlobDirectoryContainedNative(
      opts,
      fileService,
      new AbortController().signal,
      5_000,
    );
    expect(nativeRes).toBeNull();
    expect(events.at(-1)).toEqual({
      mode: 'fallback',
      reason: 'plan_ineligible',
    });

    const jsRes = await searchGlobDirectory(
      opts,
      fileService,
      new AbortController().signal,
    );
    expect(jsRes.entries).toEqual([]);
  });

  it('falls back to JS when an uncontained searchDir has a symlinked ancestor, keeping ignore filtering lexical', async () => {
    await put(sessionDir, '.gitignore', 'ignored.ts\n');
    await put(outsideDir, 'sub/keep.ts', 'keep');
    await put(outsideDir, 'sub/ignored.ts', 'ignored');
    const ancestorLink = path.join(sessionDir, 'ancestor-link');
    await fs.symlink(outsideDir, ancestorLink, 'dir');

    const events: ContainedGlobNativeEvent[] = [];
    setContainedGlobNativeHookForTesting((e) => events.push(e));

    const opts = makeSearch({
      searchDir: path.join(ancestorLink, 'sub'),
      projectRoot: sessionDir,
      containmentRoot: undefined,
      pattern: '**/*.ts',
    });
    const fileService = new FileDiscoveryService(sessionDir);
    const signal = new AbortController().signal;

    const nativeRes = await searchGlobDirectoryContainedNative(
      opts,
      fileService,
      signal,
      5_000,
    );
    expect(nativeRes).toBeNull();
    expect(events.at(-1)).toEqual({
      mode: 'fallback',
      reason: 'plan_ineligible',
    });

    const jsRes = await searchGlobDirectory(opts, fileService, signal);
    expect(jsRes.entries.map((entry) => entry.fullpath())).toEqual([
      path.join(ancestorLink, 'sub', 'keep.ts'),
    ]);
  });

  it('matches JS parity for wildcard and post-globstar patterns traversing symlinked directories', async () => {
    await put(sessionDir, 'real/index.ts', 'idx');
    await put(sessionDir, 'real/sub/deep.ts', 'deep');
    await put(sessionDir, 'top/keep.ts', 'keep');
    await put(sessionDir, 'a/real2/x.ts', 'x');
    await put(sessionDir, 'other/b.ts', 'b');
    await put(sessionDir, 'uni-real/index.ts', 'u');
    await put(sessionDir, 'uni-other/b.ts', 'ub');
    await put(outsideDir, 'secret.txt', 'secret');
    await fs.symlink(
      path.join(sessionDir, 'uni-real'),
      path.join(sessionDir, 'Σdir'),
    );
    await fs.symlink(
      path.join(sessionDir, 'uni-real'),
      path.join(sessionDir, 'ſdir'),
    );
    await fs.symlink(
      path.join(sessionDir, 'uni-other'),
      path.join(sessionDir, 'μdir'),
    );
    // Only case-sensitive volumes can hold both spellings of each pair.
    if (!existsSync(path.join(sessionDir, 'µdir'))) {
      await put(sessionDir, 'µdir/a.ts', 'm');
    }
    await fs.symlink(
      path.join(sessionDir, 'real'),
      path.join(sessionDir, 'inlink'),
    );
    await fs.symlink(
      path.join(sessionDir, 'real'),
      path.join(sessionDir, 'a', 'inlink2'),
    );
    await fs.symlink(
      path.join(sessionDir, 'other'),
      path.join(sessionDir, 'SRC'),
    );
    if (!existsSync(path.join(sessionDir, 'src'))) {
      await put(sessionDir, 'src/a.ts', 'a');
    }
    await fs.symlink(sessionDir, path.join(sessionDir, 'loop_self'));
    await fs.symlink(outsideDir, path.join(sessionDir, 'peek'));

    const fileService = new FileDiscoveryService(sessionDir);
    const signal = new AbortController().signal;

    const containedPatterns = [
      '*/*.ts',
      '*/*/*.ts',
      '**/inlink/*.ts',
      '**/inlink/**',
      '*/inlink/*.ts',
      '**/loop_self/*.ts',
      '**/inlink/index.ts',
      'a/**/*.ts',
      'a/**/index.ts',
      'a/**/*',
      '{a,top}/**/*.ts',
      '**/**/*.ts',
      'INLINK/*.ts',
      'Inlink/**',
      'INLINK/index.ts',
      'a/INLINK2/*.ts',
      '{INLINK,top}/*.ts',
      'src/*.ts',
      'src/**',
      'SRC/*.ts',
      'ςdir/*.ts',
      'ςdir/**',
      'sdir/*.ts',
      'Sdir/*.ts',
      'μdir/*.ts',
      'Μdir/*.ts',
      '{ςdir,top}/*.ts',
    ];
    for (const pattern of containedPatterns) {
      const tool = new GlobTool(makeConfig(sessionDir), {
        containmentRoot: sessionDir,
        executionTimeoutMs: 5_000,
      });
      const res = await tool.build({ pattern }).execute(signal);
      expect(res.error, `contained ${pattern}`).toBeUndefined();
      const jsRes = await searchGlobDirectory(
        makeSearch({ pattern }),
        fileService,
        signal,
      );
      expect(
        (res.collectedFilePaths ?? []).slice().sort(),
        `contained ${pattern}`,
      ).toEqual(sortedPaths(jsRes.entries));
    }

    // Uncontained non-globstar directory segments can also traverse outward symlinks.
    for (const pattern of [
      '*/*.ts',
      '**/inlink/*.ts',
      '**/peek/*.txt',
      'a/**/*.ts',
      'a/**/index.ts',
      'inlink/*.ts',
      'a/inlink2/*.ts',
      'peek/**',
      'INLINK/*.ts',
      'src/**',
      'ςdir/*.ts',
      'sdir/*.ts',
      'μdir/*.ts',
    ]) {
      const tool = new GlobTool(makeConfig(sessionDir), {
        executionTimeoutMs: 5_000,
      });
      const res = await tool.build({ pattern }).execute(signal);
      expect(res.error, `uncontained ${pattern}`).toBeUndefined();
      const jsRes = await searchGlobDirectory(
        makeSearch({ containmentRoot: undefined, pattern }),
        fileService,
        signal,
      );
      expect(
        (res.collectedFilePaths ?? []).slice().sort(),
        `uncontained ${pattern}`,
      ).toEqual(sortedPaths(jsRes.entries));
    }

    // Pure `**/*.ts` keeps the native fast path even when inward dir symlinks exist.
    const events: ContainedGlobNativeEvent[] = [];
    setContainedGlobNativeHookForTesting((e) => events.push(e));
    const fastRes = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: '**/*.ts' }),
      fileService,
      signal,
      5_000,
    );
    expect(fastRes).not.toBeNull();
    expect(events.at(-1)?.mode).toBe('oneshot');

    // A trailing prefix globstar (`a/**`) also stays native: `glob` does not
    // descend into symlinked dirs for it, while `a/**/*.ts` above must fall back.
    const trailingGlobstar = await searchGlobDirectoryContainedNative(
      makeSearch({ pattern: 'a/**' }),
      fileService,
      signal,
      5_000,
    );
    expect(trailingGlobstar).not.toBeNull();
    expect(events.at(-1)?.mode).toBe('oneshot');
  });

  it('rejects via remainingTimeoutMs guard when native fallback exhausts executionTimeoutMs', async () => {
    await put(sessionDir, 'a.ts', 'a');
    const workerFactory = vi.fn(() => {
      throw new Error('worker must not be constructed after deadline expiry');
    });
    setGlobSearchWorkerFactoryForTesting(workerFactory as never);

    // Synchronously burn past the 20ms timeout inside spawnImpl before throwing,
    // so searchGlobDirectoryContainedNative returns null (fallback) right after
    // deadline expiry and glob.ts must reject via remainingTimeoutMs <= 0.
    setContainedGlobSpawnForTesting((() => {
      const end = Date.now() + 30;
      while (Date.now() < end) {
        // Intentional short spin to expire the 20ms budget before returning null.
      }
      throw new Error('simulated spawn failure after deadline');
    }) as Parameters<typeof setContainedGlobSpawnForTesting>[0]);

    const tool = new GlobTool(makeConfig(sessionDir), {
      containmentRoot: sessionDir,
      executionTimeoutMs: 20,
    });
    const res = await tool
      .build({ pattern: '**/*.ts' })
      .execute(new AbortController().signal);
    expect(res.error?.type).toBe(ToolErrorType.GLOB_EXECUTION_ERROR);
    expect(res.llmContent).toContain('Glob search exceeded 0.02 seconds.');
    expect(workerFactory).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'skips unreadable 0o000 subdirectories and falls back cleanly on non-UTF-8 paths',
    async () => {
      const okFile = await put(sessionDir, 'ok/good.ts', 'ok');
      const lockedDir = path.join(sessionDir, 'locked');
      await put(sessionDir, 'locked/secret.ts', 'locked');
      await fs.chmod(lockedDir, 0o000);
      try {
        const res = await searchGlobDirectoryContainedNative(
          makeSearch({ pattern: '**/*.ts' }),
          new FileDiscoveryService(sessionDir),
          new AbortController().signal,
          5_000,
        );
        expect(res).not.toBeNull();
        expect(sortedPaths(res!.entries)).toEqual([okFile]);
      } finally {
        await fs.chmod(lockedDir, 0o755);
      }

      // Non-UTF-8 filename triggers `unsupported` frame and returns null for JS fallback.
      const nonUtf8Dir = path.join(tmpDir, 'non-utf8-session');
      await fs.mkdir(nonUtf8Dir, { recursive: true });
      const badPath = Buffer.concat([
        Buffer.from(`${nonUtf8Dir}/bad-`, 'utf8'),
        Buffer.from([0xff]),
        Buffer.from('.ts', 'utf8'),
      ]);
      try {
        await fs.writeFile(badPath, 'bad');
      } catch {
        return; // Filesystem rejects non-UTF-8 names (e.g., APFS).
      }
      const events: ContainedGlobNativeEvent[] = [];
      setContainedGlobNativeHookForTesting((e) => events.push(e));
      const fallbackRes = await searchGlobDirectoryContainedNative(
        makeSearch({
          searchDir: nonUtf8Dir,
          projectRoot: nonUtf8Dir,
          containmentRoot: nonUtf8Dir,
          pattern: '**/*.ts',
        }),
        new FileDiscoveryService(nonUtf8Dir),
        new AbortController().signal,
        5_000,
      );
      expect(fallbackRes).toBeNull();
      expect(events.at(-1)).toEqual({
        mode: 'fallback',
        reason: 'unsupported_path',
      });
    },
  );

  it('applies shouldExcludePath before entryLimit in a single pass with JS parity', async () => {
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        put(sessionDir, `denied/secret-${i + 1}.ts`, 'secret'),
      ),
    );
    const visible = await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        put(sessionDir, `visible-${i + 1}.ts`, 'public'),
      ),
    );
    const deniedDirPrefix = `${path.join(sessionDir, 'denied')}${path.sep}`;
    const shouldExcludePath = (fullPath: string) =>
      fullPath.startsWith(deniedDirPrefix);
    const fds = new FileDiscoveryService(sessionDir);
    const signal = new AbortController().signal;

    const events: ContainedGlobNativeEvent[] = [];
    setContainedGlobNativeHookForTesting((e) => events.push(e));

    const searchExact = makeSearch({
      pattern: '**/*.ts',
      entryLimit: 3,
      shouldExcludePath,
    });
    const nativeExact = await searchGlobDirectoryContainedNative(
      searchExact,
      fds,
      signal,
      5_000,
    );
    const jsExact = await searchGlobDirectory(searchExact, fds, signal);

    expect(nativeExact).not.toBeNull();
    expect(events).toHaveLength(1);
    expect(nativeExact!.hitLimit).toBe(false);
    expect(jsExact.hitLimit).toBe(false);
    expect(sortedPaths(nativeExact!.entries)).toEqual(visible.sort());
    expect(sortedPaths(jsExact.entries)).toEqual(visible.sort());

    await put(sessionDir, 'visible-4.ts', 'public');
    const searchOver = makeSearch({
      pattern: '**/*.ts',
      entryLimit: 3,
      shouldExcludePath,
    });
    const nativeOver = await searchGlobDirectoryContainedNative(
      searchOver,
      fds,
      signal,
      5_000,
    );
    const jsOver = await searchGlobDirectory(searchOver, fds, signal);

    expect(nativeOver).not.toBeNull();
    expect(events).toHaveLength(2);
    expect(nativeOver!.hitLimit).toBe(true);
    expect(jsOver.hitLimit).toBe(true);
    expect(nativeOver!.entries).toHaveLength(3);
    expect(jsOver.entries).toHaveLength(3);
    expect(
      nativeOver!.entries.some((entry) =>
        entry.fullpath().startsWith(deniedDirPrefix),
      ),
    ).toBe(false);
    expect(
      jsOver.entries.some((entry) =>
        entry.fullpath().startsWith(deniedDirPrefix),
      ),
    ).toBe(false);
  });

  it('filters Read-denied paths cleanly when executionTimeoutMs falls back to the real worker thread', async () => {
    await put(sessionDir, 'denied/secret.ts', 'secret');
    const visible = await put(sessionDir, 'visible.ts', 'public');

    const deniedPattern = `Read(//${path
      .join(sessionDir, 'denied', '**')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')})`;
    const pm = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [deniedPattern],
      getProjectRoot: () => sessionDir,
      getCwd: () => sessionDir,
    });
    pm.initialize();

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
    const tool = new GlobTool(
      {
        ...makeConfig(sessionDir),
        getPermissionManager: () => pm,
      } as unknown as Config,
      { containmentRoot: sessionDir, executionTimeoutMs: 5_000 },
    );

    const result = await tool
      .build({ pattern: '**/*.ts' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.collectedFilePaths).toEqual([visible]);
    expect(String(result.llmContent)).not.toContain('secret.ts');
  });
});
