/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { FileFilteringOptions } from '../utils/file-filtering-options.js';
import * as ripgrepUtils from '../utils/ripgrepUtils.js';
import {
  prepareNativeGlobPattern,
  searchGlobDirectoryNative,
} from './glob-native.js';
import {
  searchGlobDirectory,
  type GlobDirectorySearch,
} from './glob-search.js';

vi.mock('../utils/ripgrepUtils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/ripgrepUtils.js')>();
  return {
    ...actual,
    resolveHealthyRipgrep: vi.fn(actual.resolveHealthyRipgrep),
  };
});

const { spawnArgv } = vi.hoisted(() => ({ spawnArgv: [] as string[][] }));

// Record the argv of every real ripgrep spawn and delegate unchanged, so the
// walk-bound optimization can be pinned without stubbing the walk itself.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (
      command: string,
      args: readonly string[],
      options: Parameters<typeof actual.spawn>[2],
    ) => {
      spawnArgv.push([...args]);
      return actual.spawn(command, args, options);
    },
  };
});

const DEFAULT_FILTERING: FileFilteringOptions = {
  respectGitIgnore: true,
  respectQwenIgnore: true,
};

describe('prepareNativeGlobPattern', () => {
  it('computes bounded maxDepth for non-globstar patterns and omits it for globstars', () => {
    expect(prepareNativeGlobPattern('*.txt')?.maxDepth).toBe(1);
    expect(prepareNativeGlobPattern('sub/*.md')?.maxDepth).toBe(2);
    expect(prepareNativeGlobPattern('a/{b/c,d}/*.ts')?.maxDepth).toBe(4);
    expect(prepareNativeGlobPattern('**/*.ts')?.maxDepth).toBeUndefined();
    expect(prepareNativeGlobPattern('**')?.maxDepth).toBeUndefined();
    expect(prepareNativeGlobPattern('a/**/b/*.ts')?.maxDepth).toBeUndefined();
  });

  it('matches leading # and ! characters literally (nocomment + nonegate)', () => {
    const hash = prepareNativeGlobPattern('#note[1].ts');
    const bang = prepareNativeGlobPattern('!report(1).ts');
    expect(hash).not.toBeNull();
    expect(bang).not.toBeNull();
    expect(hash?.matcher.match('#note1.ts')).toBe(true);
    expect(bang?.matcher.match('!report(1).ts')).toBe(true);
    expect(bang?.matcher.match('other.ts')).toBe(false);
  });

  it('accepts backslash-escaped leading # and ! literals (glob 14.0.9+ escape output)', () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const hash = prepareNativeGlobPattern('\\#note\\[1\\].txt', platform);
      const bang = prepareNativeGlobPattern('\\!report\\(1\\).txt', platform);
      expect(hash).not.toBeNull();
      expect(bang).not.toBeNull();
      expect(hash?.maxDepth).toBe(1);
      expect(hash?.matcher.match('#note[1].txt')).toBe(true);
      expect(bang?.matcher.match('!report(1).txt')).toBe(true);
    }
  });

  it.each([
    '../web/*',
    'foo/../bar.ts',
    './sub/*.ts',
    'foo/./bar.ts',
    '.',
    '..',
    '[.][.]/web/secret.txt',
    '\\.\\./web/*',
    '{.,..}/**/*',
    '/etc/host*',
    '{/etc,/tmp}/*',
    'C:/Windows/*.ini',
    '{C:,D:}/Windows/*.ini',
    '//server/share/*.ts',
    '**/../a/b/'.repeat(8) + 'target',
  ])(
    'rejects escaping, dot-relative, absolute, or over-expanded pattern: %s',
    (pattern) => {
      expect(prepareNativeGlobPattern(pattern)).toBeNull();
    },
  );

  it('rejects UNC and drive-relative backslash root paths on win32', () => {
    expect(
      prepareNativeGlobPattern('\\\\server\\share\\*.ts', 'win32'),
    ).toBeNull();
    expect(prepareNativeGlobPattern('\\Windows\\*.ini', 'win32')).toBeNull();
    expect(prepareNativeGlobPattern('\\', 'win32')).toBeNull();
  });
});

