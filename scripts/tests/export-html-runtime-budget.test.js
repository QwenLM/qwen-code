/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  computePrereleaseVersionSuffixBytes,
  countSubstringOccurrences,
  evaluateDocumentRuntimeBudget,
  MAX_PRERELEASE_VERSION_BUDGET_ALLOWANCE_BYTES,
} from '../../packages/web-templates/src/export-html/runtime-budget.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const sourceExportHtmlDir = path.join(
  root,
  'packages',
  'web-templates',
  'src',
  'export-html',
);

const NIGHTLY_VERSION = '0.30.6-nightly.20261219.202fdcdb';
const NIGHTLY_SUFFIX_BYTES = '-nightly.20261219.202fdcdb'.length;

describe('export-html runtime budget helpers', () => {
  it('counts non-overlapping substring occurrences', () => {
    expect(countSubstringOccurrences('abc', '')).toBe(0);
    expect(countSubstringOccurrences('abc', 'z')).toBe(0);
    expect(countSubstringOccurrences('a__ID__b', '__ID__')).toBe(1);
    expect(countSubstringOccurrences('__ID____ID__x__ID__', '__ID__')).toBe(3);
    expect(countSubstringOccurrences('aaaa', 'aa')).toBe(2);
  });

  it('computes prerelease suffix bytes only for valid semver prereleases', () => {
    expect(computePrereleaseVersionSuffixBytes('0.30.6', 1)).toBe(0);
    expect(computePrereleaseVersionSuffixBytes(NIGHTLY_VERSION, 1)).toBe(
      NIGHTLY_SUFFIX_BYTES,
    );
    expect(computePrereleaseVersionSuffixBytes('0.30.6-preview.0', 1)).toBe(
      '-preview.0'.length,
    );
    expect(computePrereleaseVersionSuffixBytes(NIGHTLY_VERSION, 2)).toBe(
      NIGHTLY_SUFFIX_BYTES * 2,
    );
    expect(computePrereleaseVersionSuffixBytes(NIGHTLY_VERSION, 3)).toBe(
      MAX_PRERELEASE_VERSION_BUDGET_ALLOWANCE_BYTES,
    );

    const oversized = `0.30.6-nightly.${'a'.repeat(80)}`;
    expect(computePrereleaseVersionSuffixBytes(oversized, 1)).toBe(
      MAX_PRERELEASE_VERSION_BUDGET_ALLOWANCE_BYTES,
    );

    for (const invalid of [
      '',
      '0.30.6-',
      '0.30.6-.',
      '0.30.6-a..b',
      '0.30.6+build.1',
      'not-a-semver',
      undefined,
    ]) {
      expect(computePrereleaseVersionSuffixBytes(invalid, 1)).toBe(0);
    }

    for (const count of [0, -1, 1.5, Number.NaN]) {
      expect(computePrereleaseVersionSuffixBytes(NIGHTLY_VERSION, count)).toBe(
        0,
      );
    }
  });

  it('keeps prerelease budget decisions aligned with the core version commit', () => {
    // Reproduces #21393: 22 bytes under ceiling at 0.30.6, +26 bytes for nightly.
    const nightlyAtOldMargin = evaluateDocumentRuntimeBudget({
      emittedBytes: 2_175_937,
      packageVersion: NIGHTLY_VERSION,
      placeholderCount: 1,
      warningBytes: 2_174_933,
      maxBytes: 2_175_933,
    });
    expect(nightlyAtOldMargin).toEqual({
      emittedBytes: 2_175_937,
      prereleaseSuffixBytes: 26,
      budgetBytes: 2_175_911,
      exceedsMax: false,
      exceedsWarning: true,
    });

    const nightlyOverByOne = evaluateDocumentRuntimeBudget({
      emittedBytes: 2_175_933 + 26 + 1,
      packageVersion: NIGHTLY_VERSION,
      placeholderCount: 1,
      warningBytes: 2_174_933,
      maxBytes: 2_175_933,
    });
    expect(nightlyOverByOne.budgetBytes).toBe(2_175_934);
    expect(nightlyOverByOne.exceedsMax).toBe(true);

    const stableAtCeiling = evaluateDocumentRuntimeBudget({
      emittedBytes: 2_175_933,
      packageVersion: '0.30.6',
      placeholderCount: 1,
      warningBytes: 2_174_933,
      maxBytes: 2_175_933,
    });
    expect(stableAtCeiling.prereleaseSuffixBytes).toBe(0);
    expect(stableAtCeiling.budgetBytes).toBe(2_175_933);
    expect(stableAtCeiling.exceedsMax).toBe(false);

    const stableOverByOne = evaluateDocumentRuntimeBudget({
      emittedBytes: 2_175_934,
      packageVersion: '0.30.6',
      placeholderCount: 1,
      warningBytes: 2_174_933,
      maxBytes: 2_175_933,
    });
    expect(stableOverByOne.exceedsMax).toBe(true);

    const nightlyAtWarning = evaluateDocumentRuntimeBudget({
      emittedBytes: 2_174_933 + 26,
      packageVersion: NIGHTLY_VERSION,
      placeholderCount: 1,
      warningBytes: 2_174_933,
      maxBytes: 2_175_933,
    });
    expect(nightlyAtWarning.exceedsWarning).toBe(false);

    const oversizedSuffix = evaluateDocumentRuntimeBudget({
      emittedBytes: 2_175_933 + 89,
      packageVersion: `0.30.6-nightly.${'a'.repeat(80)}`,
      placeholderCount: 1,
      warningBytes: 2_174_933,
      maxBytes: 2_175_933,
    });
    expect(oversizedSuffix.prereleaseSuffixBytes).toBe(
      MAX_PRERELEASE_VERSION_BUDGET_ALLOWANCE_BYTES,
    );
    expect(oversizedSuffix.budgetBytes).toBe(2_175_933 + 25);
    expect(oversizedSuffix.exceedsMax).toBe(true);
  });
});

