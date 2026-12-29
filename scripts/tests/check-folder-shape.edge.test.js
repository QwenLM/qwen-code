/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  GENERIC_PREFIXES,
  HARD_DIR_FILES,
  SOFT_DIR_FILES,
  buildRepoReport,
  evaluateFolderShape,
  extractKebabPrefix,
  formatMarkdownCodeCell,
  main,
  measureDiff,
  renderAnnotations,
  renderReport,
  renderSummary,
} from '../check-folder-shape.mjs';
import { PARTIAL } from '../ts-file-size-ratchet.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function makeFiles(dir, count, prefix = 'mod') {
  const files = [];
  for (let i = 1; i <= count; i++) {
    files.push(`${dir}/${prefix}${i}.ts`);
  }
  return files;
}

function cleanTestEnv(overrides = {}) {
  return {
    ...process.env,
    GITHUB_ACTIONS: '',
    GITHUB_EVENT_NAME: '',
    GITHUB_REPOSITORY: '',
    GITHUB_TOKEN: '',
    BASE_SHA: '',
    HEAD_SHA: '',
    PR_NUMBER: '',
    GITHUB_STEP_SUMMARY: '',
    ...overrides,
  };
}

function createTempGitFixture(prefix) {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: tmp,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();
  const runCli = (args = [], env = {}) =>
    spawnSync(
      process.execPath,
      [join(tmp, 'scripts/check-folder-shape.mjs'), ...args],
      { cwd: tmp, encoding: 'utf8', env: cleanTestEnv(env) },
    );
  mkdirSync(join(tmp, 'scripts'), { recursive: true });
  for (const name of ['ts-file-size-ratchet.mjs', 'check-folder-shape.mjs']) {
    copyFileSync(
      resolve(REPO_ROOT, 'scripts', name),
      join(tmp, 'scripts', name),
    );
  }
  git('init', '-b', 'main');
  return { tmp, git, runCli };
}

