/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STEP,
  computeRatchetUpdate,
  formatMarkdownReport,
  stepCeiling,
} from '../ratchet-step-down.mjs';
import {
  SOURCE_ROOTS,
  evaluateRatchet,
  loadDefaultManifest,
  measureProductionFiles,
} from '../ts-file-size-ratchet.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const manifestWith = (pins, globalMaxLines = 100000) => ({
  largeFileThreshold: 5000,
  globalMaxLines,
  pins,
});

const sizesOf = (entries) => new Map(Object.entries(entries));

// A throwaway repository the real CLI can run against: both scripts resolve
// their repo root from their own location, so copying them into scripts/ is
// what points them at the fixture instead of this checkout.
function fixtureRepo({ files, manifest }) {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-step-down-'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  for (const sourceRoot of SOURCE_ROOTS) {
    mkdirSync(join(root, sourceRoot), { recursive: true });
  }
  for (const name of ['ts-file-size-ratchet.mjs', 'ratchet-step-down.mjs']) {
    copyFileSync(
      resolve(REPO_ROOT, 'scripts', name),
      join(root, 'scripts', name),
    );
  }
  for (const [file, lines] of Object.entries(files)) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export const x = 1;\n'.repeat(lines));
  }
  writeFileSync(
    join(root, 'scripts/ts-file-size-ratchet.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return root;
}

function runCli(root, args = []) {
  return spawnSync(
    process.execPath,
    [join(root, 'scripts', 'ratchet-step-down.mjs'), ...args],
    { cwd: root, encoding: 'utf8' },
  );
}

const readManifest = (root) =>
  JSON.parse(
    readFileSync(join(root, 'scripts/ts-file-size-ratchet.json'), 'utf8'),
  );

// Backdate the manifest so "did the CLI write?" is answered by the timestamp
// rather than by content equality, which cannot see a no-op rewrite.
function backdate(root) {
  utimesSync(
    join(root, 'scripts/ts-file-size-ratchet.json'),
    new Date(0),
    new Date(0),
  );
}

describe('stepCeiling', () => {
  it('is a 50-line step by default', () => {
    expect(DEFAULT_STEP).toBe(50);
  });

  it('rounds up to a ceiling strictly above the actual line count', () => {
    expect(stepCeiling(5900)).toBe(5950);
    expect(stepCeiling(8599)).toBe(8600);
    expect(stepCeiling(19443)).toBe(19450);
    expect(stepCeiling(31226)).toBe(31250);
    expect(stepCeiling(0)).toBe(50);
    expect(stepCeiling(49)).toBe(50);
    expect(stepCeiling(50)).toBe(100);
    expect(stepCeiling(51)).toBe(100);
  });

  it('never leaves zero headroom and never more than one step', () => {
    for (let lines = 0; lines <= 1000; lines++) {
      const ceiling = stepCeiling(lines);
      expect(ceiling % DEFAULT_STEP).toBe(0);
      expect(ceiling - lines).toBeGreaterThanOrEqual(1);
      expect(ceiling - lines).toBeLessThanOrEqual(DEFAULT_STEP);
    }
  });

  it('honors a custom step', () => {
    expect(stepCeiling(120, 100)).toBe(200);
    expect(stepCeiling(100, 100)).toBe(200);
    expect(stepCeiling(101, 100)).toBe(200);
    expect(stepCeiling(7, 1)).toBe(8);
  });
});

describe('computeRatchetUpdate', () => {
  it('keeps a pin whose shrink is smaller than one step (no churn)', () => {
    const manifest = manifestWith({ 'packages/core/src/a.ts': 6100 });
    const update = computeRatchetUpdate(
      manifest,
      sizesOf({ 'packages/core/src/a.ts': 6080 }),
    );
    expect(update.manifest.pins).toEqual(manifest.pins);
    expect(update.steppedDown).toEqual([]);
    expect(update.roundedUp).toEqual([]);
  });

  it('does not raise a pin that sits exactly on a step boundary', () => {
    const manifest = manifestWith({ 'packages/core/src/a.ts': 5900 });
    const update = computeRatchetUpdate(
      manifest,
      sizesOf({ 'packages/core/src/a.ts': 5900 }),
    );
    expect(update.manifest.pins['packages/core/src/a.ts']).toBe(5900);
    expect(update.steppedDown).toEqual([]);
    expect(update.roundedUp).toEqual([]);
  });

  it('steps down by one step when the shrink crosses a boundary', () => {
    const update = computeRatchetUpdate(
      manifestWith({ 'packages/core/src/a.ts': 6100 }),
      sizesOf({ 'packages/core/src/a.ts': 6040 }),
    );
    expect(update.steppedDown).toEqual([
      {
        file: 'packages/core/src/a.ts',
        actual: 6040,
        previous: 6100,
        next: 6050,
      },
    ]);
    expect(update.manifest.pins['packages/core/src/a.ts']).toBe(6050);
  });

  it('steps down by several steps at once when a file shrank a lot', () => {
    const update = computeRatchetUpdate(
      manifestWith({ 'packages/core/src/a.ts': 6100 }),
      sizesOf({ 'packages/core/src/a.ts': 5900 }),
    );
    expect(update.steppedDown).toEqual([
      {
        file: 'packages/core/src/a.ts',
        actual: 5900,
        previous: 6100,
        next: 5950,
      },
    ]);
  });

  it('reports drift without raising the ceiling', () => {
    const update = computeRatchetUpdate(
      manifestWith({ 'packages/core/src/a.ts': 6000 }),
      sizesOf({ 'packages/core/src/a.ts': 6080 }),
    );
    expect(update.drifted).toEqual([
      {
        file: 'packages/core/src/a.ts',
        actual: 6080,
        ceiling: 6000,
        excess: 80,
      },
    ]);
    expect(update.manifest.pins['packages/core/src/a.ts']).toBe(6000);
    expect(update.steppedDown).toEqual([]);
    expect(update.roundedUp).toEqual([]);
  });

  it('removes pins whose file is no longer measured', () => {
    const update = computeRatchetUpdate(
      manifestWith({
        'packages/core/src/a.ts': 6100,
        'packages/core/src/gone.ts': 7000,
      }),
      sizesOf({ 'packages/core/src/a.ts': 6100 }),
    );
    expect(update.removedStale).toEqual([
      { file: 'packages/core/src/gone.ts', ceiling: 7000 },
    ]);
    expect(Object.keys(update.manifest.pins)).toEqual([
      'packages/core/src/a.ts',
    ]);
  });

  it('pins unpinned files that reached the large-file threshold', () => {
    const update = computeRatchetUpdate(
      manifestWith({ 'packages/core/src/a.ts': 6100 }),
      sizesOf({
        'packages/core/src/a.ts': 6100,
        'packages/core/src/new.ts': 5000,
        'packages/core/src/small.ts': 4999,
      }),
    );
    expect(update.newlyLarge).toEqual([
      { file: 'packages/core/src/new.ts', actual: 5000, next: 5050 },
    ]);
    expect(update.manifest.pins['packages/core/src/new.ts']).toBe(5050);
    expect(update.manifest.pins).not.toHaveProperty(
      'packages/core/src/small.ts',
    );
  });

  it('lowers globalMaxLines with the tallest pin and floors it at the threshold', () => {
    const shrunk = computeRatchetUpdate(
      manifestWith(
        {
          'packages/core/src/a.ts': 6100,
          'packages/core/src/tall.ts': 9000,
        },
        9000,
      ),
      sizesOf({
        'packages/core/src/a.ts': 6100,
        'packages/core/src/tall.ts': 8000,
      }),
    );
    expect(shrunk.manifest.globalMaxLines).toBe(8050);

    const belowThreshold = computeRatchetUpdate(
      manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100),
      sizesOf({ 'packages/core/src/a.ts': 100 }),
    );
    expect(belowThreshold.manifest.pins['packages/core/src/a.ts']).toBe(150);
    expect(belowThreshold.manifest.globalMaxLines).toBe(5000);
  });

  it('sorts pin keys in ascending ASCII order and satisfies every invariant', () => {
    const sizes = sizesOf({
      'packages/core/src/a.ts': 6040,
      'packages/cli/src/z.ts': 5200,
      'packages/core/src/new.ts': 5300,
    });
    const update = computeRatchetUpdate(
      manifestWith({
        'packages/core/src/a.ts': 6100,
        'packages/cli/src/z.ts': 5400,
      }),
      sizes,
    );
    expect(Object.keys(update.manifest.pins)).toEqual([
      'packages/cli/src/z.ts',
      'packages/core/src/a.ts',
      'packages/core/src/new.ts',
    ]);
    expect(evaluateRatchet(update.manifest, sizes)).toEqual([]);
  });

  it('leaves an over-global unpinned file unpinned in weekly mode', () => {
    const manifest = manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100);
    const sizes = sizesOf({
      'packages/core/src/a.ts': 6100,
      'packages/core/src/new.ts': 6100,
    });
    const update = computeRatchetUpdate(manifest, sizes);
    expect(update.newlyLarge).toEqual([]);
    expect(update.overGlobal).toEqual([
      { file: 'packages/core/src/new.ts', actual: 6100, next: 6150 },
    ]);
    expect(update.manifest.pins).not.toHaveProperty('packages/core/src/new.ts');
    expect(update.manifest.globalMaxLines).toBe(6100);
    // The gate stays red on rule 3: the debt is named, not absorbed.
    expect(
      evaluateRatchet(update.manifest, sizes).some((v) =>
        v.startsWith('packages/core/src/new.ts'),
      ),
    ).toBe(true);
  });

  it('admits an over-global unpinned file only in initialize mode', () => {
    const manifest = manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100);
    const sizes = sizesOf({
      'packages/core/src/a.ts': 6100,
      'packages/core/src/new.ts': 6100,
    });
    const update = computeRatchetUpdate(manifest, sizes, { initialize: true });
    expect(update.overGlobal).toEqual([]);
    expect(update.newlyLarge).toEqual([
      { file: 'packages/core/src/new.ts', actual: 6100, next: 6150 },
    ]);
    expect(update.manifest.globalMaxLines).toBe(6150);
    expect(evaluateRatchet(update.manifest, sizes)).toEqual([]);
  });

  it('honors a custom step', () => {
    const update = computeRatchetUpdate(
      manifestWith({ 'packages/core/src/a.ts': 6100 }),
      sizesOf({ 'packages/core/src/a.ts': 5900 }),
      { step: 100 },
    );
    expect(update.manifest.pins['packages/core/src/a.ts']).toBe(6000);
  });

  it('is idempotent: a second pass over its own output changes nothing', () => {
    const sizes = sizesOf({
      'packages/core/src/a.ts': 6040,
      'packages/core/src/new.ts': 5300,
    });
    const first = computeRatchetUpdate(
      manifestWith({ 'packages/core/src/a.ts': 6100 }),
      sizes,
    );
    const second = computeRatchetUpdate(first.manifest, sizes);
    expect(second.manifest).toEqual(first.manifest);
    expect(second.steppedDown).toEqual([]);
    expect(second.newlyLarge).toEqual([]);
    expect(second.removedStale).toEqual([]);
    expect(second.drifted).toEqual([]);
  });

  describe('--initialize', () => {
    it('rounds every existing pin onto the grid, including upward', () => {
      const sizes = sizesOf({
        'packages/core/src/a.ts': 5900,
        'packages/core/src/b.ts': 6040,
      });
      const update = computeRatchetUpdate(
        manifestWith({
          'packages/core/src/a.ts': 5900,
          'packages/core/src/b.ts': 6100,
        }),
        sizes,
        { initialize: true },
      );
      expect(update.manifest.pins).toEqual({
        'packages/core/src/a.ts': 5950,
        'packages/core/src/b.ts': 6050,
      });
      expect(update.roundedUp).toEqual([
        {
          file: 'packages/core/src/a.ts',
          actual: 5900,
          previous: 5900,
          next: 5950,
        },
      ]);
      expect(update.steppedDown).toEqual([
        {
          file: 'packages/core/src/b.ts',
          actual: 6040,
          previous: 6100,
          next: 6050,
        },
      ]);
      expect(evaluateRatchet(update.manifest, sizes)).toEqual([]);
    });

    it('absorbs drift once, then reports it on every later pass', () => {
      const sizes = sizesOf({ 'packages/core/src/a.ts': 6080 });
      const manifest = manifestWith({ 'packages/core/src/a.ts': 6000 });
      const initialized = computeRatchetUpdate(manifest, sizes, {
        initialize: true,
      });
      expect(initialized.drifted).toEqual([]);
      expect(initialized.manifest.pins['packages/core/src/a.ts']).toBe(6100);

      const later = computeRatchetUpdate(initialized.manifest, sizes);
      expect(later.drifted).toEqual([]);
      expect(later.manifest.pins['packages/core/src/a.ts']).toBe(6100);
    });

    it('still clears stale pins and admits newly large files', () => {
      const sizes = sizesOf({
        'packages/core/src/a.ts': 5900,
        'packages/core/src/new.ts': 5300,
      });
      const update = computeRatchetUpdate(
        manifestWith({
          'packages/core/src/a.ts': 5900,
          'packages/core/src/gone.ts': 7000,
        }),
        sizes,
        { initialize: true },
      );
      expect(update.removedStale).toEqual([
        { file: 'packages/core/src/gone.ts', ceiling: 7000 },
      ]);
      expect(update.newlyLarge).toEqual([
        { file: 'packages/core/src/new.ts', actual: 5300, next: 5350 },
      ]);
      expect(update.manifest.globalMaxLines).toBe(5950);
      expect(evaluateRatchet(update.manifest, sizes)).toEqual([]);
    });
  });
});