// Drive the real export-html/build.mjs against an isolated minimal web-shell
// transcript stub so this suite runs even on lanes that do not prebuild
// web-shell and never mutates or depends on shared worktree build outputs.
describe('export-html runtime budget (end-to-end)', () => {
  let isolatedRoot;
  let isolatedTemplatesDir;
  let isolatedBuildPath;
  let isolatedRootPackageJsonPath;
  let originalBuildSource;
  let originalRootPackageJson;
  let stableBytes;

  function createBuilderEnvironment() {
    const env = { ...process.env };
    delete env.QWEN_EXPORT_RENDERER_IDENTITY;
    delete env.QWEN_EXPORT_RENDERER_INTEGRITY;
    delete env.QWEN_EXPORT_RENDERER_CSS_INTEGRITY;
    delete env.QWEN_EXPORT_RENDERER_SCHEMA_MAX_VERSION;
    delete env.EXPORT_HTML_METAFILE;
    return env;
  }

  function writeIsolatedVersion(version) {
    const pkg = JSON.parse(originalRootPackageJson);
    pkg.version = version;
    writeFileSync(
      isolatedRootPackageJsonPath,
      `${JSON.stringify(pkg, null, 2)}\n`,
    );
  }

  function writeIsolatedMeasuredBytes(measuredBytes) {
    const replaced = originalBuildSource.replace(
      /const MEASURED_DOCUMENT_RUNTIME_BYTES = [\d_]+;/,
      `const MEASURED_DOCUMENT_RUNTIME_BYTES = ${measuredBytes};`,
    );
    expect(replaced).not.toBe(originalBuildSource);
    writeFileSync(isolatedBuildPath, replaced);
  }

  function runIsolatedBuild() {
    return spawnSync(process.execPath, ['src/export-html/build.mjs'], {
      cwd: isolatedTemplatesDir,
      env: createBuilderEnvironment(),
      encoding: 'utf8',
      timeout: 60_000,
    });
  }

  beforeAll(() => {
    isolatedRoot = mkdtempSync(
      path.join(tmpdir(), 'export-html-runtime-budget-'),
    );
    isolatedTemplatesDir = path.join(isolatedRoot, 'packages', 'web-templates');
    const isolatedExportHtmlDir = path.join(
      isolatedTemplatesDir,
      'src',
      'export-html',
    );
    const isolatedWebShellDir = path.join(
      isolatedRoot,
      'packages',
      'web-shell',
    );
    const isolatedWebShellDistDir = path.join(isolatedWebShellDir, 'dist');
    const isolatedTemplatesScopeDir = path.join(
      isolatedTemplatesDir,
      'node_modules',
      '@qwen-code',
    );
    mkdirSync(path.join(isolatedTemplatesDir, 'src'), { recursive: true });
    mkdirSync(isolatedWebShellDistDir, { recursive: true });
    mkdirSync(isolatedTemplatesScopeDir, { recursive: true });

    isolatedRootPackageJsonPath = path.join(isolatedRoot, 'package.json');
    originalRootPackageJson = readFileSync(
      path.join(root, 'package.json'),
      'utf8',
    );
    writeFileSync(isolatedRootPackageJsonPath, originalRootPackageJson);
    symlinkSync(
      path.join(root, 'node_modules'),
      path.join(isolatedRoot, 'node_modules'),
      'junction',
    );

    writeFileSync(
      path.join(isolatedWebShellDir, 'package.json'),
      `${JSON.stringify(
        {
          name: '@qwen-code/web-shell',
          type: 'module',
          exports: { './transcript': './dist/transcript.js' },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      path.join(isolatedWebShellDistDir, 'transcript.js'),
      'const __qwenWebShellCss=".qwen-export-stub{}";\n' +
        'if(typeof document!=="undefined"){}\n' +
        'export function WebShellTranscript(){return null;}\n',
    );
    symlinkSync(
      isolatedWebShellDir,
      path.join(isolatedTemplatesScopeDir, 'web-shell'),
      'junction',
    );

    cpSync(sourceExportHtmlDir, isolatedExportHtmlDir, {
      recursive: true,
      filter: (src) => {
        const rel = path
          .relative(sourceExportHtmlDir, src)
          .replaceAll('\\', '/');
        return rel !== 'dist' && !rel.startsWith('dist/');
      },
    });

    isolatedBuildPath = path.join(isolatedExportHtmlDir, 'build.mjs');
    originalBuildSource = readFileSync(isolatedBuildPath, 'utf8');

    writeIsolatedVersion('0.30.6');
    const baseline = runIsolatedBuild();
    expect(baseline.status, baseline.stderr).toBe(0);
    const match = baseline.stdout.match(
      /Document export renderer JS is (\d+) bytes/,
    );
    expect(match).not.toBeNull();
    stableBytes = Number(match[1]);
    expect(stableBytes).toBeGreaterThan(2_000);
  });

  afterAll(() => {
    if (isolatedRoot) {
      rmSync(isolatedRoot, { recursive: true, force: true });
    }
  });

  it('passes a nightly build when the core version has < 26 bytes of headroom and still logs exact emitted bytes', () => {
    // MAX_DOCUMENT_RUNTIME_BYTES = MEASURED + 713 + 1000 = stableBytes + 22
    writeIsolatedMeasuredBytes(stableBytes + 22 - 1_713);
    writeIsolatedVersion(NIGHTLY_VERSION);

    const result = runIsolatedBuild();
    expect(result.status, result.stderr).toBe(0);

    const match = result.stdout.match(
      /Document export renderer JS is (\d+) bytes/,
    );
    const emittedFile = path.join(
      isolatedTemplatesDir,
      'src',
      'export-html',
      'dist',
      'export-transcript-document.js',
    );
    const emittedFileBytes = readFileSync(emittedFile).byteLength;
    expect(Number(match?.[1])).toBe(emittedFileBytes);
    expect(emittedFileBytes).toBe(stableBytes + NIGHTLY_SUFFIX_BYTES);

    const generatedTemplate = readFileSync(
      path.join(
        isolatedTemplatesDir,
        'src',
        'generated',
        'exportTranscriptDocumentTemplate.ts',
      ),
      'utf8',
    );
    expect(generatedTemplate).toMatch(
      new RegExp(
        `EXPORT_TRANSCRIPT_RENDERER_VERSION = "${NIGHTLY_VERSION.replaceAll('.', '\\.')}\\+[a-f0-9]{16}";`,
      ),
    );
  });

  it('still fails both stable and nightly builds when underlying code exceeds the ceiling', () => {
    const ceiling = stableBytes - 1;
    writeIsolatedMeasuredBytes(ceiling - 1_713);

    writeIsolatedVersion('0.30.6');
    const stableResult = runIsolatedBuild();
    expect(stableResult.status).not.toBe(0);
    expect(stableResult.stderr).toContain(
      `Document export renderer JS is ${stableBytes} bytes; expected <= ${ceiling}.`,
    );
    expect(stableResult.stderr).not.toContain('prerelease version suffix');

    writeIsolatedVersion(NIGHTLY_VERSION);
    const nightlyResult = runIsolatedBuild();
    expect(nightlyResult.status).not.toBe(0);
    expect(nightlyResult.stderr).toContain(
      `Document export renderer JS is ${stableBytes + NIGHTLY_SUFFIX_BYTES} bytes ` +
        `(${stableBytes} bytes excluding ${NIGHTLY_SUFFIX_BYTES}-byte prerelease version suffix); ` +
        `expected <= ${ceiling}.`,
    );
  });

  it('caps prerelease suffix allowance so an oversized version tag fails at zero margin', () => {
    writeIsolatedMeasuredBytes(stableBytes - 1_713);
    writeIsolatedVersion(`0.30.6-nightly.${'a'.repeat(80)}`);

    const result = runIsolatedBuild();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      `excluding ${MAX_PRERELEASE_VERSION_BUDGET_ALLOWANCE_BYTES}-byte prerelease version suffix`,
    );
  });

  it('aligns warning threshold decisions between stable and nightly builds', () => {
    // DOCUMENT_RUNTIME_WARNING_BYTES = MEASURED + 713 = stableBytes (0 warning margin)
    writeIsolatedMeasuredBytes(stableBytes - 713);

    writeIsolatedVersion('0.30.6');
    const stableAtThreshold = runIsolatedBuild();
    expect(stableAtThreshold.status, stableAtThreshold.stderr).toBe(0);
    expect(stableAtThreshold.stderr).not.toContain('warning threshold');

    writeIsolatedVersion(NIGHTLY_VERSION);
    const nightlyAtThreshold = runIsolatedBuild();
    expect(nightlyAtThreshold.status, nightlyAtThreshold.stderr).toBe(0);
    expect(nightlyAtThreshold.stderr).not.toContain('warning threshold');

    // Tighten warning threshold by 1 byte: both stable and nightly builds warn.
    writeIsolatedMeasuredBytes(stableBytes - 1 - 713);

    writeIsolatedVersion('0.30.6');
    const stableOverWarning = runIsolatedBuild();
    expect(stableOverWarning.status, stableOverWarning.stderr).toBe(0);
    expect(stableOverWarning.stderr).toContain(
      `Document export renderer JS exceeds the ${stableBytes - 1}-byte warning threshold`,
    );
    expect(stableOverWarning.stderr).not.toContain('prerelease version suffix');

    writeIsolatedVersion(NIGHTLY_VERSION);
    const nightlyOverWarning = runIsolatedBuild();
    expect(nightlyOverWarning.status, nightlyOverWarning.stderr).toBe(0);
    expect(nightlyOverWarning.stderr).toContain(
      `(${stableBytes} bytes excluding ${NIGHTLY_SUFFIX_BYTES}-byte prerelease version suffix) exceeds the ${stableBytes - 1}-byte warning threshold`,
    );
  });
});