describe('searchGlobDirectoryNative', () => {
  let tmpDir: string;
  let repoDir: string;

  const put = async (base: string, rel: string, content = 'x') => {
    const full = path.join(base, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
    return full;
  };

  const makeSearch = (
    overrides: Partial<GlobDirectorySearch> = {},
  ): GlobDirectorySearch => ({
    searchDir: repoDir,
    pattern: '**/*',
    entryLimit: 1000,
    projectRoot: repoDir,
    fileFilteringOptions: DEFAULT_FILTERING,
    ...overrides,
  });

  const sortedPaths = (entries: ReadonlyArray<{ fullpath(): string }>) =>
    entries.map((entry) => entry.fullpath()).sort();

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glob-native-test-'));
    repoDir = path.join(tmpDir, 'repo');
    await fs.mkdir(path.join(repoDir, '.git', 'info'), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('enforces exact entryLimit boundary (N vs N+1)', async () => {
    for (let i = 1; i <= 5; i++) {
      await put(repoDir, `f${i}.ts`);
    }
    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;

    const exact = await searchGlobDirectoryNative(
      makeSearch({ pattern: '*.ts', entryLimit: 5 }),
      fds,
      signal,
    );
    expect(exact).not.toBeNull();
    expect(exact!.entries).toHaveLength(5);
    expect(exact!.hitLimit).toBe(false);

    await put(repoDir, 'f6.ts');
    const over = await searchGlobDirectoryNative(
      makeSearch({ pattern: '*.ts', entryLimit: 5 }),
      fds,
      signal,
    );
    expect(over).not.toBeNull();
    expect(over!.entries).toHaveLength(5);
    expect(over!.hitLimit).toBe(true);
  });

  it('matches directory and file names case-insensitively and populates mtimeMs', async () => {
    const older = await put(repoDir, 'Sub/Older.TS', 'old');
    const past = new Date(Date.now() - 10_000);
    await fs.utimes(older, past, past);
    const newer = await put(repoDir, 'Sub/Newer.ts', 'new');

    const result = await searchGlobDirectoryNative(
      makeSearch({ pattern: 'sub/*.ts' }),
      new FileDiscoveryService(repoDir),
      new AbortController().signal,
    );
    expect(result).not.toBeNull();
    expect(sortedPaths(result!.entries)).toEqual([newer, older].sort());
    const byPath = new Map(
      result!.entries.map((entry) => [entry.fullpath(), entry.mtimeMs]),
    );
    expect(byPath.get(newer)).toBeTypeOf('number');
    expect(byPath.get(older)).toBeTypeOf('number');
    expect(byPath.get(newer)!).toBeGreaterThan(byPath.get(older)!);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves filenames with newlines, spaces, brackets, hashes, and bangs via --null',
    async () => {
      const files = [
        await put(repoDir, 'with space.txt'),
        await put(repoDir, 'line1\nline2.txt'),
        await put(repoDir, '#note[1].txt'),
        await put(repoDir, '!report(1).txt'),
      ];
      const fds = new FileDiscoveryService(repoDir);
      const signal = new AbortController().signal;

      const all = await searchGlobDirectoryNative(
        makeSearch({ pattern: '*.txt' }),
        fds,
        signal,
      );
      expect(all).not.toBeNull();
      expect(sortedPaths(all!.entries)).toEqual(files.sort());

      const literalHash = await searchGlobDirectoryNative(
        makeSearch({ pattern: '#note[1].txt' }),
        fds,
        signal,
      );
      expect(literalHash).not.toBeNull();
      expect(sortedPaths(literalHash!.entries)).toEqual([
        path.join(repoDir, '#note[1].txt'),
      ]);
    },
  );

  it('returns empty results without falling back on an empty directory', async () => {
    const emptyDir = path.join(tmpDir, 'empty');
    await fs.mkdir(emptyDir);
    const result = await searchGlobDirectoryNative(
      makeSearch({ searchDir: emptyDir, projectRoot: emptyDir }),
      new FileDiscoveryService(emptyDir),
      new AbortController().signal,
    );
    expect(result).toEqual({ entries: [], hitLimit: false });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'skips unreadable subdirectories cleanly without falling back',
    async () => {
      const readable = await put(repoDir, 'ok.ts');
      const blockedDir = path.join(repoDir, 'blocked');
      await put(repoDir, 'blocked/secret.ts');
      await fs.chmod(blockedDir, 0o000);
      try {
        const result = await searchGlobDirectoryNative(
          makeSearch({ pattern: '**/*.ts' }),
          new FileDiscoveryService(repoDir),
          new AbortController().signal,
        );
        expect(result).not.toBeNull();
        expect(sortedPaths(result!.entries)).toEqual([readable]);
      } finally {
        await fs.chmod(blockedDir, 0o755);
      }
    },
  );

  it('short-circuits ignored subdirectories and respects nested gitignore and info/exclude', async () => {
    await put(
      repoDir,
      '.gitignore',
      '/dist\n*.log\nbuild/**\n!build/keep.keep\n',
    );
    await put(repoDir, '.git/info/exclude', '*.excluded\n');
    await put(repoDir, 'sub/.gitignore', '!keep.log\n');

    await put(repoDir, 'dist/a.ts');
    const nestedDist = await put(repoDir, 'sub/dist/b.ts');
    const keepLog = await put(repoDir, 'sub/keep.log');
    await put(repoDir, 'sub/drop.log');
    await put(repoDir, 'sub/info.excluded');
    const buildKeep = await put(repoDir, 'build/keep.keep');
    await put(repoDir, 'build/skip.keep');

    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;

    // Searching directly inside an ignored directory short-circuits to empty.
    const distResult = await searchGlobDirectoryNative(
      makeSearch({ searchDir: path.join(repoDir, 'dist'), pattern: '*.ts' }),
      fds,
      signal,
    );
    expect(distResult).toEqual({ entries: [], hitLimit: false });

    // Searching inside `sub` keeps parent gitignore + nested negation + info/exclude.
    const subResult = await searchGlobDirectoryNative(
      makeSearch({ searchDir: path.join(repoDir, 'sub'), pattern: '**/*' }),
      fds,
      signal,
    );
    expect(subResult).not.toBeNull();
    expect(sortedPaths(subResult!.entries)).toEqual(
      [nestedDist, keepLog, path.join(repoDir, 'sub/.gitignore')].sort(),
    );

    // Searching inside `build` honors `build/**` + `!build/keep.keep`.
    const buildResult = await searchGlobDirectoryNative(
      makeSearch({
        searchDir: path.join(repoDir, 'build'),
        pattern: '*.keep',
      }),
      fds,
      signal,
    );
    expect(buildResult).not.toBeNull();
    expect(sortedPaths(buildResult!.entries)).toEqual([buildKeep]);
  });

  it('isolates gitignore boundaries from outer repositories and ignores .ignore/.rgignore', async () => {
    const outer = path.join(tmpDir, 'outer');
    await fs.mkdir(path.join(outer, '.git'), { recursive: true });
    await put(outer, '.gitignore', 'outer-ignored.ts\n');

    // Case 1: inner repo with its own .git inside outer git repo
    const inner = path.join(outer, 'inner');
    await fs.mkdir(path.join(inner, '.git'), { recursive: true });
    const innerKeep = await put(inner, 'sub/outer-ignored.ts');
    const dotIgnoreSurvivor = await put(inner, 'sub/from-dot-ignore.ts');
    await put(inner, '.ignore', 'from-dot-ignore.ts\n');
    await put(inner, '.rgignore', 'from-dot-ignore.ts\n');

    const innerRes = await searchGlobDirectoryNative(
      {
        searchDir: path.join(inner, 'sub'),
        pattern: '*.ts',
        entryLimit: 1000,
        projectRoot: inner,
        fileFilteringOptions: DEFAULT_FILTERING,
      },
      new FileDiscoveryService(inner),
      new AbortController().signal,
    );
    expect(innerRes).not.toBeNull();
    expect(sortedPaths(innerRes!.entries)).toEqual(
      [innerKeep, dotIgnoreSurvivor].sort(),
    );

    // Case 2: projectRoot is a subdir of outer git repo (no inner .git)
    const pkg = path.join(outer, 'pkg');
    const pkgKeep = await put(pkg, 'outer-ignored.ts');
    await put(pkg, '.gitignore', 'pkg-drop.ts\n');
    await put(pkg, 'pkg-drop.ts');
    await put(pkg, 'nested/.gitignore', 'nested-drop.ts\n');
    await put(pkg, 'nested/nested-drop.ts');
    const nestedKeep = await put(pkg, 'nested/keep.ts');

    const pkgFds = new FileDiscoveryService(pkg);
    const pkgRes = await searchGlobDirectoryNative(
      {
        searchDir: pkg,
        pattern: '**/*.ts',
        entryLimit: 1000,
        projectRoot: pkg,
        fileFilteringOptions: DEFAULT_FILTERING,
      },
      pkgFds,
      new AbortController().signal,
    );
    expect(pkgRes).not.toBeNull();
    expect(sortedPaths(pkgRes!.entries)).toEqual([pkgKeep, nestedKeep].sort());

    // Subdirectory inside a subdir-of-outer-git falls back cleanly to JS.
    const pkgSubRes = await searchGlobDirectoryNative(
      {
        searchDir: path.join(pkg, 'nested'),
        pattern: '*.ts',
        entryLimit: 1000,
        projectRoot: pkg,
        fileFilteringOptions: DEFAULT_FILTERING,
      },
      pkgFds,
      new AbortController().signal,
    );
    expect(pkgSubRes).toBeNull();

    // Case 3: outer git repo .gitignore ignores the projectRoot directory
    // itself (e.g. `/packages/foo/`). Neither GitIgnoreParser(foo) nor the
    // native walk reads parent rules above projectRoot, so both match.
    await put(outer, '.gitignore', '/packages/foo/\n');
    const foo = path.join(outer, 'packages', 'foo');
    const fooRoot = await put(foo, 'a.ts');
    const fooNested = await put(foo, 'sub/b.ts');
    const fooFds = new FileDiscoveryService(foo);
    const fooOpts: GlobDirectorySearch = {
      searchDir: foo,
      pattern: '**/*.ts',
      entryLimit: 1000,
      projectRoot: foo,
      fileFilteringOptions: DEFAULT_FILTERING,
    };
    const fooSignal = new AbortController().signal;
    const fooNat = await searchGlobDirectoryNative(fooOpts, fooFds, fooSignal);
    const fooJs = await searchGlobDirectory(fooOpts, fooFds, fooSignal);
    expect(fooNat).not.toBeNull();
    expect(sortedPaths(fooNat!.entries)).toEqual([fooRoot, fooNested].sort());
    expect(sortedPaths(fooNat!.entries)).toEqual(sortedPaths(fooJs.entries));
  });

  it('honors an injected FileDiscoveryService customIgnoreFiles even when fileFilteringOptions omits them', async () => {
    await put(repoDir, '.cursorignore', 'cursor-hidden.ts\ncursor-dir/\n');
    await put(repoDir, '.agentignore', 'agent-only.ts\n');
    await put(repoDir, 'cursor-hidden.ts');
    await put(repoDir, 'cursor-dir/nested.ts');
    const agentOnly = await put(repoDir, 'agent-only.ts');
    const visible = await put(repoDir, 'visible.ts');

    const injectedService = new FileDiscoveryService(repoDir, [
      '.cursorignore',
    ]);
    const opts = makeSearch({
      pattern: '**/*.ts',
      fileFilteringOptions: {
        respectGitIgnore: true,
        respectQwenIgnore: true,
      },
    });
    const signal = new AbortController().signal;

    const nativeRes = await searchGlobDirectoryNative(
      opts,
      injectedService,
      signal,
    );
    const jsRes = await searchGlobDirectory(opts, injectedService, signal);

    expect(nativeRes).not.toBeNull();
    expect(sortedPaths(nativeRes!.entries)).toEqual(
      [agentOnly, visible].sort(),
    );
    expect(sortedPaths(nativeRes!.entries)).toEqual(sortedPaths(jsRes.entries));
  });

  it('matches JS for extra directories outside projectRoot and falls back when fileService root differs from projectRoot', async () => {
    const extraDir = path.join(tmpDir, 'extra-workspace');
    await put(repoDir, '.agentignore', 'repo-only.ts\n');
    await put(extraDir, '.agentignore', 'extra-only.ts\n');
    const extraIgnoredName = await put(extraDir, 'extra-only.ts');
    const extraVisible = await put(extraDir, 'visible.ts');
    await put(repoDir, 'repo-only.ts');
    await put(repoDir, 'extra-only.ts');
    await put(repoDir, 'visible.ts');

    const repoFds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;
    const extraOpts: GlobDirectorySearch = {
      searchDir: extraDir,
      pattern: '*.ts',
      entryLimit: 1000,
      projectRoot: repoDir,
      fileFilteringOptions: DEFAULT_FILTERING,
    };
    const extraNat = await searchGlobDirectoryNative(
      extraOpts,
      repoFds,
      signal,
    );
    const extraJs = await searchGlobDirectory(extraOpts, repoFds, signal);
    expect(extraNat).not.toBeNull();
    expect(sortedPaths(extraNat!.entries)).toEqual(
      [extraIgnoredName, extraVisible].sort(),
    );
    expect(sortedPaths(extraNat!.entries)).toEqual(
      sortedPaths(extraJs.entries),
    );

    // When the injected service is rooted at a different directory from
    // projectRoot, fall back cleanly to JS rather than mixing root ignore files.
    const mismatchedService = new FileDiscoveryService(extraDir);
    const mismatchedRes = await searchGlobDirectoryNative(
      makeSearch({ pattern: '*.ts' }),
      mismatchedService,
      signal,
    );
    expect(mismatchedRes).toBeNull();
  });

  it('does not apply .gitignore in a non-git directory', async () => {
    const plain = path.join(tmpDir, 'non-git');
    await put(plain, '.gitignore', '*.ts\n');
    const file = await put(plain, 'visible.ts');

    const res = await searchGlobDirectoryNative(
      {
        searchDir: plain,
        pattern: '*.ts',
        entryLimit: 1000,
        projectRoot: plain,
        fileFilteringOptions: DEFAULT_FILTERING,
      },
      new FileDiscoveryService(plain),
      new AbortController().signal,
    );
    expect(res).not.toBeNull();
    expect(sortedPaths(res!.entries)).toEqual([file]);
  });

  // ripgrep applies `.ignore` even outside a git repository, so this fixture —
  // not the `.gitignore` one above — is what pins `--no-ignore` on that branch.
  it('does not apply .ignore in a non-git directory', async () => {
    const plain = path.join(tmpDir, 'non-git-dot-ignore');
    await put(plain, '.ignore', 'drop.ts\n');
    const dropped = await put(plain, 'drop.ts');
    const kept = await put(plain, 'keep.ts');

    const opts: GlobDirectorySearch = {
      searchDir: plain,
      pattern: '*.ts',
      entryLimit: 1000,
      projectRoot: plain,
      fileFilteringOptions: DEFAULT_FILTERING,
    };
    const fds = new FileDiscoveryService(plain);
    const signal = new AbortController().signal;
    const native = await searchGlobDirectoryNative(opts, fds, signal);
    const js = await searchGlobDirectory(opts, fds, signal);

    expect(native).not.toBeNull();
    expect(sortedPaths(native!.entries)).toEqual([dropped, kept].sort());
    expect(sortedPaths(native!.entries)).toEqual(sortedPaths(js.entries));
  });

  it('never lists .git internals on the git-root branch', async () => {
    const gitHead = await put(repoDir, '.git/HEAD', 'ref: refs/heads/main\n');
    await put(repoDir, '.git/info/exclude', '*.excluded\n');
    const visible = await put(repoDir, 'visible.ts');

    const native = await searchGlobDirectoryNative(
      makeSearch({ pattern: '**/*' }),
      new FileDiscoveryService(repoDir),
      new AbortController().signal,
    );

    expect(native).not.toBeNull();
    expect(sortedPaths(native!.entries)).toContain(visible);
    expect(sortedPaths(native!.entries)).not.toContain(gitHead);
    expect(
      native!.entries.some((entry) =>
        entry.fullpath().includes(`${path.sep}.git${path.sep}`),
      ),
    ).toBe(false);
  });

  it('ignores the host global git excludes file', async () => {
    const globalConfigHome = path.join(tmpDir, 'global-config-home');
    await put(globalConfigHome, 'git/ignore', 'global-drop.ts\n');
    const dropped = await put(repoDir, 'global-drop.ts');
    const kept = await put(repoDir, 'keep.ts');

    const previousXdg = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = globalConfigHome;
    try {
      const opts = makeSearch({ pattern: '*.ts' });
      const fds = new FileDiscoveryService(repoDir);
      const signal = new AbortController().signal;
      const native = await searchGlobDirectoryNative(opts, fds, signal);
      const js = await searchGlobDirectory(opts, fds, signal);

      expect(native).not.toBeNull();
      expect(sortedPaths(native!.entries)).toEqual([dropped, kept].sort());
      expect(sortedPaths(native!.entries)).toEqual(sortedPaths(js.entries));
    } finally {
      if (previousXdg === undefined) {
        delete process.env['XDG_CONFIG_HOME'];
      } else {
        process.env['XDG_CONFIG_HOME'] = previousXdg;
      }
    }
  });

  it('does not apply an external search directory own gitignore', async () => {
    const external = path.join(tmpDir, 'external-repo');
    await fs.mkdir(path.join(external, '.git'), { recursive: true });
    await put(external, '.gitignore', '*.ts\n!keep.ts\n');
    const files = [await put(external, 'keep.ts')];
    for (let i = 0; i < 4; i++) {
      files.push(await put(external, `f${i}.ts`));
    }

    const opts: GlobDirectorySearch = {
      searchDir: external,
      pattern: '*.ts',
      entryLimit: 1000,
      projectRoot: repoDir,
      fileFilteringOptions: DEFAULT_FILTERING,
    };
    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;
    const native = await searchGlobDirectoryNative(opts, fds, signal);
    const js = await searchGlobDirectory(opts, fds, signal);

    expect(native).not.toBeNull();
    expect(sortedPaths(native!.entries)).toEqual(files.sort());
    expect(sortedPaths(native!.entries)).toEqual(sortedPaths(js.entries));
  });

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'skips non-UTF-8 filenames on disk without falling back to JS',
    async () => {
      // APFS rejects non-UTF-8 filenames with EILSEQ at write time; the
      // companion subprocess test below covers the production path on macOS.
      // A lossy decode would report a U+FFFD path that does not exist on disk.
      await fs.writeFile(
        Buffer.concat([
          Buffer.from(`${repoDir}${path.sep}`),
          Buffer.from([0xff, 0xfe]),
          Buffer.from('.ts'),
        ]),
        'x',
      );
      await fs.mkdir(path.join(repoDir, 'latin1-dir'), { recursive: true });
      await fs.writeFile(
        Buffer.concat([
          Buffer.from(`${repoDir}${path.sep}latin1-dir${path.sep}caf`),
          Buffer.from([0xe9]),
          Buffer.from('.txt'),
        ]),
        'x',
      );
      const badDir = Buffer.concat([
        Buffer.from(`${repoDir}${path.sep}bad-`),
        Buffer.from([0xff]),
      ]);
      await fs.mkdir(badDir, { recursive: true });
      await fs.writeFile(
        Buffer.concat([badDir, Buffer.from(`${path.sep}inside.ts`)]),
        'x',
      );
      const readable = await put(repoDir, 'ok.ts');
      const nested = await put(repoDir, 'sub/after.ts');

      const opts = makeSearch({ pattern: '**/*.ts' });
      const fds = new FileDiscoveryService(repoDir);
      const signal = new AbortController().signal;
      const native = await searchGlobDirectoryNative(opts, fds, signal);
      const js = await searchGlobDirectory(opts, fds, signal);

      expect(native).not.toBeNull();
      expect(sortedPaths(native!.entries)).toEqual([readable, nested].sort());
      expect(sortedPaths(native!.entries)).toEqual(sortedPaths(js.entries));
    },
  );

  it.skipIf(process.platform === 'win32')(
    'skips raw non-UTF-8 paths from ripgrep subprocess while keeping surrounding valid paths (APFS-safe)',
    async () => {
      const before = await put(repoDir, 'before.ts');
      const after = await put(repoDir, 'after.ts');
      const shim = path.join(tmpDir, 'rg-nonutf8-shim.sh');
      await fs.writeFile(
        shim,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e "process.stdout.write(Buffer.concat([Buffer.from('./before.ts'), Buffer.from([0x00,0x2e,0x2f,0xff,0xfe,0x2e,0x74,0x73,0x00,0x2e,0x2f,0x63,0x61,0x66,0xe9,0x2e,0x74,0x78,0x74,0x00]), Buffer.from('./after.ts'), Buffer.from([0x00,0x2e,0x2f,0x80,0x2e,0x74,0x73])]))"\n`,
        { mode: 0o755 },
      );
      vi.mocked(ripgrepUtils.resolveHealthyRipgrep).mockResolvedValueOnce({
        mode: 'system',
        command: shim,
      });

      const native = await searchGlobDirectoryNative(
        makeSearch({ pattern: '*.ts', entryLimit: 2 }),
        new FileDiscoveryService(repoDir),
        new AbortController().signal,
      );
      expect(native).not.toBeNull();
      expect(native!.hitLimit).toBe(false);
      expect(sortedPaths(native!.entries)).toEqual([after, before].sort());
    },
  );

  it.skipIf(process.platform === 'win32')(
    'ignores ambient RIPGREP_CONFIG_PATH overrides such as --no-ignore and --follow',
    async () => {
      const outside = path.join(tmpDir, 'outside-config-target');
      await put(outside, 'leaked.ts');
      await put(repoDir, '.gitignore', 'secret.ts\n');
      await put(repoDir, 'secret.ts');
      const visible = await put(repoDir, 'visible.ts');
      await fs.symlink(outside, path.join(repoDir, 'outward-link'), 'dir');

      const rgConfigPath = path.join(tmpDir, 'user-ripgreprc');
      await fs.writeFile(rgConfigPath, '--no-ignore\n--follow\n');

      const previousConfig = process.env['RIPGREP_CONFIG_PATH'];
      process.env['RIPGREP_CONFIG_PATH'] = rgConfigPath;
      try {
        const opts = makeSearch({ pattern: '**/*.ts' });
        const fds = new FileDiscoveryService(repoDir);
        const signal = new AbortController().signal;
        const native = await searchGlobDirectoryNative(opts, fds, signal);
        const js = await searchGlobDirectory(opts, fds, signal);

        expect(native).not.toBeNull();
        expect(sortedPaths(native!.entries)).toEqual([visible]);
        expect(sortedPaths(native!.entries)).toEqual(sortedPaths(js.entries));
      } finally {
        if (previousConfig === undefined) {
          delete process.env['RIPGREP_CONFIG_PATH'];
        } else {
          process.env['RIPGREP_CONFIG_PATH'] = previousConfig;
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps a filename that legitimately contains U+FFFD',
    async () => {
      const replacement = await put(repoDir, '\uFFFD.ts');
      const native = await searchGlobDirectoryNative(
        makeSearch({ pattern: '*.ts' }),
        new FileDiscoveryService(repoDir),
        new AbortController().signal,
      );
      expect(native).not.toBeNull();
      expect(sortedPaths(native!.entries)).toEqual([replacement]);
    },
  );

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'counts a legitimate U+FFFD name once when an undecodable name collides with it under lossy decoding',
    async () => {
      const replacement = await put(repoDir, '\uFFFD.ts');
      await fs.writeFile(
        Buffer.concat([
          Buffer.from(`${repoDir}${path.sep}`),
          Buffer.from([0xff]),
          Buffer.from('.ts'),
        ]),
        'x',
      );

      const native = await searchGlobDirectoryNative(
        makeSearch({ pattern: '*.ts', entryLimit: 1 }),
        new FileDiscoveryService(repoDir),
        new AbortController().signal,
      );
      expect(native).not.toBeNull();
      expect(native!.hitLimit).toBe(false);
      expect(sortedPaths(native!.entries)).toEqual([replacement]);
    },
  );

  // `--max-depth` is a walk-bound optimization: Minimatch decides correctness,
  // so removing it changes no result set. Pin the argv that carries it.
  it('bounds the ripgrep walk for fixed-depth patterns and leaves globstars unbounded', async () => {
    await put(repoDir, 'root.json');
    await put(repoDir, 'sub/deep/nested.json');
    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;

    spawnArgv.length = 0;
    await searchGlobDirectoryNative(
      makeSearch({ pattern: '*.json' }),
      fds,
      signal,
    );
    const depthIndex = spawnArgv[0].indexOf('--max-depth');
    expect(depthIndex).toBeGreaterThan(-1);
    expect(spawnArgv[0][depthIndex + 1]).toBe('1');

    spawnArgv.length = 0;
    await searchGlobDirectoryNative(
      makeSearch({ pattern: '**/*.json' }),
      fds,
      signal,
    );
    expect(spawnArgv[0]).not.toContain('--max-depth');
  });

  // `ignore@7` reads `[!a]` as a class containing `!` and `a`, inverting the
  // rule; ripgrep and git read it as a negated class. The native walk follows
  // git, so this is a declared divergence from the JS reference, not parity.
  it('follows git for negated character classes in ignore files', async () => {
    await put(repoDir, '.gitignore', '[!a]x.ts\n');
    const kept = await put(repoDir, 'ax.ts');
    const droppedB = await put(repoDir, 'bx.ts');
    const droppedC = await put(repoDir, 'cx.ts');

    const opts = makeSearch({ pattern: '*.ts' });
    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;
    const native = await searchGlobDirectoryNative(opts, fds, signal);
    const js = await searchGlobDirectory(opts, fds, signal);

    expect(native).not.toBeNull();
    expect(sortedPaths(native!.entries)).toEqual([kept]);
    // The JS reference keeps exactly the files git ignores.
    expect(sortedPaths(js.entries)).toEqual([droppedB, droppedC].sort());
  });

  it('includes gitignored files and .git entries when respectGitIgnore is false while still enforcing .qwenignore', async () => {
    await put(repoDir, '.gitignore', 'ignored-dir/\n*.gitignored\n');
    await put(repoDir, '.qwenignore', 'qwen-dir/\n*.qwenignored\n');
    const gitHead = await put(repoDir, '.git/HEAD', 'ref: refs/heads/main\n');
    const gitIgnoredFile = await put(repoDir, 'ignored-dir/a.ts');
    const visible = await put(repoDir, 'visible.ts');
    await put(repoDir, 'qwen-dir/hidden.ts');
    await put(repoDir, 'secret.qwenignored');

    const opts = makeSearch({
      pattern: '**/*',
      fileFilteringOptions: {
        respectGitIgnore: false,
        respectQwenIgnore: true,
      },
    });
    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;

    const nativeRes = await searchGlobDirectoryNative(opts, fds, signal);
    const jsRes = await searchGlobDirectory(opts, fds, signal);

    expect(nativeRes).not.toBeNull();
    expect(sortedPaths(nativeRes!.entries)).toContain(gitHead);
    expect(sortedPaths(nativeRes!.entries)).toContain(gitIgnoredFile);
    expect(sortedPaths(nativeRes!.entries)).toContain(visible);
    expect(sortedPaths(nativeRes!.entries)).not.toContain(
      path.join(repoDir, 'qwen-dir/hidden.ts'),
    );
    expect(sortedPaths(nativeRes!.entries)).not.toContain(
      path.join(repoDir, 'secret.qwenignored'),
    );
    expect(sortedPaths(nativeRes!.entries)).toEqual(sortedPaths(jsRes.entries));
  });

  it('preserves OR semantics when .qwenignore, .agentignore, and .gitignore contain cross-file negations', async () => {
    await put(repoDir, '.gitignore', 'git-secret.ts\n!qwen-secret.ts\n');
    await put(repoDir, '.agentignore', 'agent-secret.ts\n!qwen-secret.ts\n');
    await put(
      repoDir,
      '.qwenignore',
      'qwen-secret.ts\n!git-secret.ts\n!agent-secret.ts\n',
    );
    await put(repoDir, 'git-secret.ts');
    await put(repoDir, 'agent-secret.ts');
    await put(repoDir, 'qwen-secret.ts');
    const visible = await put(repoDir, 'visible.ts');

    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;
    const opts = makeSearch({ pattern: '*.ts' });

    const nativeRes = await searchGlobDirectoryNative(opts, fds, signal);
    const jsRes = await searchGlobDirectory(opts, fds, signal);

    expect(nativeRes).not.toBeNull();
    expect(sortedPaths(nativeRes!.entries)).toEqual([visible]);
    expect(sortedPaths(nativeRes!.entries)).toEqual(sortedPaths(jsRes.entries));
  });

  it('matches JS searchGlobDirectory across a multi-rule repository fixture', async () => {
    await put(
      repoDir,
      '.gitignore',
      '/dist\nnode_modules/\n*.tmp\nbuild/**\n!build/keep.keep\n*\n!src/\n!src/**\n!build/\n!build/keep.keep\n!sub/\n!sub/**\n!.dotfile\n',
    );
    await put(repoDir, '.qwenignore', 'src/qwen-hidden.ts\n');
    await put(repoDir, '.agentignore', 'src/agent-hidden.ts\n');
    await put(repoDir, '.git/info/exclude', 'src/excluded.ts\n');
    await put(repoDir, '.ignore', 'src/index.ts\n');
    await put(repoDir, 'dist/ignored.ts');
    await put(repoDir, 'node_modules/pkg/dep.ts');
    await put(repoDir, 'build/keep.keep');
    await put(repoDir, 'build/skip.keep');
    await put(repoDir, 'src/index.ts');
    await put(repoDir, 'src/App.TSX');
    await put(repoDir, 'src/dist/nested.ts');
    await put(repoDir, 'src/qwen-hidden.ts');
    await put(repoDir, 'src/agent-hidden.ts');
    await put(repoDir, 'src/excluded.ts');
    await put(repoDir, 'sub/deep/file.log');
    await put(repoDir, '.dotfile');

    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;

    for (const pattern of [
      '**/*.ts',
      '**/*.{ts,tsx}',
      'src/*.ts',
      '**/*.keep',
      '.*',
      '**/*',
      '*.nonexistent',
    ]) {
      const opts = makeSearch({ pattern });
      const nativeRes = await searchGlobDirectoryNative(opts, fds, signal);
      const jsRes = await searchGlobDirectory(opts, fds, signal);
      expect(nativeRes).not.toBeNull();
      expect(sortedPaths(nativeRes!.entries)).toEqual(
        sortedPaths(jsRes.entries),
      );
      expect(nativeRes!.hitLimit).toBe(jsRes.hitLimit);
    }
  });

  it('returns null to fall back for containmentRoot, symlinked dirs, literal symlinks, and symlinked prefixes', async () => {
    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;

    // 1. containmentRoot
    expect(
      await searchGlobDirectoryNative(
        makeSearch({ containmentRoot: repoDir }),
        fds,
        signal,
      ),
    ).toBeNull();

    // 2. symlinked searchDir
    const realSub = path.join(repoDir, 'real-sub');
    const linkSub = path.join(repoDir, 'link-sub');
    await put(repoDir, 'real-sub/a.ts');
    await fs.symlink(realSub, linkSub, 'dir');
    expect(
      await searchGlobDirectoryNative(
        makeSearch({ searchDir: linkSub, pattern: '*.ts' }),
        fds,
        signal,
      ),
    ).toBeNull();

    // 3. symlinked intermediate ancestor between projectRoot and searchDir
    await put(repoDir, 'real-sub/deep/b.ts');
    expect(
      await searchGlobDirectoryNative(
        makeSearch({
          searchDir: path.join(linkSub, 'deep'),
          pattern: '*.ts',
        }),
        fds,
        signal,
      ),
    ).toBeNull();

    // 4. literal symlink file
    await fs.symlink(
      path.join(repoDir, 'real-sub/a.ts'),
      path.join(repoDir, 'link.ts'),
    );
    expect(
      await searchGlobDirectoryNative(
        makeSearch({ pattern: 'link.ts' }),
        fds,
        signal,
      ),
    ).toBeNull();

    // 5. literal symlinked directory prefix (plain and brace-expanded)
    expect(
      await searchGlobDirectoryNative(
        makeSearch({ pattern: 'link-sub/*.ts' }),
        fds,
        signal,
      ),
    ).toBeNull();
    expect(
      await searchGlobDirectoryNative(
        makeSearch({ pattern: '{link-sub,real-sub}/*.ts' }),
        fds,
        signal,
      ),
    ).toBeNull();
  });

  it('falls back cleanly when ripgrep is unavailable or fails at runtime', async () => {
    await put(repoDir, 'a.ts');
    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;

    vi.mocked(ripgrepUtils.resolveHealthyRipgrep).mockResolvedValueOnce(null);
    expect(
      await searchGlobDirectoryNative(
        makeSearch({ pattern: '*.ts' }),
        fds,
        signal,
      ),
    ).toBeNull();

    vi.mocked(ripgrepUtils.resolveHealthyRipgrep).mockRejectedValueOnce(
      new Error('rg broken'),
    );
    expect(
      await searchGlobDirectoryNative(
        makeSearch({ pattern: '*.ts' }),
        fds,
        signal,
      ),
    ).toBeNull();

    // Spawn error (nonexistent binary)
    vi.mocked(ripgrepUtils.resolveHealthyRipgrep).mockResolvedValueOnce({
      mode: 'system',
      command: path.join(tmpDir, 'missing-rg-binary'),
    });
    expect(
      await searchGlobDirectoryNative(
        makeSearch({ pattern: '*.ts' }),
        fds,
        signal,
      ),
    ).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'retries once with --threads 1 on thread-creation EAGAIN and succeeds without falling back',
    async () => {
      const target = await put(repoDir, 'retried.ts');
      const shim = path.join(tmpDir, 'rg-eagain-shim.sh');
      const attemptsFile = path.join(tmpDir, 'attempts.log');
      await fs.writeFile(
        shim,
        [
          '#!/bin/sh',
          `echo "$@" >> ${JSON.stringify(attemptsFile)}`,
          'case " $* " in',
          '  *" --threads 4 "*)',
          '    echo "rg: failed to spawn worker thread: Resource temporarily unavailable (os error 11)" >&2',
          '    exit 2',
          '    ;;',
          '  *" --threads 1 "*)',
          '    printf "./retried.ts\\0"',
          '    exit 0',
          '    ;;',
          'esac',
          'exit 2',
        ].join('\n'),
        { mode: 0o755 },
      );

      vi.mocked(ripgrepUtils.resolveHealthyRipgrep).mockResolvedValueOnce({
        mode: 'system',
        command: shim,
      });

      const res = await searchGlobDirectoryNative(
        makeSearch({ pattern: '*.ts' }),
        new FileDiscoveryService(repoDir),
        new AbortController().signal,
      );
      expect(res).not.toBeNull();
      expect(sortedPaths(res!.entries)).toEqual([target]);

      const log = await fs.readFile(attemptsFile, 'utf8');
      const lines = log.trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('--threads 4');
      expect(lines[1]).toContain('--threads 1');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'kills the ripgrep child process and rejects when AbortSignal fires mid-walk',
    async () => {
      await put(repoDir, '.qwenignore', '*.ignored\n');
      const shim = path.join(tmpDir, 'rg-hang-shim.sh');
      await fs.writeFile(
        shim,
        '#!/bin/sh\nprintf "./first.ts\\0"\nexec sleep 30\n',
        { mode: 0o755 },
      );
      vi.mocked(ripgrepUtils.resolveHealthyRipgrep).mockResolvedValueOnce({
        mode: 'system',
        command: shim,
      });

      const controller = new AbortController();
      const fds = new FileDiscoveryService(repoDir);
      // Trigger cancellation deterministically as soon as the live child emits
      // its first path rather than racing a wall-clock timer.
      vi.spyOn(fds, 'shouldQwenIgnoreFile').mockImplementation(() => {
        controller.abort(new Error('mid-walk abort'));
        return false;
      });

      await expect(
        searchGlobDirectoryNative(
          makeSearch({ pattern: '*.ts' }),
          fds,
          controller.signal,
        ),
      ).rejects.toThrow('mid-walk abort');
    },
  );

  it('applies shouldExcludePath before entryLimit and skips lstat on excluded paths in a single pass', async () => {
    const denied = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        put(repoDir, `denied/secret-${i + 1}.ts`),
      ),
    );
    const visible = await Promise.all(
      Array.from({ length: 3 }, (_, i) => put(repoDir, `visible-${i + 1}.ts`)),
    );
    const deniedDirPrefix = `${path.join(repoDir, 'denied')}${path.sep}`;
    const shouldExcludePath = (fullPath: string) =>
      fullPath.startsWith(deniedDirPrefix);
    const fds = new FileDiscoveryService(repoDir);
    const signal = new AbortController().signal;

    const lstatSpy = vi.spyOn(fs, 'lstat');
    try {
      spawnArgv.length = 0;
      const exact = await searchGlobDirectoryNative(
        makeSearch({
          pattern: '**/*.ts',
          entryLimit: 3,
          shouldExcludePath,
        }),
        fds,
        signal,
      );
      expect(exact).not.toBeNull();
      expect(spawnArgv).toHaveLength(1);
      expect(exact!.hitLimit).toBe(false);
      expect(sortedPaths(exact!.entries)).toEqual(visible.sort());

      const exactLstatTargets = lstatSpy.mock.calls.map(([target]) =>
        String(target),
      );
      for (const deniedPath of denied) {
        expect(exactLstatTargets).not.toContain(deniedPath);
      }
      for (const visiblePath of visible) {
        expect(exactLstatTargets).toContain(visiblePath);
      }

      await put(repoDir, 'visible-4.ts');
      spawnArgv.length = 0;
      lstatSpy.mockClear();

      const over = await searchGlobDirectoryNative(
        makeSearch({
          pattern: '**/*.ts',
          entryLimit: 3,
          shouldExcludePath,
        }),
        fds,
        signal,
      );
      expect(over).not.toBeNull();
      expect(spawnArgv).toHaveLength(1);
      expect(over!.hitLimit).toBe(true);
      expect(over!.entries).toHaveLength(3);
      expect(
        over!.entries.some((entry) =>
          entry.fullpath().startsWith(deniedDirPrefix),
        ),
      ).toBe(false);
      const overLstatTargets = lstatSpy.mock.calls.map(([target]) =>
        String(target),
      );
      for (const deniedPath of denied) {
        expect(overLstatTargets).not.toContain(deniedPath);
      }
    } finally {
      lstatSpy.mockRestore();
    }
  });
});
