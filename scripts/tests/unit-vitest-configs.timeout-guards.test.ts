/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  collectTestFiles,
  findPerTestTimeoutCaps,
  findSetConfigTimeoutOverrides,
} from './vitest-timeout-guard.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('vitest timeout guard scanner', () => {
  it('catches aliased, destructured, bracket, optional-chain, multiline, and shorthand setConfig spellings', () => {
    const sample = `
      import { vi as v } from 'vitest';
      const { setConfig } = v;
      v.setConfig({ testTimeout: 30_000 });
      setConfig({ testTimeout: 15000 });
      v['setConfig']({ testTimeout: 20 * 1000 });
      v[\`setConfig\`]({ testTimeout: 25_000 });
      v?.setConfig(
        {
          hookTimeout: 30_000,
          testTimeout: 30_000,
        },
      );
      const testTimeout = 30_000;
      v.setConfig({ testTimeout });
    `;
    expect(findSetConfigTimeoutOverrides(sample)).toEqual([
      { line: 4, literalMs: 30_000 },
      { line: 5, literalMs: 15_000 },
      { line: 6, literalMs: 20_000 },
      { line: 7, literalMs: 25_000 },
      { line: 8, literalMs: 30_000 },
      { line: 15, literalMs: null },
    ]);
  });

  it('ignores comments, strings, and non-testTimeout setConfig helpers', () => {
    const sample = `
      // vi.setConfig({ testTimeout: 30_000 });
      /* setConfig({ testTimeout: 10_000 }); */
      const doc = "vi.setConfig({ testTimeout: 30000 })";
      manager.setConfig({ getHookSystem: () => null });
    `;
    expect(findSetConfigTimeoutOverrides(sample)).toEqual([]);
  });

  it('distinguishes dynamic slow-host expressions from flat numeric literals', () => {
    const sample = `
      const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
      vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });
      vi.setConfig({ testTimeout: isSlowTestHost() ? 60_000 : 30_000 });
      vi.setConfig({ testTimeout: 60_000 });
      vi.setConfig({ testTimeout: 30_000 });
    `;
    expect(findSetConfigTimeoutOverrides(sample)).toEqual([
      { line: 3, literalMs: null },
      { line: 4, literalMs: null },
      { line: 5, literalMs: 60_000 },
      { line: 6, literalMs: 30_000 },
    ]);
  });

  it('scans hookTimeout only when the caller asks for it', () => {
    const sample = `
      vi.setConfig({ hookTimeout: 15_000 });
      vi.setConfig({ hookTimeout });
    `;
    expect(
      findSetConfigTimeoutOverrides(sample, 'fixture.ts', [
        'testTimeout',
        'hookTimeout',
      ]),
    ).toEqual([
      { line: 2, literalMs: 15_000 },
      { line: 3, literalMs: null },
    ]);
    expect(findSetConfigTimeoutOverrides(sample)).toEqual([]);
  });

  it('detects per-test and per-describe caps below the suite ceiling while allowing higher overrides', () => {
    const sample = `
      it('trailing numeric cap', () => {}, 30_000);
      test('options timeout cap', { timeout: 20_000 }, async () => {});
      it.skipIf(cond)('curried skipIf cap', () => {}, 15_000);
      it.each([1, 2])('curried each cap', () => {}, 25_000);
      it.each\`
        v
        \${1}
      \`('tagged-template each cap', () => {}, 35_000);
      describe('describe options cap', { timeout: 40_000 }, () => {});
      it('allowed higher ceiling', () => {}, 120_000);
      it('allowed exact ceiling', () => {}, 90_000);
      setTimeout(() => {}, 5_000);
      // it('commented out', () => {}, 10_000);
    `;
    expect(findPerTestTimeoutCaps(sample, 90_000)).toEqual([
      { line: 2, timeoutMs: 30_000 },
      { line: 3, timeoutMs: 20_000 },
      { line: 4, timeoutMs: 15_000 },
      { line: 5, timeoutMs: 25_000 },
      { line: 9, timeoutMs: 35_000 },
      { line: 10, timeoutMs: 40_000 },
    ]);
  });

  it('resolves aliased and platform-conditional registration callees', () => {
    const sample = `
      const itOnUnix = process.platform === 'win32' ? it.skip : it;
      const itOnUnixWithZip = zipAvailable ? itOnUnix : it.skip;
      itOnUnix('aliased cap', () => {}, 15_000);
      itOnUnixWithZip('nested alias cap', () => {}, 20_000);
      (onWindows ? it.skip : it)('conditional callee cap', () => {}, 30_000);
      itOnUnix.each([1])('aliased curried cap', () => {}, 35_000);
      const notARegistration = buildRunner;
      notARegistration('unrelated call', () => {}, 5_000);
    `;
    expect(findPerTestTimeoutCaps(sample, 90_000)).toEqual([
      { line: 4, timeoutMs: 15_000 },
      { line: 5, timeoutMs: 20_000 },
      { line: 6, timeoutMs: 30_000 },
      { line: 7, timeoutMs: 35_000 },
    ]);
  });
});

function flatClampViolations(src: string, filePath: string): string[] {
  return findSetConfigTimeoutOverrides(src, filePath, [
    'testTimeout',
    'hookTimeout',
  ])
    .filter(
      (match) =>
        match.literalMs !== null &&
        match.literalMs > 0 &&
        match.literalMs < 60_000,
    )
    .map((match) => `${filePath}:${match.line} (${match.literalMs}ms)`);
}

// The CLI lane collects from the package root, so the guard must too.
const CORE_CLI_TEST_ROOTS = ['packages/core', 'packages/cli'];

describe('core and cli suites carry no flat setConfig clamp below the 60s ceiling', () => {
  it('flags a flat hookTimeout clamp through the same scan the repo loop uses', () => {
    expect(
      flatClampViolations(
        'vi.setConfig({ hookTimeout: 15_000, testTimeout: 60_000 });',
        'packages/core/src/fixture.test.ts',
      ),
    ).toEqual(['packages/core/src/fixture.test.ts:1 (15000ms)']);
  });

  it('flags a flat testTimeout clamp through the same scan the repo loop uses', () => {
    expect(
      flatClampViolations(
        'vi.setConfig({ testTimeout: 15_000 });',
        'packages/core/src/fixture.test.ts',
      ),
    ).toEqual(['packages/core/src/fixture.test.ts:1 (15000ms)']);
  });

  it('collects lane-run test files outside the package src trees', () => {
    const scanned = CORE_CLI_TEST_ROOTS.flatMap((root) =>
      collectTestFiles(join(REPO_ROOT, root)).map((filePath) =>
        relative(REPO_ROOT, filePath),
      ),
    );
    expect(scanned).toContain(join('packages', 'cli', 'index.test.ts'));
  });

  it('forbids flat literal setConfig testTimeout or hookTimeout values under 60_000 in packages/core and packages/cli', () => {
    const violations: string[] = [];
    for (const root of CORE_CLI_TEST_ROOTS) {
      for (const filePath of collectTestFiles(join(REPO_ROOT, root))) {
        const src = readFileSync(filePath, 'utf8');
        if (!/testTimeout|hookTimeout/.test(src)) continue;
        violations.push(
          ...flatClampViolations(src, relative(REPO_ROOT, filePath)),
        );
      }
    }
    expect(
      violations,
      'Use `isSlowTestHost() ? 60_000 : 30_000` (or inherit the config ceiling) instead of a flat <60s setConfig clamp',
    ).toEqual([]);
  });
});