describe('formatMarkdownReport', () => {
  it('renders every section, and marks an empty one as none', () => {
    const sizes = sizesOf({ 'packages/core/src/a.ts': 6080 });
    const manifest = manifestWith({ 'packages/core/src/a.ts': 6000 });
    const update = computeRatchetUpdate(manifest, sizes);
    const markdown = formatMarkdownReport(update, manifest, DEFAULT_STEP);
    expect(markdown).toContain('## TS file-size ratchet step-down (step=50)');
    expect(markdown).toContain('### Step-downs (0)');
    expect(markdown).toContain('### Removed stale pins (0)');
    expect(markdown).toContain('### Newly large files (0)');
    expect(markdown).toContain(
      '### Drifted files — over ceiling, split required (non-blocking) (1)',
    );
    expect(markdown).toContain(
      '| `packages/core/src/a.ts` | 6080 | 6000 | 80 |',
    );
    expect(markdown).toContain('_None._');
    // The one-time raise section stays out of the weekly report.
    expect(markdown).not.toContain('Rounded up to the step grid');
  });

  it('names over-global unpinned debt without absorbing it', () => {
    const manifest = manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100);
    const sizes = sizesOf({
      'packages/core/src/a.ts': 6100,
      'packages/core/src/new.ts': 6100,
    });
    const update = computeRatchetUpdate(manifest, sizes);
    const markdown = formatMarkdownReport(update, manifest, DEFAULT_STEP);
    expect(markdown).toContain(
      '### Over-global unpinned files — left unpinned, gate stays red (non-blocking) (1)',
    );
    expect(markdown).toContain('| `packages/core/src/new.ts` | 6100 | 6150 |');
    expect(markdown).toContain('### Newly large files (0)');
  });

  it('lists step-downs, stale removals, new pins, and initialize raises', () => {
    const sizes = sizesOf({
      'packages/core/src/a.ts': 5900,
      'packages/core/src/c.ts': 5900,
      'packages/core/src/new.ts': 5300,
    });
    const manifest = manifestWith({
      'packages/core/src/a.ts': 6100,
      'packages/core/src/c.ts': 5900,
      'packages/core/src/gone.ts': 7000,
    });
    const update = computeRatchetUpdate(manifest, sizes, { initialize: true });
    const markdown = formatMarkdownReport(update, manifest, DEFAULT_STEP);
    expect(markdown).toContain('### Step-downs (1)');
    expect(markdown).toContain(
      '| `packages/core/src/a.ts` | 5900 | 6100 | 5950 |',
    );
    expect(markdown).toContain('### Removed stale pins (1)');
    expect(markdown).toContain('| `packages/core/src/gone.ts` | 7000 |');
    expect(markdown).toContain('### Newly large files (1)');
    expect(markdown).toContain('| `packages/core/src/new.ts` | 5300 | 5350 |');
    expect(markdown).toContain(
      '### Rounded up to the step grid (one-time initialize) (1)',
    );
    expect(markdown).toContain(
      '| `packages/core/src/c.ts` | 5900 | 5900 | 5950 |',
    );
    expect(markdown).toContain('`globalMaxLines` 100000 → 5950 · pins 3 → 3');
  });
});