describe('check-folder-shape boundary and review regressions', () => {
  it('does not flag directories sitting exactly at the soft or hard thresholds', () => {
    const dirs = [
      ['packages/core/src/atSoft', SOFT_DIR_FILES],
      ['packages/core/src/atHard', HARD_DIR_FILES],
      ['packages/core/src/overSoft', SOFT_DIR_FILES + 1],
      ['packages/core/src/overHard', HARD_DIR_FILES + 1],
    ];
    const changedDirs = dirs.map(([dir, count]) => {
      const filesAfter = makeFiles(dir, count);
      return {
        dir,
        addedFiles: [filesAfter[0]],
        deletedFiles: [],
        filesAfter,
      };
    });
    const res = evaluateFolderShape(changedDirs);
    expect(res.green.map((d) => d.dir)).toEqual(['packages/core/src/atSoft']);
    expect(res.soft.map((d) => d.dir)).toEqual([
      'packages/core/src/atHard',
      'packages/core/src/overSoft',
    ]);
    expect(res.hard.map((d) => d.dir)).toEqual(['packages/core/src/overHard']);
  });

  it('pads Markdown code spans that start or end with a backtick or contain padding spaces', () => {
    expect(formatMarkdownCodeCell('`weird/')).toBe('`` `weird/ ``');
    expect(formatMarkdownCodeCell('dir`')).toBe('`` dir` ``');
    expect(formatMarkdownCodeCell(' pad ')).toBe('`  pad  `');
  });

  it('escapes workflow-command metacharacters in every annotation kind', () => {
    const hostileFile =
      'packages/core/src/a%25b, c: d\nforged::warning::pwn.ts';
    const propEscaped =
      'packages/core/src/a%2525b%2C c%3A d%0Aforged%3A%3Awarning%3A%3Apwn.ts';
    const result = {
      hard: [
        {
          dir: 'pkg/src/hard%0A\nz',
          fileCount: HARD_DIR_FILES + 1,
          netAdded: 1,
          addedFiles: [],
          sampleFile: hostileFile,
        },
      ],
      soft: [
        {
          dir: 'pkg/src/soft%25x',
          fileCount: SOFT_DIR_FILES + 1,
          netAdded: 1,
          addedFiles: [],
          sampleFile: hostileFile,
        },
      ],
      prefixFamilies: [
        {
          dir: 'pkg/src/fam%0Aily',
          prefix: 'widget',
          anchored: true,
          siblingsCount: 3,
          totalCount: 4,
          members: [],
          addedMembers: ['pkg/src/fam%0Aily/widget-a.ts'],
          sampleFile: hostileFile,
          suggestion: 'widget/',
        },
      ],
      green: [],
    };
    const lines = renderAnnotations(result, { strict: true });
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.split('\n')).toHaveLength(1);
      expect(line).toContain(`file=${propEscaped},line=1,title=`);
    }
    expect(lines[0]).toContain("Directory 'pkg/src/hard%250A%0Az'");
    expect(lines[1]).toContain("Directory 'pkg/src/soft%2525x'");
    expect(lines[2]).toContain("Directory 'pkg/src/fam%250Aily'");
  });

  it('retries ls-tree with the partial-clone config when the plain listing fails', async () => {
    const dir = 'packages/core/src/partial';
    const files = makeFiles(dir, SOFT_DIR_FILES + 1);
    const lsTreeOutput = files
      .map((filePath) => `100644 blob deadbeef\t${filePath}\0`)
      .join('');
    const calls = [];
    const runGit = async (...args) => {
      calls.push(args);
      const command = args[0] === '-c' ? args[PARTIAL.length] : args[0];
      if (command === 'cat-file') return '';
      if (command === 'diff') return `A\0${dir}/mod41.ts\0`;
      if (command === 'ls-tree') {
        const hasPartialConfig = PARTIAL.every((arg) => args.includes(arg));
        if (!hasPartialConfig) throw new Error('could not list tree');
        return lsTreeOutput;
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };
    const measured = await measureDiff({
      runGit,
      fetchJson: async () => ({ merge_base_commit: { sha: 'base123' } }),
      repo: 'o/r',
      baseSha: 'baseSha',
      headSha: 'headSha',
    });
    expect(calls.filter((args) => args.includes('ls-tree'))).toHaveLength(2);
    expect(measured.result.soft).toEqual([
      expect.objectContaining({
        dir,
        fileCount: SOFT_DIR_FILES + 1,
        netAdded: 1,
      }),
    ]);
  });

  it('pins the complete generic-prefix list', () => {
    const expected = [
      'use',
      'get',
      'set',
      'index',
      'is',
      'has',
      'create',
      'make',
      'default',
      'common',
      'shared',
      'base',
    ];
    expect([...GENERIC_PREFIXES].sort()).toEqual([...expected].sort());
    for (const generic of expected) {
      expect(
        extractKebabPrefix(`packages/core/src/hooks/${generic}-thing.ts`),
      ).toBe(null);
    }
  });

  it('renders soft and prefix-family guidance in both summaries and annotations', () => {
    const result = evaluateFolderShape([
      {
        dir: 'packages/core/src/softdir',
        addedFiles: ['packages/core/src/softdir/mod41.ts'],
        deletedFiles: [],
        filesAfter: makeFiles('packages/core/src/softdir', SOFT_DIR_FILES + 1),
      },
      {
        dir: 'packages/core/src/clustered',
        addedFiles: ['packages/core/src/clustered/sync-four.ts'],
        deletedFiles: [],
        filesAfter: [
          'packages/core/src/clustered/sync-one.ts',
          'packages/core/src/clustered/sync-two.ts',
          'packages/core/src/clustered/sync-three.ts',
          'packages/core/src/clustered/sync-four.ts',
        ],
      },
    ]);
    const summary = renderSummary(result);
    const softRow = summary
      .split('\n')
      .find((line) => line.includes('`packages/core/src/softdir/`'));
    expect(softRow).toContain('| Advisory |');
    expect(softRow).toContain(
      'Consider grouping into a subfolder (soft target 40)',
    );
    const prefixRow = summary
      .split('\n')
      .find((line) => line.includes('sync-*'));
    expect(prefixRow).toContain(
      'Consider moving into `packages/core/src/clustered/sync/`',
    );

    const annotations = renderAnnotations(result);
    expect(annotations[0]).toContain('soft target 40, hard limit 60');
    expect(annotations[1]).toContain(
      "Consider grouping these modules under 'packages/core/src/clustered/sync/'",
    );
  });

  it('classifies and renders wide directories and their severity tags in report mode', () => {
    const byDir = new Map([
      [
        'packages/core/src/atLimit',
        makeFiles('packages/core/src/atLimit', SOFT_DIR_FILES),
      ],
      [
        'packages/core/src/hard',
        makeFiles('packages/core/src/hard', HARD_DIR_FILES + 1),
      ],
      [
        'packages/core/src/soft',
        makeFiles('packages/core/src/soft', SOFT_DIR_FILES + 1),
      ],
    ]);
    const report = buildRepoReport(byDir);
    expect(report.wideDirs).toEqual([
      {
        dir: 'packages/core/src/hard',
        fileCount: HARD_DIR_FILES + 1,
        severity: 'hard',
      },
      {
        dir: 'packages/core/src/soft',
        fileCount: SOFT_DIR_FILES + 1,
        severity: 'soft',
      },
    ]);
    const text = renderReport(report);
    expect(text).toContain('Wide directories:');
    expect(text).toContain(
      `    ${HARD_DIR_FILES + 1}  [HARD]  packages/core/src/hard/`,
    );
    expect(text).toContain(
      `    ${SOFT_DIR_FILES + 1}  [soft]  packages/core/src/soft/`,
    );
    expect(text).not.toContain('packages/core/src/atLimit/');

    const smallText = renderReport(
      buildRepoReport(
        new Map([
          ['packages/core/src/small', makeFiles('packages/core/src/small', 2)],
        ]),
      ),
    );
    expect(smallText).not.toContain('Wide directories:');
  });

  it('sorts report prefix families by size and caps the rendered list at 30', () => {
    const dir = 'packages/core/src/many';
    const files = [];
    for (let i = 0; i < 35; i++) {
      const prefix = `fam${String(i).padStart(2, '0')}`;
      const total = 4 + i;
      for (let j = 0; j < total; j++) {
        files.push(`${dir}/${prefix}-m${j}.ts`);
      }
    }
    const report = buildRepoReport(new Map([[dir, files]]));
    expect(report.prefixFamilies).toHaveLength(35);
    expect(report.prefixFamilies.map((family) => family.totalCount)).toEqual(
      Array.from({ length: 35 }, (_, index) => 38 - index),
    );

    const text = renderReport(report);
    const prefixSection = text.split('Prefix families (top 30):\n')[1];
    const lines = prefixSection.split('\n').filter((line) => line.trim());
    expect(lines).toHaveLength(30);
    expect(lines[0]).toContain('fam34-*  ->  fam34/');
    expect(lines[29]).toContain('fam05-*');
    expect(prefixSection).not.toContain('fam04-*');
  });

  it('rejects unsupported CLI flag combinations', () => {
    const runRepoCli = (args, env = {}) =>
      spawnSync(
        process.execPath,
        [resolve(REPO_ROOT, 'scripts/check-folder-shape.mjs'), ...args],
        { cwd: REPO_ROOT, encoding: 'utf8', env: cleanTestEnv(env) },
      );
    const headOnly = runRepoCli(['--head', 'abc123']);
    expect(headOnly.status).toBe(1);
    expect(headOnly.stdout).toContain('::error::');
    for (const args of [
      ['--report', '--strict'],
      ['--report', '--base', 'abc123'],
      ['--report', '--head', 'abc123'],
    ]) {
      const res = runRepoCli(args);
      expect(res.status, args.join(' ')).toBe(1);
      expect(res.stdout, args.join(' ')).toContain('::error::');
    }
  });

  it('requires BASE_SHA for pull_request, merge_group, and push runs', () => {
    const runRepoCli = (args, env = {}) =>
      spawnSync(
        process.execPath,
        [resolve(REPO_ROOT, 'scripts/check-folder-shape.mjs'), ...args],
        { cwd: REPO_ROOT, encoding: 'utf8', env: cleanTestEnv(env) },
      );
    for (const eventName of ['pull_request', 'merge_group', 'push']) {
      const eventEnv = {
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: eventName,
        BASE_SHA: '',
      };
      const advisory = runRepoCli([], eventEnv);
      expect(advisory.status, eventName).toBe(0);
      expect(advisory.stdout, eventName).toContain('::warning::');
      const strict = runRepoCli(['--strict'], eventEnv);
      expect(strict.status, eventName).toBe(1);
      expect(strict.stdout, eventName).toContain('::error::');
    }
    for (const eventName of ['workflow_dispatch', 'schedule']) {
      const skipped = runRepoCli(['--strict'], {
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: eventName,
        BASE_SHA: '',
      });
      expect(skipped.status, eventName).toBe(0);
      expect(skipped.stdout, eventName).toContain('skipped');
    }
  });

  it('keeps stdout a single JSON document when the PR-label lookup fails in --json mode', async () => {
    const exitBefore = process.exitCode;
    const realLog = console.log;
    const realError = console.error;
    const out = [];
    const err = [];
    try {
      console.log = (...args) => out.push(args.join(' '));
      console.error = (...args) => err.push(args.join(' '));
      process.exitCode = 0;
      await main({
        argv: [
          '--base',
          'b'.repeat(40),
          '--head',
          'h'.repeat(40),
          '--strict',
          '--json',
        ],
        env: { PR_NUMBER: '9', GITHUB_REPOSITORY: 'o/r' },
        measureDiffFn: async () => ({
          mergeBase: 'b'.repeat(40),
          result: {
            hard: [
              {
                dir: 'packages/core/src/hard',
                fileCount: HARD_DIR_FILES + 1,
                netAdded: 1,
                addedFiles: ['packages/core/src/hard/x.ts'],
                sampleFile: 'packages/core/src/hard/x.ts',
              },
            ],
            soft: [],
            prefixFamilies: [],
            green: [],
          },
        }),
        fetchJsonFn: async () => {
          throw new Error('404 Not Found');
        },
      });
      expect(process.exitCode).toBe(1);
      const parsed = JSON.parse(out.join('\n'));
      expect(parsed).toEqual(
        expect.objectContaining({ strict: true, bypassed: false }),
      );
      expect(parsed.hard).toHaveLength(1);
      expect(err.join('\n')).toContain('could not check PR labels');
    } finally {
      console.log = realLog;
      console.error = realError;
      process.exitCode = exitBefore;
    }
  });

  it('keeps --json stdout to one JSON document on early-exit diagnostics', async () => {
    const exitBefore = process.exitCode;
    const realLog = console.log;
    const realError = console.error;
    const out = [];
    const err = [];
    const reset = () => {
      out.length = 0;
      err.length = 0;
      process.exitCode = 0;
    };
    const parseStdout = () => JSON.parse(out.join('\n'));
    try {
      console.log = (...args) => out.push(args.join(' '));
      console.error = (...args) => err.push(args.join(' '));

      reset();
      await main({ argv: ['--unknown-flag', '--json'], env: {} });
      expect(process.exitCode).toBe(1);
      expect(parseStdout().error).toContain('unknown argument');
      expect(err.join('\n')).toContain('::error::');

      reset();
      await main({ argv: ['--report', '--strict', '--json'], env: {} });
      expect(process.exitCode).toBe(1);
      expect(parseStdout().error).toContain('--report cannot be combined');
      expect(err.join('\n')).toContain('::error::');

      for (const [args, expectedCode] of [
        [['--json'], 0],
        [['--strict', '--json'], 1],
      ]) {
        reset();
        await main({
          argv: args,
          env: {
            GITHUB_ACTIONS: 'true',
            GITHUB_EVENT_NAME: 'pull_request',
            BASE_SHA: '',
          },
        });
        expect(process.exitCode).toBe(expectedCode);
        expect(parseStdout()).toEqual(
          expect.objectContaining({
            strict: expectedCode === 1,
            skipped: expectedCode === 0,
          }),
        );
        expect(err.join('\n')).toContain('BASE_SHA missing for pull_request');
      }

      for (const [args, env, expectedReason] of [
        [['--base', '0'.repeat(40), '--json'], {}, 'base SHA is all zeros'],
        [
          ['--json'],
          {
            GITHUB_ACTIONS: 'true',
            GITHUB_EVENT_NAME: 'workflow_dispatch',
            BASE_SHA: '',
          },
          'no BASE_SHA for event',
        ],
      ]) {
        reset();
        await main({ argv: args, env });
        expect(process.exitCode).toBe(0);
        expect(parseStdout().skipped).toBe(true);
        expect(err.join('\n')).toContain(expectedReason);
      }

      for (const [addStrict, expectedCode, expectedSkipped] of [
        [true, 1, false],
        [false, 0, true],
      ]) {
        reset();
        await main({
          argv: [
            '--base',
            'base123',
            '--head',
            'head123',
            ...(addStrict ? ['--strict'] : []),
            '--json',
          ],
          env: { GITHUB_REPOSITORY: 'o/r' },
          fetchJsonFn: async () => {
            throw new Error('GET refused');
          },
          runGit: async () => {
            throw new Error('unexpected git');
          },
        });
        expect(process.exitCode).toBe(expectedCode);
        expect(parseStdout()).toEqual(
          expect.objectContaining({
            strict: addStrict,
            skipped: expectedSkipped,
          }),
        );
        expect(parseStdout().error).toContain('could not run');
        expect(err.join('\n')).toContain(
          addStrict ? '::error::' : '::warning::',
        );
      }
    } finally {
      console.log = realLog;
      console.error = realError;
      process.exitCode = exitBefore;
    }
  });

  it('fails explicitly when the Compare API payload has no merge base', async () => {
    await expect(
      measureDiff({
        runGit: async () => '',
        fetchJson: async () => ({}),
        repo: 'o/r',
        baseSha: 'abc',
        headSha: 'def',
      }),
    ).rejects.toThrow('compare API returned no merge base');
  });

  it('counts a same-path untracked re-creation alongside a new sibling as a net addition', () => {
    const { tmp, git, runCli } = createTempGitFixture('folder-shape-rewrite-');
    try {
      const dir = join(tmp, 'packages/core/src/rewrite');
      mkdirSync(dir, { recursive: true });
      for (let i = 1; i <= HARD_DIR_FILES; i++) {
        writeFileSync(join(dir, `h${i}.ts`), `export const h${i} = ${i};\n`);
      }
      git('add', '.');
      git('commit', '-m', 'base');

      git('rm', '--cached', 'packages/core/src/rewrite/h1.ts');
      writeFileSync(join(dir, 'h1.ts'), 'export const rewritten = 1;\n');
      writeFileSync(join(dir, 'c.ts'), 'export const c = 1;\n');

      const res = runCli(['--strict', '--json']);
      expect(res.status, res.stderr).toBe(1);
      expect(JSON.parse(res.stdout).hard).toEqual([
        expect.objectContaining({
          dir: 'packages/core/src/rewrite',
          fileCount: HARD_DIR_FILES + 1,
          netAdded: 1,
        }),
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('evaluates only the destination directory for cross-directory moves', () => {
    const { tmp, git, runCli } = createTempGitFixture('folder-shape-move-');
    try {
      const source = join(tmp, 'packages/core/src/source');
      const dest = join(tmp, 'packages/core/src/dest');
      const out = join(tmp, 'packages/core/src/out');
      mkdirSync(source, { recursive: true });
      mkdirSync(dest, { recursive: true });
      for (let i = 1; i <= HARD_DIR_FILES + 1; i++) {
        writeFileSync(join(source, `s${i}.ts`), `export const s${i} = ${i};\n`);
      }
      for (let i = 1; i <= HARD_DIR_FILES; i++) {
        writeFileSync(join(dest, `d${i}.ts`), `export const d${i} = ${i};\n`);
      }
      git('add', '.');
      git('commit', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD');

      git('checkout', '-q', '--detach', baseSha);
      git(
        'mv',
        'packages/core/src/source/s61.ts',
        'packages/core/src/dest/s61.ts',
      );
      git('commit', '-m', 'move into full directory');
      const intoDestSha = git('rev-parse', 'HEAD');
      const intoDestRes = runCli([
        '--base',
        baseSha,
        '--head',
        intoDestSha,
        '--strict',
        '--json',
      ]);
      expect(intoDestRes.status, intoDestRes.stderr).toBe(1);
      const intoDestJson = JSON.parse(intoDestRes.stdout);
      expect(intoDestJson.hard).toEqual([
        expect.objectContaining({
          dir: 'packages/core/src/dest',
          fileCount: HARD_DIR_FILES + 1,
          netAdded: 1,
        }),
      ]);
      expect(intoDestJson.green).toEqual([]);
      expect(
        [...intoDestJson.hard, ...intoDestJson.soft].map((entry) => entry.dir),
      ).not.toContain('packages/core/src/source');

      git('checkout', '-q', '--detach', baseSha);
      mkdirSync(out, { recursive: true });
      git(
        'mv',
        'packages/core/src/source/s61.ts',
        'packages/core/src/out/s61.ts',
      );
      git('commit', '-m', 'move out of full directory');
      const outDestSha = git('rev-parse', 'HEAD');
      const outRes = runCli([
        '--base',
        baseSha,
        '--head',
        outDestSha,
        '--strict',
        '--json',
      ]);
      expect(outRes.status, outRes.stderr).toBe(0);
      const outJson = JSON.parse(outRes.stdout);
      expect(outJson.hard).toEqual([]);
      expect(outJson.green).toEqual([
        { dir: 'packages/core/src/out', fileCount: 1, netAdded: 1 },
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles git typechanges, symlink deletions, symlink additions at the hard boundary, and net-shrinking directories', () => {
    const { tmp, git, runCli } = createTempGitFixture('folder-shape-edge-');
    try {
      const hardDir = join(tmp, 'packages/core/src/hard');
      const shrinkDir = join(tmp, 'packages/core/src/shrink');
      const swapDir = join(tmp, 'packages/core/src/swap');
      mkdirSync(hardDir, { recursive: true });
      mkdirSync(shrinkDir, { recursive: true });
      mkdirSync(swapDir, { recursive: true });
      for (let i = 1; i <= HARD_DIR_FILES; i++) {
        writeFileSync(
          join(hardDir, `h${i}.ts`),
          `export const h${i} = ${i};\n`,
        );
      }
      for (let i = 1; i <= 62; i++) {
        writeFileSync(
          join(shrinkDir, `s${i}.ts`),
          `export const s${i} = ${i};\n`,
        );
      }
      for (let i = 1; i <= HARD_DIR_FILES + 1; i++) {
        writeFileSync(
          join(swapDir, `w${i}.ts`),
          `export const w${i} = ${i};\n`,
        );
      }
      if (process.platform !== 'win32') {
        symlinkSync('h1.ts', join(hardDir, 'link.ts'));
      }
      git('add', '.');
      git('commit', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD');

      // A 62-file directory shrinking to 61 (delete two, add one) is net
      // negative and must stay quiet under --strict.
      git('checkout', '-q', '-b', 'shrink-head', baseSha);
      rmSync(join(shrinkDir, 's1.ts'));
      rmSync(join(shrinkDir, 's2.ts'));
      writeFileSync(join(shrinkDir, 'new.ts'), 'export const n = 1;\n');
      git('add', '-A');
      git('commit', '-m', 'shrink directory');
      const shrinkSha = git('rev-parse', 'HEAD');
      const shrinkRes = runCli([
        '--base',
        baseSha,
        '--head',
        shrinkSha,
        '--strict',
        '--json',
      ]);
      expect(shrinkRes.status, shrinkRes.stderr).toBe(0);
      expect(JSON.parse(shrinkRes.stdout)).toEqual(
        expect.objectContaining({ hard: [], soft: [], green: [] }),
      );

      // Same-dir rename is net 0 and stays out of green findings.
      git('checkout', '-q', '--detach', baseSha);
      git(
        'mv',
        'packages/core/src/shrink/s62.ts',
        'packages/core/src/shrink/s62-renamed.ts',
      );
      git('commit', '-m', 'same-dir rename');
      const renameSha = git('rev-parse', 'HEAD');
      const renameRes = runCli([
        '--base',
        baseSha,
        '--head',
        renameSha,
        '--strict',
        '--json',
      ]);
      expect(renameRes.status, renameRes.stderr).toBe(0);
      expect(JSON.parse(renameRes.stdout)).toEqual(
        expect.objectContaining({ hard: [], green: [] }),
      );

      // Positive --base=<sha> / --head=<sha> forms
      const eqRes = runCli([
        `--base=${baseSha}`,
        `--head=${renameSha}`,
        '--strict',
        '--json',
      ]);
      expect(eqRes.status, eqRes.stdout).toBe(0);
      expect(JSON.parse(eqRes.stdout).green).toEqual([]);

      // Env-driven workflow invocation (no CLI flags) measures BASE_SHA..HEAD_SHA
      git('checkout', '-q', '--detach', baseSha);
      writeFileSync(join(hardDir, 'h61.ts'), 'export const h61 = 61;\n');
      git('add', '.');
      git('commit', '-m', 'hard breadth from base');
      const hardHeadSha = git('rev-parse', 'HEAD');
      // Check out a different revision so the HEAD_SHA env value is load-bearing.
      git('checkout', '-q', '--detach', baseSha);
      const envRes = runCli([], { BASE_SHA: baseSha, HEAD_SHA: hardHeadSha });
      expect(envRes.status, envRes.stderr).toBe(0);
      expect(envRes.stdout).toContain(
        '::warning file=packages/core/src/hard/h61.ts',
      );

      if (process.platform !== 'win32') {
        // Replacing a committed symlink with a regular production file is a
        // typechange and pushes the directory to 61 regular files.
        git('checkout', '-q', '--detach', baseSha);
        rmSync(join(hardDir, 'link.ts'));
        writeFileSync(join(hardDir, 'link.ts'), 'export const link = 1;\n');
        git('add', '-A');
        git('commit', '-m', 'symlink to regular');
        const typeHeadSha = git('rev-parse', 'HEAD');
        const typeRes = runCli([
          '--base',
          baseSha,
          '--head',
          typeHeadSha,
          '--strict',
          '--json',
        ]);
        expect(typeRes.status, typeRes.stderr).toBe(1);
        expect(JSON.parse(typeRes.stdout).hard).toEqual([
          expect.objectContaining({
            dir: 'packages/core/src/hard',
            fileCount: HARD_DIR_FILES + 1,
            netAdded: 1,
          }),
        ]);

        // Deleting a symlink does not cancel adding a regular production file.
        git('checkout', '-q', '--detach', baseSha);
        rmSync(join(hardDir, 'link.ts'));
        writeFileSync(join(hardDir, 'new.ts'), 'export const n = 1;\n');
        git('add', '-A');
        git('commit', '-m', 'delete symlink add file');
        const deleteSymSha = git('rev-parse', 'HEAD');
        const deleteSymRes = runCli([
          '--base',
          baseSha,
          '--head',
          deleteSymSha,
          '--strict',
          '--json',
        ]);
        expect(deleteSymRes.status, deleteSymRes.stderr).toBe(1);
        expect(JSON.parse(deleteSymRes.stdout).hard).toEqual([
          expect.objectContaining({
            dir: 'packages/core/src/hard',
            fileCount: HARD_DIR_FILES + 1,
            netAdded: 1,
          }),
        ]);

        // Replacing a regular file with a symlink stays green: the symlink is
        // never counted as a net production addition.
        git('checkout', '-q', '--detach', baseSha);
        rmSync(join(swapDir, 'w61.ts'));
        symlinkSync('w1.ts', join(swapDir, 'w61.ts'));
        git('add', '-A');
        git('commit', '-m', 'regular to symlink');
        const reverseTypeSha = git('rev-parse', 'HEAD');
        const reverseTypeRes = runCli([
          '--base',
          baseSha,
          '--head',
          reverseTypeSha,
          '--strict',
          '--json',
        ]);
        expect(reverseTypeRes.status, reverseTypeRes.stderr).toBe(0);
        expect(JSON.parse(reverseTypeRes.stdout)).toEqual(
          expect.objectContaining({ hard: [], soft: [] }),
        );

        // Replacing a regular file with a symlink while adding another file
        // leaves the regular-file count unchanged (net 0), so --strict stays
        // green even though the directory has 61 regular files.
        git('checkout', '-q', '--detach', baseSha);
        rmSync(join(swapDir, 'w61.ts'));
        symlinkSync('w1.ts', join(swapDir, 'w61.ts'));
        writeFileSync(join(swapDir, 'w62.ts'), 'export const w62 = 62;\n');
        git('add', '-A');
        git('commit', '-m', 'regular to symlink plus file');
        const reversePlusSha = git('rev-parse', 'HEAD');
        const reversePlusRes = runCli([
          '--base',
          baseSha,
          '--head',
          reversePlusSha,
          '--strict',
          '--json',
        ]);
        expect(reversePlusRes.status, reversePlusRes.stderr).toBe(0);
        expect(JSON.parse(reversePlusRes.stdout)).toEqual(
          expect.objectContaining({ hard: [], soft: [] }),
        );

        // A symlink added to a directory that already holds 61 regular files
        // must not be treated as a new production file (untracked or committed).
        git('checkout', '-q', '--detach', baseSha);
        symlinkSync('w1.ts', join(swapDir, 'sym.ts'));
        const untrackedSymRes = runCli(['--strict', '--json']);
        expect(untrackedSymRes.status, untrackedSymRes.stderr).toBe(0);
        expect(JSON.parse(untrackedSymRes.stdout)).toEqual(
          expect.objectContaining({ hard: [], soft: [] }),
        );
        git('add', 'packages/core/src/swap/sym.ts');
        git('commit', '-m', 'add committed symlink');
        const committedSymSha = git('rev-parse', 'HEAD');
        const committedSymRes = runCli([
          '--base',
          baseSha,
          '--head',
          committedSymSha,
          '--strict',
          '--json',
        ]);
        expect(committedSymRes.status, committedSymRes.stderr).toBe(0);
        expect(JSON.parse(committedSymRes.stdout)).toEqual(
          expect.objectContaining({ hard: [], soft: [] }),
        );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('flags a deleted tracked symlink recreated as an untracked regular file', () => {
    if (process.platform === 'win32') return;
    const { tmp, git, runCli } = createTempGitFixture(
      'folder-shape-wt-symlink-',
    );
    try {
      const dir = join(tmp, 'packages/core/src/d');
      mkdirSync(dir, { recursive: true });
      for (let i = 1; i <= HARD_DIR_FILES; i++) {
        writeFileSync(join(dir, `h${i}.ts`), `export const h${i} = ${i};\n`);
      }
      symlinkSync('h1.ts', join(dir, 'link.ts'));
      git('add', '.');
      git('commit', '-m', 'base');

      git('rm', '--cached', 'packages/core/src/d/link.ts');
      rmSync(join(dir, 'link.ts'));
      writeFileSync(join(dir, 'link.ts'), 'export const link = 1;\n');

      const res = runCli(['--strict', '--json']);
      expect(res.status, res.stderr).toBe(1);
      expect(JSON.parse(res.stdout).hard).toEqual([
        expect.objectContaining({
          dir: 'packages/core/src/d',
          fileCount: HARD_DIR_FILES + 1,
          netAdded: 1,
        }),
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs --report and --report --json on the live repository within 2 seconds', () => {
    const t0 = performance.now();
    const textRes = spawnSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts/check-folder-shape.mjs'), '--report'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const elapsedMs = performance.now() - t0;
    expect(textRes.status, textRes.stderr).toBe(0);
    expect(textRes.stdout).toContain('Scanned');
    expect(elapsedMs).toBeLessThan(2000);

    const jsonStart = performance.now();
    const jsonRes = spawnSync(
      process.execPath,
      [
        resolve(REPO_ROOT, 'scripts/check-folder-shape.mjs'),
        '--report',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const jsonElapsedMs = performance.now() - jsonStart;
    expect(jsonRes.status, jsonRes.stderr).toBe(0);
    const payload = JSON.parse(jsonRes.stdout);
    expect(payload.totalFiles).toBeGreaterThan(0);
    expect(payload.totalDirs).toBeGreaterThan(0);
    expect(payload.softLimit).toBe(SOFT_DIR_FILES);
    expect(payload.hardLimit).toBe(HARD_DIR_FILES);
    expect(Array.isArray(payload.wideDirs)).toBe(true);
    expect(Array.isArray(payload.prefixFamilies)).toBe(true);
    expect(jsonElapsedMs).toBeLessThan(2000);
  });
});
