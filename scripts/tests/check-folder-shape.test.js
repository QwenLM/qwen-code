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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  main,
  measureDiff,
  parseLsTreeZ,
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

    // Prefix matching the enclosing directory name is skipped to avoid suggesting dir/dir/
    expect(
      detectPrefixFamilies(
        [
          'packages/cli/src/ui/voice/voice-a.ts',
          'packages/cli/src/ui/voice/voice-b.ts',
          'packages/cli/src/ui/voice/voice-c.ts',
          'packages/cli/src/ui/voice/voice-d.ts',
        ],
        { dirName: 'voice' },
      ),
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

  it('parses NUL-delimited git ls-tree output keeping only production blobs', () => {
    const raw =
      '040000 tree deadbeef\tpackages/core/src/memory/__fixtures__\0' +
      '100644 blob 11111111\tpackages/core/src/memory/live.ts\0' +
      '100644 blob 22222222\tpackages/core/src/memory/live.test.ts\0' +
      '100644 blob 33333333\tpackages/core/src/memory/types.d.ts\0' +
      '100644 blob 44444444\tpackages/core/src/memory/panel.tsx\0';
    expect(parseLsTreeZ(raw)).toEqual([
      'packages/core/src/memory/live.ts',
      'packages/core/src/memory/panel.tsx',
    ]);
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

describe('check-folder-shape git integration', () => {
  it('verifies green, soft advisory, hard strict/bypass, prefix-family, non-production ignore, and no-addition skip in a temporary git repo', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'folder-shape-git-'));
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
        {
          cwd: tmp,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_ACTIONS: '',
            BASE_SHA: '',
            HEAD_SHA: '',
            PR_NUMBER: '',
            GITHUB_STEP_SUMMARY: '',
            ...env,
          },
        },
      );

    try {
      mkdirSync(join(tmp, 'scripts'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/small'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/soft'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/hard'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/family'), { recursive: true });
      copyFileSync(
        resolve(REPO_ROOT, 'scripts/ts-file-size-ratchet.mjs'),
        join(tmp, 'scripts/ts-file-size-ratchet.mjs'),
      );
      copyFileSync(
        resolve(REPO_ROOT, 'scripts/check-folder-shape.mjs'),
        join(tmp, 'scripts/check-folder-shape.mjs'),
      );

      git('init', '-b', 'main');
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

      // 4. Hard breadth: directory crosses HARD_DIR_FILES (60 -> 61)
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
          argv: ['--base', softSha, '--head', hardSha, '--strict'],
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
          `/repos/o/r/compare/${softSha}...${hardSha}?per_page=1`,
        );
        expect(gitCalls).not.toContain('merge-base');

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
    expect(textRes.stdout).toContain('Wide directories:');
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