describe('ratchet-step-down CLI', () => {
  it('reports JSON without touching the manifest when --write is absent', () => {
    const root = fixtureRepo({
      files: { 'packages/core/src/a.ts': 5900 },
      manifest: manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100),
    });
    try {
      backdate(root);
      const result = runCli(root, ['--json']);
      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.step).toBe(50);
      expect(report.initialize).toBe(false);
      expect(report.changed).toBe(true);
      expect(report.wrote).toBe(false);
      expect(report.previous.pins['packages/core/src/a.ts']).toBe(6100);
      expect(report.manifest.pins['packages/core/src/a.ts']).toBe(5950);
      expect(report.steppedDown).toHaveLength(1);
      expect(readManifest(root).pins['packages/core/src/a.ts']).toBe(6100);
      expect(
        statSync(join(root, 'scripts/ts-file-size-ratchet.json')).mtimeMs,
      ).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--write persists a step-down, and a second run does not rewrite the file', () => {
    const root = fixtureRepo({
      files: { 'packages/core/src/a.ts': 5900 },
      manifest: manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100),
    });
    try {
      const first = runCli(root, ['--write', '--json']);
      expect(first.status).toBe(0);
      expect(JSON.parse(first.stdout).wrote).toBe(true);
      const written = readFileSync(
        join(root, 'scripts/ts-file-size-ratchet.json'),
        'utf8',
      );
      expect(JSON.parse(written).pins['packages/core/src/a.ts']).toBe(5950);
      expect(written.endsWith('\n')).toBe(true);
      expect(written).toContain('\n  "largeFileThreshold": 5000,');

      backdate(root);
      const second = runCli(root, ['--write', '--json']);
      expect(second.status).toBe(0);
      const report = JSON.parse(second.stdout);
      expect(report.changed).toBe(false);
      expect(report.wrote).toBe(false);
      expect(report.steppedDown).toEqual([]);
      expect(
        statSync(join(root, 'scripts/ts-file-size-ratchet.json')).mtimeMs,
      ).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--initialize --write converts exact pins onto the grid', () => {
    const root = fixtureRepo({
      files: {
        'packages/core/src/a.ts': 5900,
        'packages/core/src/b.ts': 8599,
      },
      manifest: manifestWith(
        {
          'packages/core/src/a.ts': 5900,
          'packages/core/src/b.ts': 8599,
        },
        8599,
      ),
    });
    try {
      const result = runCli(root, ['--initialize', '--write', '--json']);
      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.initialize).toBe(true);
      expect(report.wrote).toBe(true);
      expect(report.roundedUp).toHaveLength(2);
      expect(readManifest(root)).toEqual({
        largeFileThreshold: 5000,
        globalMaxLines: 8600,
        pins: {
          'packages/core/src/a.ts': 5950,
          'packages/core/src/b.ts': 8600,
        },
      });
      // The untouched ratchet gate accepts the converted manifest.
      const gate = spawnSync(
        process.execPath,
        [join(root, 'scripts/ts-file-size-ratchet.mjs')],
        { cwd: root, encoding: 'utf8' },
      );
      expect(gate.status, gate.stderr).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--markdown prints the report and --summary-file writes it to disk', () => {
    const root = fixtureRepo({
      files: { 'packages/core/src/a.ts': 5900 },
      manifest: manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100),
    });
    try {
      const printed = runCli(root, ['--markdown']);
      expect(printed.status).toBe(0);
      expect(printed.stdout).toContain('### Step-downs (1)');

      const summaryPath = join(root, 'summary.md');
      const written = runCli(root, ['--summary-file', summaryPath]);
      expect(written.status).toBe(0);
      // console.log adds one newline the file does not carry.
      expect(printed.stdout).toBe(`${readFileSync(summaryPath, 'utf8')}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exits 0 on drift, keeps the old ceiling, and still reports it', () => {
    const root = fixtureRepo({
      files: { 'packages/core/src/a.ts': 6080 },
      manifest: manifestWith({ 'packages/core/src/a.ts': 6000 }, 6000),
    });
    try {
      const summaryPath = join(root, 'summary.md');
      const result = runCli(root, [
        '--write',
        '--summary-file',
        summaryPath,
        '--json',
      ]);
      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.drifted).toEqual([
        {
          file: 'packages/core/src/a.ts',
          actual: 6080,
          ceiling: 6000,
          excess: 80,
        },
      ]);
      expect(report.wrote).toBe(false);
      expect(readManifest(root).pins['packages/core/src/a.ts']).toBe(6000);
      expect(readFileSync(summaryPath, 'utf8')).toContain(
        '### Drifted files — over ceiling, split required (non-blocking) (1)',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--step overrides the grid', () => {
    const root = fixtureRepo({
      files: { 'packages/core/src/a.ts': 5900 },
      manifest: manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100),
    });
    try {
      const result = runCli(root, ['--step', '100', '--write', '--json']);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).step).toBe(100);
      expect(readManifest(root).pins['packages/core/src/a.ts']).toBe(6000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--repo-root measures and rewrites the given tree, not the script dir', () => {
    const root = fixtureRepo({
      files: { 'packages/core/src/a.ts': 5900 },
      manifest: manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100),
    });
    const staged = mkdtempSync(join(tmpdir(), 'ratchet-staged-'));
    try {
      // Mirrors the patrol: a pre-agent copy lives outside the workspace.
      mkdirSync(join(staged, 'scripts'), { recursive: true });
      for (const name of [
        'ts-file-size-ratchet.mjs',
        'ratchet-step-down.mjs',
      ]) {
        copyFileSync(
          resolve(REPO_ROOT, 'scripts', name),
          join(staged, 'scripts', name),
        );
      }
      const result = spawnSync(
        process.execPath,
        [
          join(staged, 'scripts', 'ratchet-step-down.mjs'),
          '--repo-root',
          root,
          '--write',
          '--json',
        ],
        { cwd: staged, encoding: 'utf8' },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).wrote).toBe(true);
      expect(readManifest(root).pins['packages/core/src/a.ts']).toBe(5950);
      // Nothing was written next to the staged copy.
      expect(
        existsSync(join(staged, 'scripts/ts-file-size-ratchet.json')),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(staged, { recursive: true, force: true });
    }
  });

  it('rejects a non-positive or non-integer step and unknown flags', () => {
    const root = fixtureRepo({
      files: { 'packages/core/src/a.ts': 5900 },
      manifest: manifestWith({ 'packages/core/src/a.ts': 6100 }, 6100),
    });
    try {
      for (const args of [
        ['--step', '0'],
        ['--step', '-5'],
        ['--step', 'abc'],
        ['--step', '1.5'],
        ['--step', '1e3'],
        ['--step', '0x32'],
        ['--step', '+50'],
        ['--step', '050'],
        ['--step', '9'.repeat(400)],
        ['--step'],
        ['--summary-file'],
        ['--bogus'],
      ]) {
        const result = runCli(root, args);
        expect(result.status, `${args.join(' ')}: ${result.stdout}`).toBe(1);
        expect(result.stderr.trim()).not.toBe('');
      }
      expect(runCli(root, ['--step', '0']).stderr).toContain(
        '--step requires a positive integer',
      );
      expect(runCli(root, ['--bogus']).stderr).toContain(
        'Unknown argument: --bogus',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('repository ratchet baseline', () => {
  const manifest = loadDefaultManifest(REPO_ROOT);
  const sizes = measureProductionFiles(REPO_ROOT);

  it('has no stale pins and no violation beyond inherited drift', () => {
    for (const file of Object.keys(manifest.pins)) {
      expect(sizes.has(file), `stale pin ${file}`).toBe(true);
    }
    // main can be self-red on a pinned file (its own ceiling below its own
    // line count); a merge inherits that debt verbatim rather than absorbing
    // it. Every violation must therefore be a drifted file the report names.
    const update = computeRatchetUpdate(manifest, sizes);
    for (const violation of evaluateRatchet(manifest, sizes)) {
      expect(
        update.drifted.some((d) => violation.startsWith(d.file)),
        violation,
      ).toBe(true);
    }
  });

  it('keeps every non-drifted ceiling on the step grid', () => {
    for (const [file, ceiling] of Object.entries(manifest.pins)) {
      const actual = sizes.get(file);
      // A drifted pin tracks inherited debt and keeps main's exact value
      // until main fixes itself; it is deliberately off-grid.
      if (actual !== undefined && actual > ceiling) continue;
      expect(ceiling % DEFAULT_STEP, `${file} ceiling ${ceiling}`).toBe(0);
      expect(ceiling).toBeGreaterThan(0);
    }
    expect(manifest.globalMaxLines).toBe(
      Math.max(manifest.largeFileThreshold, ...Object.values(manifest.pins)),
    );
  });

  it('never raises a ceiling or the global ceiling in weekly mode', () => {
    const update = computeRatchetUpdate(manifest, sizes);
    for (const [file, ceiling] of Object.entries(update.manifest.pins)) {
      if (Object.hasOwn(manifest.pins, file)) {
        expect(ceiling, `${file} was raised`).toBeLessThanOrEqual(
          manifest.pins[file],
        );
      }
    }
    expect(update.manifest.globalMaxLines).toBeLessThanOrEqual(
      manifest.globalMaxLines,
    );
    expect(update.roundedUp).toEqual([]);
    // Any gate failure left in the output must be pre-existing drift the
    // report names, never something the step-down introduced.
    for (const violation of evaluateRatchet(update.manifest, sizes)) {
      expect(
        update.drifted.some((d) => violation.startsWith(d.file)),
        violation,
      ).toBe(true);
    }
  });
});
