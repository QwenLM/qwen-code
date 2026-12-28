/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitIgnoreParser } from './gitIgnoreParser.js';

const compiled = vi.hoisted(() => ({ matchers: 0 }));

vi.mock('ignore', async (importOriginal) => {
  // The package is CommonJS, so the original arrives wrapped in `default`.
  const actual = (await importOriginal()) as {
    default: typeof import('ignore');
  };
  return {
    default: (...args: Parameters<typeof actual.default>) => {
      compiled.matchers += 1;
      return actual.default(...args);
    },
  };
});

describe('GitIgnoreParser matcher retention', () => {
  let projectRoot: string;
  let parser: GitIgnoreParser;

  // Probes one file in each of `count` directories below `parent`, the way a
  // glob does while it walks a tree. The directories need not exist: the
  // parser only looks for a .gitignore in each one.
  function probeDirectories(parent: string, count: number): void {
    for (let i = 0; i < count; i += 1) {
      parser.isIgnored(path.join(parent, `dir${i}`, 'file.txt'));
    }
  }

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gitignore-matchers-'),
    );
    await fs.mkdir(path.join(projectRoot, '.git'));
    parser = new GitIgnoreParser(projectRoot);
    compiled.matchers = 0;
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('compiles one matcher for every directory below the same ignore files', async () => {
    await fs.writeFile(
      path.join(projectRoot, '.gitignore'),
      'node_modules/\n*.log\n',
    );

    probeDirectories('.', 2_000);
    probeDirectories('packages', 2_000);

    expect(compiled.matchers).toBeLessThan(10);
    expect(parser.isIgnored('dir1999/app.log')).toBe(true);
    expect(parser.isIgnored('packages/dir0/node_modules/x.js')).toBe(true);
    expect(parser.isIgnored('packages/dir0/app.js')).toBe(false);
  });

  it('compiles one matcher per chain of ignore files that add rules', async () => {
    await fs.writeFile(path.join(projectRoot, '.gitignore'), 'root.log\n');
    for (const dir of ['a', 'b']) {
      await fs.mkdir(path.join(projectRoot, dir));
      await fs.writeFile(
        path.join(projectRoot, dir, '.gitignore'),
        `${dir}.log\n`,
      );
    }

    probeDirectories('a', 500);
    const afterA = compiled.matchers;
    probeDirectories('b', 500);
    const afterB = compiled.matchers;
    probeDirectories('c', 500);

    // The base rules, the root file and a's; then one more for b's, and none
    // for a directory without an ignore file.
    expect(afterA).toBe(3);
    expect(afterB - afterA).toBe(1);
    expect(compiled.matchers - afterB).toBe(0);
    expect(parser.isIgnored('a/dir499/x/a.log')).toBe(true);
    expect(parser.isIgnored('a/dir499/x/b.log')).toBe(false);
    expect(parser.isIgnored('b/dir499/x/b.log')).toBe(true);
    expect(parser.isIgnored('b/dir499/x/a.log')).toBe(false);
    expect(parser.isIgnored('c/dir499/x/a.log')).toBe(false);
    expect(parser.isIgnored('a/dir499/x/root.log')).toBe(true);
  });

  it('does not consult the ignore file below an ignored directory', async () => {
    await fs.writeFile(path.join(projectRoot, '.gitignore'), 'build/\n');
    await fs.mkdir(path.join(projectRoot, 'build', 'x'), { recursive: true });
    await fs.writeFile(
      path.join(projectRoot, 'build', '.gitignore'),
      '!keep.log\n',
    );
    await fs.writeFile(
      path.join(projectRoot, 'build', 'x', '.gitignore'),
      'y.log\n',
    );

    probeDirectories(path.join('build', 'x'), 200);
    probeDirectories('src', 200);

    expect(parser.isIgnored('build/x/dir199/keep.log')).toBe(true);
    expect(parser.isIgnored('build/x/dir199/y.log')).toBe(true);
    expect(parser.isIgnored('src/dir199/keep.log')).toBe(false);
    expect(parser.isIgnored('src/dir199/y.log')).toBe(false);
    // The base rules and the root file's: the ignored and the plain tree
    // share the latter.
    expect(compiled.matchers).toBe(2);
  });

  it('forgets the leaf memo after a long walk', async () => {
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '*.log\n');
    probeDirectories('deep', 25_000);

    // The leaf memo starts over at 10,000 entries instead of keeping all
    // 25,000. The pattern memo is not touched: it still holds the root's
    // rules and an empty list for every directory without an ignore file.
    const { cache, leafCache } = parser as unknown as {
      cache: Map<string, unknown>;
      leafCache: Map<string, unknown>;
    };
    expect(leafCache.size).toBeLessThanOrEqual(10_000);
    expect(cache.size).toBe(25_002);
    // The compiled matchers outlive both start-overs.
    expect(compiled.matchers).toBe(2);
    expect(parser.isIgnored('deep/dir24999/x/a.log')).toBe(true);
    expect(parser.isIgnored('deep/dir24999/x/a.js')).toBe(false);
  });

  // Rules are read once per session, as before this change: a directory asked
  // again after the leaf memo started over must get the verdict it had, not
  // one mixed from rules read before and after an edit on disk.
  it('answers the same after the memo starts over when a rule moves up', async () => {
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '*.tmp\n');
    await fs.mkdir(path.join(projectRoot, 'sub'));
    await fs.writeFile(path.join(projectRoot, 'sub', '.gitignore'), '*.log\n');
    expect(parser.isIgnored('sub/out.log')).toBe(true);

    // The rule moves up, and the directory below keeps no ignore file.
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '*.tmp\n*.log\n');
    await fs.rm(path.join(projectRoot, 'sub', '.gitignore'));
    probeDirectories('elsewhere', 25_000);

    expect(parser.isIgnored('sub/out.log')).toBe(true);
    expect(parser.isIgnored('sub/keep.js')).toBe(false);
  });

  it('answers the same after the memo starts over when a rule moves into the exclude file', async () => {
    await fs.mkdir(path.join(projectRoot, '.git', 'info'));
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '*.tmp\n*.log\n');
    await fs.writeFile(path.join(projectRoot, '.git', 'info', 'exclude'), '');
    await fs.mkdir(path.join(projectRoot, 'sub'));
    expect(parser.isIgnored('sub/out.log')).toBe(true);

    // The rule moves into the exclude file.
    await fs.writeFile(path.join(projectRoot, '.gitignore'), '*.tmp\n');
    await fs.writeFile(
      path.join(projectRoot, '.git', 'info', 'exclude'),
      '*.log\n',
    );
    probeDirectories('elsewhere', 25_000);

    expect(parser.isIgnored('sub/out.log')).toBe(true);
    expect(parser.isIgnored('sub/keep.js')).toBe(false);
  });

  it.each([9_999, 19_999])(
    'answers the same when the memo starts over right after a rule moves (%i directories)',
    async (count) => {
      await fs.writeFile(path.join(projectRoot, '.gitignore'), '*.tmp\n');
      await fs.mkdir(path.join(projectRoot, 'sub'));
      await fs.writeFile(
        path.join(projectRoot, 'sub', '.gitignore'),
        '*.log\n',
      );
      expect(parser.isIgnored('sub/out.log')).toBe(true);

      // Fills the leaf memo up to its cap, so it starts over at the next
      // lookup: with `sub` still in it after 9,999 directories, and with
      // `sub` dropped by an earlier start-over after 19,999.
      probeDirectories('d', count);

      // The rule moves up, and the directory below keeps no ignore file.
      await fs.writeFile(
        path.join(projectRoot, '.gitignore'),
        '*.tmp\n*.log\n',
      );
      await fs.rm(path.join(projectRoot, 'sub', '.gitignore'));
      expect(parser.isIgnored('sub/keep.js')).toBe(false);
      expect(parser.isIgnored('other/out.log')).toBe(false);
      expect(parser.isIgnored('sub/out.log')).toBe(true);
    },
  );
});
