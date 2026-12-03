/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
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
  SOURCE_ROOTS,
  countNewlines,
  evaluateRatchet,
  isMeasuredProductionFile,
  loadDefaultManifest,
  measureProductionFiles,
} from '../ts-file-size-ratchet.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

describe('ts-file-size-ratchet helpers', () => {
  it('counts newline bytes like wc -l', () => {
    expect(countNewlines('')).toBe(0);
    expect(countNewlines('single line without newline')).toBe(0);
    expect(countNewlines('a\nb\nc\n')).toBe(3);
    expect(countNewlines(Buffer.from('a\r\nb\r\n'))).toBe(2);
  });

  it('includes in-scope production TS/TSX files and excludes tests, fixtures, i18n, and data tables', () => {
    expect(isMeasuredProductionFile('packages/core/src/config/config.ts')).toBe(
      true,
    );
    expect(isMeasuredProductionFile('packages/web-shell/client/App.tsx')).toBe(
      true,
    );
    expect(
      isMeasuredProductionFile('packages/channels/base/src/ChannelBase.ts'),
    ).toBe(true);
    expect(
      isMeasuredProductionFile('packages/acp-bridge/src/bridgeClient.ts'),
    ).toBe(true);
    expect(
      isMeasuredProductionFile('packages/sdk-typescript/src/daemon/types.ts'),
    ).toBe(true);

    // Out of scope or non-production files
    expect(
      isMeasuredProductionFile('packages/harness/core/src/config/config.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/channels/base/dist/ChannelBase.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/config/config.test.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/App.spec.tsx'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/foo.test-helper.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/core/src/types.d.ts')).toBe(
      false,
    );
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/__tests__/helper.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/generated/client.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/web-shell/client/i18n.tsx')).toBe(
      false,
    );
    expect(
      isMeasuredProductionFile('packages/web-shell/client/i18n-zh-tw.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/utils/unicodeConfusables.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/i18n/locales/en.js'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/lsp/__e2e__/smoke.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/e2e/helper.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/web-shell/client/test/setup.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/acp-bridge/src/internal/testUtils.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages\\core\\src\\config\\config.ts'),
    ).toBe(true);
  });

  it('walks configured source roots, skips test dirs, and throws on missing roots', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ts-ratchet-'));
    try {
      mkdirSync(join(tmp, 'packages/core/src/nested'), { recursive: true });
      mkdirSync(join(tmp, 'packages/core/src/__tests__'), { recursive: true });
      writeFileSync(join(tmp, 'packages/core/src/nested/live.ts'), 'a\nb\nc\n');
      writeFileSync(
        join(tmp, 'packages/core/src/nested/live.test.ts'),
        'x\ny\n',
      );
      writeFileSync(join(tmp, 'packages/core/src/__tests__/fixture.ts'), 'x\n');

      const sizes = measureProductionFiles(tmp, ['packages/core/src']);
      expect([...sizes.entries()]).toEqual([
        ['packages/core/src/nested/live.ts', 3],
      ]);

      expect(() =>
        measureProductionFiles(tmp, ['packages/does-not-exist/src']),
      ).toThrow('Configured source root does not exist');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces all four ratchet rules and manifest invariants', () => {
    const baseManifest = {
      largeFileThreshold: 5000,
      globalMaxLines: 10000,
      pins: {
        'packages/cli/src/big.ts': 7000,
        'packages/core/src/huge.ts': 10000,
      },
    };
    const baseSizes = new Map([
      ['packages/cli/src/big.ts', 7000],
      ['packages/cli/src/small.ts', 4999],
      ['packages/core/src/huge.ts', 9500],
    ]);

    expect(evaluateRatchet(baseManifest, baseSizes)).toEqual([]);

    // Rule 1: global ceiling exceeded
    const globalViolations = evaluateRatchet(
      {
        ...baseManifest,
        globalMaxLines: 9000,
        pins: {
          'packages/cli/src/big.ts': 7000,
          'packages/core/src/huge.ts': 9000,
        },
      },
      baseSizes,
    );
    expect(
      globalViolations.some((v) => v.includes('above the global ceiling 9000')),
    ).toBe(true);

    // Rule 2: pinned file grew past its ceiling
    const grewSizes = new Map(baseSizes);
    grewSizes.set('packages/cli/src/big.ts', 7001);
    expect(evaluateRatchet(baseManifest, grewSizes)).toEqual([
      expect.stringContaining(
        'packages/cli/src/big.ts grew to 7001 lines, above its ratchet ceiling 7000',
      ),
    ]);

    // Rule 3: unpinned file reached largeFileThreshold
    const unpinnedSizes = new Map(baseSizes);
    unpinnedSizes.set('packages/cli/src/small.ts', 5000);
    expect(evaluateRatchet(baseManifest, unpinnedSizes)).toEqual([
      expect.stringContaining(
        'packages/cli/src/small.ts reached 5000 lines (>= 5000) without a pin',
      ),
    ]);

    // Rule 4: stale pin pointing to removed file
    const deletedSizes = new Map(baseSizes);
    deletedSizes.delete('packages/cli/src/big.ts');
    expect(evaluateRatchet(baseManifest, deletedSizes)).toEqual([
      expect.stringContaining('stale ratchet pin "packages/cli/src/big.ts"'),
    ]);

    // Manifest invariant: unsorted pin keys and pin above globalMaxLines
    const badManifest = {
      largeFileThreshold: 5000,
      globalMaxLines: 10000,
      pins: {
        'packages/core/src/huge.ts': 10001,
        'packages/cli/src/big.ts': 7000,
      },
    };
    const manifestViolations = evaluateRatchet(badManifest, baseSizes);
    expect(
      manifestViolations.some((v) =>
        v.includes('must be sorted in ascending ASCII order'),
      ),
    ).toBe(true);
    expect(
      manifestViolations.some((v) =>
        v.includes('ceiling 10001 exceeds globalMaxLines 10000'),
      ),
    ).toBe(true);
  });
});

describe('repository TypeScript production file-size ratchet', () => {
  it('verifies all configured source roots exist', () => {
    for (const root of SOURCE_ROOTS) {
      expect(existsSync(resolve(REPO_ROOT, root)), `missing ${root}`).toBe(
        true,
      );
    }
  });

  it('keeps production TS/TSX files within their size ratchet', () => {
    const manifest = loadDefaultManifest(REPO_ROOT);
    const sizes = measureProductionFiles(REPO_ROOT);
    expect(sizes.size).toBeGreaterThan(1000);
    expect(evaluateRatchet(manifest, sizes)).toEqual([]);
  });
});
