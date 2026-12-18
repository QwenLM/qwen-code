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
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ANCHORED_PREFIX_MIN_SIBLINGS,
  BYPASS_LABEL,
  GENERIC_PREFIXES,
  HARD_DIR_FILES,
  SOFT_DIR_FILES,
  UNANCHORED_PREFIX_MIN_SIBLINGS,
  buildRepoReport,
  detectPrefixFamilies,
  evaluateFolderShape,
  extractKebabPrefix,
  formatMarkdownCodeCell,
  main,
  measureDiff,
  parseLsTreeZ,
  parseNameStatusZ,
  renderAnnotations,
  renderReport,
  renderSummary,
  scanProductionDirectories,
} from '../check-folder-shape.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function makeFiles(dir, count, prefix = 'mod') {
  const files = [];
  for (let i = 1; i <= count; i++) {
    files.push(`${dir}/${prefix}${i}.ts`);
  }
  return files;
}

describe('check-folder-shape helpers', () => {
  it('extracts non-generic kebab-case prefixes and ignores generic or non-kebab names', () => {
    expect(extractKebabPrefix('packages/core/src/tools/mcp-client.ts')).toBe(
      'mcp',
    );
    expect(extractKebabPrefix('packages/core/src/tools/v2-transport.tsx')).toBe(
      'v2',
    );
    expect(extractKebabPrefix('packages/core/src/tools/single.ts')).toBe(null);
    expect(extractKebabPrefix('packages/core/src/tools/MyComponent.tsx')).toBe(
      null,
    );
    expect(extractKebabPrefix('packages/core/src/tools/foo-.ts')).toBe(null);
    expect(extractKebabPrefix('packages/core/src/tools/-foo.ts')).toBe(null);
    expect(extractKebabPrefix('packages/core/src/tools/a-foo.ts')).toBe(null);
    expect(extractKebabPrefix('packages/core/src/tools/foo--bar.ts')).toBe(
      null,
    );

    for (const generic of ['use', 'get', 'set', 'index']) {
      expect(GENERIC_PREFIXES.has(generic)).toBe(true);
      expect(
        extractKebabPrefix(`packages/core/src/hooks/${generic}-something.ts`),
      ).toBe(null);
    }
  });

  it('detects anchored (>=3 siblings) and unanchored (>=4 siblings) prefix families and respects addedFiles scope', () => {
    const dir = 'packages/core/src/sample';

    // Below thresholds: anchored + 2 siblings, unanchored + 3 siblings, generic prefix
    expect(
      detectPrefixFamilies([
        `${dir}/alpha.ts`,
        `${dir}/alpha-one.ts`,
        `${dir}/alpha-two.ts`,
        `${dir}/beta-one.ts`,
        `${dir}/beta-two.ts`,
        `${dir}/beta-three.ts`,
        `${dir}/use-one.ts`,
        `${dir}/use-two.ts`,
        `${dir}/use-three.ts`,
        `${dir}/use-four.ts`,
      ]),
    ).toEqual([]);

    // At thresholds: anchored + 3 siblings, unanchored + 4 siblings
    const files = [
      `${dir}/alpha.ts`,
      `${dir}/alpha-one.ts`,
      `${dir}/alpha-two.ts`,
      `${dir}/alpha-three.ts`,
      `${dir}/beta-one.ts`,
      `${dir}/beta-two.ts`,
      `${dir}/beta-three.ts`,
      `${dir}/beta-four.ts`,
      `${dir}/other.ts`,
    ];

    const allFamilies = detectPrefixFamilies(files);
    expect(allFamilies).toHaveLength(2);
    expect(allFamilies[0]).toEqual(
      expect.objectContaining({
        prefix: 'alpha',
        anchored: true,
        siblingsCount: ANCHORED_PREFIX_MIN_SIBLINGS,
        totalCount: 4,
        suggestion: 'alpha/',
      }),
    );
    expect(allFamilies[1]).toEqual(
      expect.objectContaining({
        prefix: 'beta',
        anchored: false,
        siblingsCount: UNANCHORED_PREFIX_MIN_SIBLINGS,
        totalCount: 4,
        suggestion: 'beta/',
      }),
    );

    // Scoped to addedFiles: unrelated addition does not flag existing families
    expect(
      detectPrefixFamilies(files, { addedFiles: [`${dir}/other.ts`] }),
    ).toEqual([]);

    // Adding the anchor file triggers the anchored family
    const anchorTriggered = detectPrefixFamilies(files, {
      addedFiles: [`${dir}/alpha.ts`],
    });
    expect(anchorTriggered.map((f) => f.prefix)).toEqual(['alpha']);
    expect(anchorTriggered[0].addedMembers).toEqual([`${dir}/alpha.ts`]);

    // Prefix matching the enclosing directory name (singular/plural, compound,
    // camelCase, or package name above `src`) is skipped to avoid redundant folders
    for (const [dirPath, prefix] of [
      ['packages/cli/src/ui/voice', 'voice'],
      ['packages/core/src/goals', 'goal'],
      ['packages/core/src/memories', 'memory'],
      ['packages/web-shell/client/components/event-inbox', 'event'],
      ['packages/core/src/core/openaiResponsesContentGenerator', 'responses'],
      ['packages/channels/dws/src', 'dws'],
      ['packages/core/src/tools', 'managed-tool'],
      ['packages/core/src/tracker', 'goal-tracker'],
    ]) {
      expect(
        detectPrefixFamilies(
          ['a', 'b', 'c', 'd'].map((n) => `${dirPath}/${prefix}-${n}.ts`),
          { dirPath },
        ),
        dirPath,
      ).toEqual([]);
    }

    // Multi-segment shared prefixes suggest the tightest folder name (e.g. pr-watch/)
    const multi = detectPrefixFamilies([
      `${dir}/pr-watch-config.ts`,
      `${dir}/pr-watch-deps.ts`,
      `${dir}/pr-watch-drain.ts`,
      `${dir}/pr-watch-hosts.ts`,
    ]);
    expect(multi).toEqual([
      expect.objectContaining({
        prefix: 'pr-watch',
        anchored: false,
        siblingsCount: 4,
        totalCount: 4,
        suggestion: 'pr-watch/',
      }),
    ]);

    // A multi-segment family with anchor + only 2 siblings stays below threshold
    expect(
      detectPrefixFamilies([
        `${dir}/foo-bar.ts`,
        `${dir}/foo-bar.tsx`,
        `${dir}/foo-bar-a.ts`,
        `${dir}/foo-bar-b.ts`,
      ]),
    ).toEqual([]);
  });

  it('classifies net-added directories into green, soft, hard, and prefixFamilies and ignores non-production files', () => {
    const res = evaluateFolderShape([
      // Green: 10 files, net +1
      {
        dir: 'packages/core/src/small',
        addedFiles: ['packages/core/src/small/mod10.ts'],
        deletedFiles: [],
        filesAfter: makeFiles('packages/core/src/small', 10),
      },
      // Soft: 41 files (> SOFT_DIR_FILES), net +1
      {
        dir: 'packages/core/src/softdir',
        addedFiles: ['packages/core/src/softdir/mod41.ts'],
        deletedFiles: [],
        filesAfter: makeFiles('packages/core/src/softdir', SOFT_DIR_FILES + 1),
      },
      // Hard: 61 files (> HARD_DIR_FILES), net +1
      {
        dir: 'packages/core/src/harddir',
        addedFiles: ['packages/core/src/harddir/mod61.ts'],
        deletedFiles: [],
        filesAfter: makeFiles('packages/core/src/harddir', HARD_DIR_FILES + 1),
      },
      // Same-directory rename / net 0 in an oversized directory -> skipped
      {
        dir: 'packages/core/src/renamed',
        addedFiles: ['packages/core/src/renamed/new.ts'],
        deletedFiles: ['packages/core/src/renamed/old.ts'],
        filesAfter: makeFiles('packages/core/src/renamed', HARD_DIR_FILES + 5),
      },
      // Only non-production files added -> net 0, skipped
      {
        dir: 'packages/core/src/tests-only',
        addedFiles: [
          'packages/core/src/tests-only/a.test.ts',
          'packages/core/src/tests-only/b.d.ts',
        ],
        deletedFiles: [],
        filesAfter: makeFiles(
          'packages/core/src/tests-only',
          HARD_DIR_FILES + 5,
        ),
      },
      // Prefix-family clustering in a small directory
      {
        dir: 'packages/core/src/clustered',
        addedFiles: ['packages/core/src/clustered/widget-four.ts'],
        deletedFiles: [],
        filesAfter: [
          'packages/core/src/clustered/widget-one.ts',
          'packages/core/src/clustered/widget-two.ts',
          'packages/core/src/clustered/widget-three.ts',
          'packages/core/src/clustered/widget-four.ts',
          'packages/core/src/clustered/widget-four.test.ts',
        ],
      },
    ]);

    expect(res.green.map((d) => d.dir)).toEqual(['packages/core/src/small']);
    expect(res.soft.map((d) => d.dir)).toEqual(['packages/core/src/softdir']);
    expect(res.hard.map((d) => d.dir)).toEqual(['packages/core/src/harddir']);
    expect(res.prefixFamilies).toHaveLength(1);
    expect(res.prefixFamilies[0]).toEqual(
      expect.objectContaining({
        dir: 'packages/core/src/clustered',
        prefix: 'widget',
        totalCount: 4,
        suggestion: 'widget/',
      }),
    );
  });

  it('parses NUL-delimited ls-tree (regular blobs only) and name-status (including R/C and POSIX backslashes)', () => {
    const raw =
      '040000 tree deadbeef\tpackages/core/src/memory/__fixtures__\0' +
      '100644 blob 11111111\tpackages/core/src/memory/live.ts\0' +
      '100755 blob 11111112\tpackages/core/src/memory/exec.ts\0' +
      '120000 blob 11111113\tpackages/core/src/memory/symlink.ts\0' +
      '100644 blob 22222222\tpackages/core/src/memory/live.test.ts\0' +
      '100644 blob 33333333\tpackages/core/src/memory/types.d.ts\0' +
      '100644 blob 44444444\tpackages/core/src/memory/panel.tsx\0';
    expect(parseLsTreeZ(raw)).toEqual([
      'packages/core/src/memory/live.ts',
      'packages/core/src/memory/exec.ts',
      'packages/core/src/memory/panel.tsx',
    ]);

    const nameStatus = parseNameStatusZ(
      'R100\0packages/core/src/a/old.ts\0packages/core/src/a/new.ts\0' +
        'C100\0packages/core/src/a/src.ts\0packages/core/src/b/copy.ts\0' +
        'A\0packages/core/src/a/bs\\file.ts\0',
    );
    expect([...nameStatus.entries()]).toEqual([
      ['packages/core/src/a/old.ts', 'D'],
      ['packages/core/src/a/new.ts', 'A'],
      ['packages/core/src/b/copy.ts', 'A'],
      ['packages/core/src/a/bs\\file.ts', 'A'],
    ]);
  });

  it('escapes pipes, backticks, and newlines in Markdown summary cells', () => {
    expect(formatMarkdownCodeCell('packages/core/src/a|b`c\ndir/')).toBe(
      '``packages/core/src/a\\|b`c\\ndir/``',
    );
    const hostile = renderSummary(
      {
        hard: [
          {
            dir: 'packages/core/src/a|b`c\ninjected',
            fileCount: HARD_DIR_FILES + 1,
            netAdded: 1,
            addedFiles: [],
            sampleFile: 'packages/core/src/a|b`c\ninjected/x.ts',
          },
        ],
        soft: [],
        prefixFamilies: [],
        green: [],
      },
      { strict: true },
    );
    const tableRows = hostile
      .split('\n')
      .filter((line) => line.startsWith('|'));
    expect(tableRows).toHaveLength(3);
    expect(tableRows[2]).toContain('``packages/core/src/a\\|b`c\\ninjected/``');
  });

  it('renders advisory, strict blocking, and bypassed annotations and summaries', () => {
    const result = evaluateFolderShape([
      {
        dir: 'packages/core/src/harddir',
        addedFiles: ['packages/core/src/harddir/mod61.ts'],
        deletedFiles: [],
        filesAfter: makeFiles('packages/core/src/harddir', HARD_DIR_FILES + 1),
      },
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

    // Default (non-strict) emits warnings only
    const advisoryAnnotations = renderAnnotations(result);
    expect(advisoryAnnotations[0]).toMatch(/^::warning /);
    expect(advisoryAnnotations[1]).toMatch(/^::warning /);
    expect(advisoryAnnotations[2]).toMatch(
      /^::warning .*Consider grouping these modules under 'packages\/core\/src\/clustered\/sync\/'/,
    );
    expect(renderSummary(result)).toContain('| Advisory |');
    expect(renderSummary(result)).not.toContain('| Blocked |');

    // Strict mode turns hard breadth into error/Blocked
    const strictAnnotations = renderAnnotations(result, { strict: true });
    expect(strictAnnotations[0]).toMatch(
      /^::error file=packages\/core\/src\/harddir\/mod61\.ts,line=1,title=Production directory breadth limit::.*large-file-approved/,
    );
    expect(strictAnnotations[1]).toMatch(/^::warning /);
    expect(strictAnnotations[2]).toMatch(/^::warning /);
    expect(renderSummary(result, { strict: true })).toContain('| Blocked |');

    // Strict + bypassed downgrades hard breadth to warning/Bypassed
    const bypassedAnnotations = renderAnnotations(result, {
      strict: true,
      bypassed: true,
    });
    expect(bypassedAnnotations[0]).toMatch(
      /^::warning .*Production directory breadth limit \(bypassed\)::.*large-file-approved/,
    );
    expect(renderSummary(result, { strict: true, bypassed: true })).toContain(
      '| Bypassed |',
    );

    expect(
      renderSummary({ hard: [], soft: [], prefixFamilies: [], green: [] }),
    ).toBe('');
  });

  it('scans configured source roots for report mode and throws on missing roots', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'folder-shape-walk-'));
    try {
      mkdirSync(join(tmp, 'packages/core/src/mod'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/__tests__'), { recursive: true });
      for (const name of [
        'item-a.ts',
        'item-b.ts',
        'item-c.ts',
        'item-d.ts',
        'item-a.test.ts',
      ]) {
        writeFileSync(join(tmp, 'packages/core/src/mod', name), 'export {};\n');
      }
      writeFileSync(
        join(tmp, 'packages/core/src/__tests__/ignored.ts'),
        'export {};\n',
      );
      if (process.platform !== 'win32') {
        symlinkSync(
          join(tmp, 'packages/core/src/mod'),
          join(tmp, 'packages/core/src/mod/loop'),
        );
        symlinkSync('item-a.ts', join(tmp, 'packages/core/src/mod/item-e.ts'));
      }

      const byDir = scanProductionDirectories(tmp, ['packages/core/src']);
      expect(byDir.get('packages/core/src/mod')).toEqual([
        'packages/core/src/mod/item-a.ts',
        'packages/core/src/mod/item-b.ts',
        'packages/core/src/mod/item-c.ts',
        'packages/core/src/mod/item-d.ts',
      ]);

      const report = buildRepoReport(byDir);
      expect(report.totalFiles).toBe(4);
      expect(report.totalDirs).toBe(1);
      expect(report.wideDirs).toEqual([]);
      expect(report.prefixFamilies).toHaveLength(1);
      expect(renderReport(report)).toContain(
        'packages/core/src/mod/item-*  ->  item/',
      );

      expect(() =>
        scanProductionDirectories(tmp, ['packages/missing/src']),
      ).toThrow('Configured source root does not exist');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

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

describe('check-folder-shape git integration', () => {
  it('verifies green, soft advisory, hard strict/bypass, prefix-family, non-production ignore, and no-addition skip in a temporary git repo', async () => {
    const { tmp, git, runCli } = createTempGitFixture('folder-shape-git-');
    try {
      for (const dir of ['small', 'soft', 'hard', 'family']) {
        mkdirSync(join(tmp, 'packages/core/src', dir), { recursive: true });
      }
      writeFileSync(
        join(tmp, 'packages/core/src/small/a.ts'),
        'export const a = 1;\n',
      );
      for (let i = 1; i <= SOFT_DIR_FILES; i++) {
        writeFileSync(
          join(tmp, `packages/core/src/soft/s${i}.ts`),
          `export const s${i} = ${i};\n`,
        );
      }
      for (let i = 1; i <= HARD_DIR_FILES; i++) {
        writeFileSync(
          join(tmp, `packages/core/src/hard/h${i}.ts`),
          `export const h${i} = ${i};\n`,
        );
      }
      for (const name of ['cache.ts', 'cache-a.ts', 'cache-b.ts']) {
        writeFileSync(
          join(tmp, 'packages/core/src/family', name),
          'export {};\n',
        );
      }
      git('add', '.');
      git('commit', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD');

      // 1. No added production files (edit existing + add test/d.ts/fixtures) -> skipped & green
      writeFileSync(
        join(tmp, 'packages/core/src/hard/h1.ts'),
        'export const h1 = 999;\n',
      );
      writeFileSync(
        join(tmp, 'packages/core/src/hard/h1.test.ts'),
        'export {};\n',
      );
      writeFileSync(
        join(tmp, 'packages/core/src/hard/types.d.ts'),
        'export type T = string;\n',
      );
      mkdirSync(join(tmp, 'packages/core/src/hard/fixtures'), {
        recursive: true,
      });
      writeFileSync(
        join(tmp, 'packages/core/src/hard/fixtures/sample.ts'),
        'export {};\n',
      );
      git('add', '.');
      git('commit', '-m', 'no net production additions');
      const noAddSha = git('rev-parse', 'HEAD');

      const noAddRes = runCli([
        '--base',
        baseSha,
        '--head',
        noAddSha,
        '--strict',
      ]);
      expect(noAddRes.status, noAddRes.stderr).toBe(0);
      expect(noAddRes.stdout).toContain('no net-added production directories');

      // 2. Green: net-added file in small directory (2 <= 40, no prefix family)
      writeFileSync(
        join(tmp, 'packages/core/src/small/b.ts'),
        'export const b = 2;\n',
      );
      git('add', '.');
      git('commit', '-m', 'green addition');
      const greenSha = git('rev-parse', 'HEAD');

      const greenRes = runCli([
        '--base',
        noAddSha,
        '--head',
        greenSha,
        '--strict',
      ]);
      expect(greenRes.status, greenRes.stderr).toBe(0);
      expect(greenRes.stdout).toContain('Folder shape check passed');

      // 3. Soft advisory: directory crosses SOFT_DIR_FILES (40 -> 41)
      writeFileSync(
        join(tmp, 'packages/core/src/soft/s41.ts'),
        'export const s41 = 41;\n',
      );
      git('add', '.');
      git('commit', '-m', 'soft breadth');
      const softSha = git('rev-parse', 'HEAD');

      const softRes = runCli([
        '--base',
        greenSha,
        '--head',
        softSha,
        '--strict',
      ]);
      expect(softRes.status, softRes.stderr).toBe(0);
      expect(softRes.stdout).toContain(
        '::warning file=packages/core/src/soft/s41.ts',
      );
      expect(softRes.stdout).toContain('| Advisory |');

      // 4. Hard breadth: directory crosses HARD_DIR_FILES (60 -> 61). A base
      // branch tip that already adds the same file makes the Compare API merge
      // base (softSha) differ from the PR's --base argument (baseTipSha).
      git('checkout', '-q', '-b', 'base-tip', softSha);
      writeFileSync(
        join(tmp, 'packages/core/src/hard/h61.ts'),
        'export const h61 = 61;\n',
      );
      git('add', '.');
      git('commit', '-m', 'base tip adds h61');
      const baseTipSha = git('rev-parse', 'HEAD');
      git('checkout', '-q', 'main');

      writeFileSync(
        join(tmp, 'packages/core/src/hard/h61.ts'),
        'export const h61 = 61;\n',
      );
      git('add', '.');
      git('commit', '-m', 'hard breadth');
      const hardSha = git('rev-parse', 'HEAD');

      // Default mode: advisory only (exit 0)
      const hardAdvisoryRes = runCli(['--base', softSha, '--head', hardSha]);
      expect(hardAdvisoryRes.status, hardAdvisoryRes.stderr).toBe(0);
      expect(hardAdvisoryRes.stdout).toContain(
        '::warning file=packages/core/src/hard/h61.ts',
      );
      expect(hardAdvisoryRes.stdout).toContain('| Advisory |');

      // Strict mode: blocks with exit 1
      const hardStrictRes = runCli([
        '--base',
        softSha,
        '--head',
        hardSha,
        '--strict',
      ]);
      expect(hardStrictRes.status).toBe(1);
      expect(hardStrictRes.stdout).toContain(
        '::error file=packages/core/src/hard/h61.ts',
      );
      expect(hardStrictRes.stdout).toContain(BYPASS_LABEL);

      // Env-driven workflow invocation (no CLI flags) measures BASE_SHA..HEAD_SHA
      const envMeasuredRes = runCli([], {
        BASE_SHA: softSha,
        HEAD_SHA: hardSha,
      });
      expect(envMeasuredRes.status, envMeasuredRes.stderr).toBe(0);
      expect(envMeasuredRes.stdout).toContain(
        '::warning file=packages/core/src/hard/h61.ts',
      );

      // 5. Prefix-family clustering: adding cache-c.ts completes cache.ts + 3 cache-*.ts
      writeFileSync(
        join(tmp, 'packages/core/src/family/cache-c.ts'),
        'export {};\n',
      );
      git('add', '.');
      git('commit', '-m', 'prefix family');
      const familySha = git('rev-parse', 'HEAD');

      const familyRes = runCli([
        '--base',
        hardSha,
        '--head',
        familySha,
        '--strict',
      ]);
      expect(familyRes.status, familyRes.stderr).toBe(0);
      expect(familyRes.stdout).toContain('Prefix-family clustering');
      expect(familyRes.stdout).toContain('packages/core/src/family/cache/');

      // 6. --head naming an earlier commit measures that revision, not current working tree
      rmSync(join(tmp, 'packages/core/src/hard/h61.ts'));
      git('add', '-A');
      git('commit', '-m', 'remove h61');

      const historicalRes = runCli([
        '--base',
        softSha,
        '--head',
        hardSha,
        '--strict',
        '--json',
      ]);
      expect(historicalRes.status).toBe(1);
      expect(JSON.parse(historicalRes.stdout).hard).toEqual([
        expect.objectContaining({
          dir: 'packages/core/src/hard',
          fileCount: HARD_DIR_FILES + 1,
          netAdded: 1,
        }),
      ]);

      // 7. Working-tree mode (no --base) inspects untracked production files
      writeFileSync(
        join(tmp, 'packages/core/src/hard/untracked61.ts'),
        'export {};\n',
      );
      const wtRes = runCli(['--strict', '--json']);
      expect(wtRes.status).toBe(1);
      expect(JSON.parse(wtRes.stdout).hard).toEqual([
        expect.objectContaining({
          dir: 'packages/core/src/hard',
          fileCount: HARD_DIR_FILES + 1,
        }),
      ]);
      rmSync(join(tmp, 'packages/core/src/hard/untracked61.ts'));

      // 8. Bypass label in --strict mode + Compare API preference via main()
      const exitCodeBefore = process.exitCode;
      const realLog = console.log;
      const logged = [];
      try {
        console.log = (...args) => logged.push(args.join(' '));
        process.exitCode = 0;
        const apiPaths = [];
        const gitCalls = [];
        await main({
          argv: ['--base', baseTipSha, '--head', hardSha, '--strict'],
          env: { PR_NUMBER: '77', GITHUB_REPOSITORY: 'o/r' },
          repoRoot: tmp,
          runGit: async (...args) => {
            gitCalls.push(args[0]);
            return git(...args);
          },
          fetchJsonFn: async (apiPath) => {
            apiPaths.push(apiPath);
            if (apiPath.includes('/compare/')) {
              return { merge_base_commit: { sha: softSha } };
            }
            return { labels: [{ name: BYPASS_LABEL }] };
          },
        });
        expect(process.exitCode).toBe(0);
        expect(logged.join('\n')).toContain('| Bypassed |');
        expect(apiPaths[0]).toBe(
          `/repos/o/r/compare/${baseTipSha}...${hardSha}?per_page=1`,
        );
        expect(gitCalls).not.toContain('merge-base');

        // A Compare API payload without a merge base fails explicitly
        await expect(
          measureDiff({
            runGit: async (...args) => git(...args),
            fetchJson: async () => ({}),
            repo: 'o/r',
            baseSha: baseTipSha,
            headSha: hardSha,
          }),
        ).rejects.toThrow('compare API returned no merge base');

        // Positive --base=<sha> / --head=<sha> forms
        const eqRes = runCli([
          `--base=${noAddSha}`,
          `--head=${greenSha}`,
          '--strict',
          '--json',
        ]);
        expect(eqRes.status, eqRes.stdout).toBe(0);
        expect(JSON.parse(eqRes.stdout).green).toEqual([
          {
            dir: 'packages/core/src/small',
            fileCount: 2,
            netAdded: 1,
          },
        ]);

        // Direct measureDiff returns exact counts without needing working-tree files
        const measured = await measureDiff({
          runGit: async (...args) => git(...args),
          baseSha: softSha,
          headSha: hardSha,
        });
        expect(measured.result.hard).toHaveLength(1);
        expect(measured.result.hard[0].fileCount).toBe(HARD_DIR_FILES + 1);
      } finally {
        console.log = realLog;
        process.exitCode = exitCodeBefore;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles adversarial git/fs/CI edge cases: rename/copy/delete, spaces, backslashes, symlinks, detached HEAD, empty diff, shallow clone, missing BASE_SHA, API failures, and bad CLI flags', async () => {
    const { tmp, git, runCli } = createTempGitFixture('folder-shape-adv-');
    try {
      mkdirSync(join(tmp, 'packages/core/src/hard'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/with space'), { recursive: true });
      for (let i = 1; i <= HARD_DIR_FILES; i++) {
        writeFileSync(
          join(tmp, `packages/core/src/hard/h${i}.ts`),
          `export const h${i} = ${i};\n`,
        );
      }
      writeFileSync(
        join(tmp, 'packages/core/src/with space/alpha.ts'),
        'export const a = 1;\n',
      );
      git('add', '.');
      git('commit', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD');

      // Empty diff -> green
      const emptyRes = runCli([
        '--base',
        baseSha,
        '--head',
        baseSha,
        '--strict',
      ]);
      expect(emptyRes.status, emptyRes.stderr).toBe(0);
      expect(emptyRes.stdout).toContain('no net-added production directories');

      // Same-dir rename in 60-file dir (even with diff.renames=copies) -> net 0
      git('config', 'diff.renames', 'copies');
      git(
        'mv',
        'packages/core/src/hard/h1.ts',
        'packages/core/src/hard/h1-renamed.ts',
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
      const renameJson = JSON.parse(renameRes.stdout);
      expect(renameJson.hard).toEqual([]);
      expect(renameJson.green.map((d) => d.dir)).not.toContain(
        'packages/core/src/hard',
      );

      // Copy into 60-file dir + spaces in path -> hard blocks & spaced dir measured
      copyFileSync(
        join(tmp, 'packages/core/src/hard/h2.ts'),
        join(tmp, 'packages/core/src/hard/h2-copy.ts'),
      );
      writeFileSync(
        join(tmp, 'packages/core/src/with space/beta.ts'),
        'export const b = 2;\n',
      );
      git('add', '.');
      git('commit', '-m', 'copy + space');
      const copySha = git('rev-parse', 'HEAD');
      const summaryFile = join(tmp, 'step-summary.md');
      const copyRes = runCli(
        ['--base', renameSha, '--head', copySha, '--strict'],
        { GITHUB_STEP_SUMMARY: summaryFile },
      );
      expect(copyRes.status).toBe(1);
      expect(readFileSync(summaryFile, 'utf8')).toContain(
        '`packages/core/src/hard/`',
      );
      const copyJson = JSON.parse(
        runCli(['--base', renameSha, '--head', copySha, '--json']).stdout,
      );
      expect(copyJson.green).toContainEqual({
        dir: 'packages/core/src/with space',
        fileCount: 2,
        netAdded: 1,
      });

      // Shallow clone missing baseSha: advisory warns (exit 0), strict fails (exit 1)
      const shallow = mkdtempSync(join(tmpdir(), 'folder-shape-shallow-'));
      try {
        execFileSync(
          'git',
          ['clone', '-q', '--depth=1', pathToFileURL(tmp).href, shallow],
          {
            encoding: 'utf8',
          },
        );
        const shallowAdv = spawnSync(
          process.execPath,
          [join(shallow, 'scripts/check-folder-shape.mjs'), '--base', baseSha],
          { cwd: shallow, encoding: 'utf8', env: cleanTestEnv() },
        );
        expect(shallowAdv.status).toBe(0);
        expect(shallowAdv.stdout).toContain('::warning::');
        const shallowStrict = spawnSync(
          process.execPath,
          [
            join(shallow, 'scripts/check-folder-shape.mjs'),
            '--base',
            baseSha,
            '--strict',
          ],
          { cwd: shallow, encoding: 'utf8', env: cleanTestEnv() },
        );
        expect(shallowStrict.status).toBe(1);
        expect(shallowStrict.stdout).toContain('::error::');
      } finally {
        rmSync(shallow, { recursive: true, force: true });
      }

      // Detached HEAD works cleanly in diff & working-tree modes
      git('checkout', '-q', '--detach', renameSha);
      expect(runCli(['--base', baseSha, '--strict']).status).toBe(0);

      // Committed & untracked symlinks excluded; POSIX backslashes do not evade guard
      if (process.platform !== 'win32') {
        symlinkSync('h2.ts', join(tmp, 'packages/core/src/hard/sym61.ts'));
        expect(runCli(['--strict']).status).toBe(0);
        git('add', 'packages/core/src/hard/sym61.ts');
        git('commit', '-m', 'add symlink');
        const symSha = git('rev-parse', 'HEAD');
        expect(
          runCli(['--base', renameSha, '--head', symSha, '--strict']).status,
        ).toBe(0);

        git('checkout', '-q', '--detach', renameSha);
        writeFileSync(
          join(tmp, 'packages/core/src/hard/h\\61.ts'),
          'export const bs = 1;\n',
        );
        git('add', '.');
        git('commit', '-m', 'backslash file');
        const bsSha = git('rev-parse', 'HEAD');
        const bsRes = runCli([
          '--base',
          renameSha,
          '--head',
          bsSha,
          '--strict',
          '--json',
        ]);
        expect(bsRes.status).toBe(1);
        expect(JSON.parse(bsRes.stdout).hard[0]).toEqual(
          expect.objectContaining({
            dir: 'packages/core/src/hard',
            fileCount: HARD_DIR_FILES + 1,
          }),
        );
      }

      // Missing BASE_SHA in CI pull_request: advisory warns (exit 0), strict fails (exit 1)
      const ciEnv = {
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        BASE_SHA: '',
        HEAD_SHA: copySha,
      };
      const missAdv = runCli([], ciEnv);
      expect(missAdv.status).toBe(0);
      expect(missAdv.stdout).toContain('::warning::');
      const missStrict = runCli(['--strict'], ciEnv);
      expect(missStrict.status).toBe(1);
      expect(missStrict.stdout).toContain('::error::');

      // Zero SHA skips cleanly even in strict mode; malformed CLI flags exit 1
      expect(
        runCli(['--strict'], { ...ciEnv, BASE_SHA: '0'.repeat(40) }).status,
      ).toBe(0);
      expect(runCli(['--base', '--strict']).status).toBe(1);
      expect(runCli(['--base=-bad']).status).toBe(1);
      expect(runCli(['--unknown-flag']).status).toBe(1);

      // In-process API failure degradation & hasBypassLabel fail-closed under --strict
      const exitBefore = process.exitCode;
      const realLog = console.log;
      const logged = [];
      try {
        console.log = (...args) => logged.push(args.join(' '));

        process.exitCode = 0;
        await main({
          argv: ['--base', renameSha, '--head', copySha],
          env: { GITHUB_REPOSITORY: 'o/r' },
          repoRoot: tmp,
          runGit: async (...args) => git(...args),
          fetchJsonFn: async () => {
            throw new Error('502 Bad Gateway');
          },
        });
        expect(process.exitCode).toBe(0);
        expect(logged.join('\n')).toContain('::warning::');

        logged.length = 0;
        process.exitCode = 0;
        await main({
          argv: ['--base', renameSha, '--head', copySha, '--strict'],
          env: { PR_NUMBER: '9', GITHUB_REPOSITORY: 'o/r' },
          repoRoot: tmp,
          runGit: async (...args) => git(...args),
          fetchJsonFn: async (apiPath) => {
            if (apiPath.includes('/compare/')) {
              return { merge_base_commit: { sha: renameSha } };
            }
            throw new Error('503 Service Unavailable');
          },
        });
        expect(process.exitCode).toBe(1);
        expect(logged.join('\n')).toContain('could not check PR labels');

        // Directory replaced by a file (ENOTDIR) in working-tree listing returns empty cleanly
        writeFileSync(join(tmp, 'packages/core/src/not-a-dir'), 'file\n');
        logged.length = 0;
        process.exitCode = 0;
        await main({
          argv: ['--strict'],
          env: {},
          repoRoot: tmp,
          runGit: async (...args) => {
            if (args[0] === 'rev-parse') return renameSha;
            if (args[0] === 'diff')
              return 'A\0packages/core/src/not-a-dir/x.ts\0';
            return '';
          },
        });
        expect(process.exitCode).toBe(0);
      } finally {
        console.log = realLog;
        process.exitCode = exitBefore;
      }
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

    const jsonRes = spawnSync(
      process.execPath,
      [
        resolve(REPO_ROOT, 'scripts/check-folder-shape.mjs'),
        '--report',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(jsonRes.status, jsonRes.stderr).toBe(0);
    const payload = JSON.parse(jsonRes.stdout);
    expect(payload.totalFiles).toBeGreaterThan(0);
    expect(payload.totalDirs).toBeGreaterThan(0);
    expect(payload.softLimit).toBe(SOFT_DIR_FILES);
    expect(payload.hardLimit).toBe(HARD_DIR_FILES);
    expect(Array.isArray(payload.wideDirs)).toBe(true);
    expect(Array.isArray(payload.prefixFamilies)).toBe(true);
  });
});
