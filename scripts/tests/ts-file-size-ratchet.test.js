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
      isMeasuredProductionFile(
        'packages/core/src/telemetry/loggers.test.circular.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/managed/managed-diagnostics.test-fixtures.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/channels/qr-login-contract.type-test.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile(
        'packages/core/src/agents/runtime/agent-core-test-mock.ts',
      ),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/core/src/utils/bun-pty-test-utils.ts'),
    ).toBe(false);
    expect(
      isMeasuredProductionFile('packages/cli/src/serve/test-tls-cert.ts'),
    ).toBe(false);
    expect(isMeasuredProductionFile('packages/core/src/mocks/msw.ts')).toBe(
      false,
    );
    // Production files containing "test" or "stub" in their name stay measured
    expect(
      isMeasuredProductionFile(
        'packages/cli/src/commands/review/test-efficacy.ts',
      ),
    ).toBe(true);
    expect(
      isMeasuredProductionFile(
        'packages/web-shell/client/components/sidebar/pr-attention-messages.transcript-stub.ts',
      ),
    ).toBe(true);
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

  it('keeps pins below largeFileThreshold enforced and rejects malformed manifests or non-normalized pin keys', () => {
    const shrunkManifest = {
      largeFileThreshold: 5000,
      globalMaxLines: 10000,
      pins: {
        'packages/cli/src/shrunk.ts': 4500,
      },
    };
    expect(
      evaluateRatchet(
        shrunkManifest,
        new Map([['packages/cli/src/shrunk.ts', 4500]]),
      ),
    ).toEqual([]);
    expect(
      evaluateRatchet(
        shrunkManifest,
        new Map([['packages/cli/src/shrunk.ts', 4501]]),
      ),
    ).toEqual([
      expect.stringContaining(
        'packages/cli/src/shrunk.ts grew to 4501 lines, above its ratchet ceiling 4500',
      ),
    ]);

    expect(evaluateRatchet(null, new Map())).toEqual([
      expect.stringContaining('must be an object containing a `pins` map'),
    ]);
    const invalidFields = evaluateRatchet(
      {
        largeFileThreshold: 0,
        globalMaxLines: 100.5,
        pins: {
          'packages\\cli\\src\\win.ts': -5,
        },
      },
      new Map([['packages/cli/src/win.ts', 10]]),
    );
    expect(
      invalidFields.some((v) =>
        v.includes('largeFileThreshold must be a positive integer'),
      ),
    ).toBe(true);
    expect(
      invalidFields.some((v) =>
        v.includes('globalMaxLines must be an integer >= largeFileThreshold'),
      ),
    ).toBe(true);
    expect(
      invalidFields.some((v) =>
        v.includes('must have a positive integer ceiling'),
      ),
    ).toBe(true);

    const nonNormalizedPin = evaluateRatchet(
      {
        largeFileThreshold: 5000,
        globalMaxLines: 10000,
        pins: {
          'packages\\cli\\src\\win.ts': 6000,
        },
      },
      new Map([['packages/cli/src/win.ts', 5500]]),
    );
    expect(
      nonNormalizedPin.some((v) =>
        v.includes('stale ratchet pin "packages\\cli\\src\\win.ts"'),
      ),
    ).toBe(true);

    // Rejects an empty pins map even when all measured files sit below threshold
    expect(
      evaluateRatchet(
        {
          largeFileThreshold: 5000,
          globalMaxLines: 10000,
          pins: {},
        },
        new Map([['packages/core/src/small.ts', 100]]),
      ),
    ).toEqual(['ratchet manifest `pins` must not be empty']);

    // Rejects an integer globalMaxLines below largeFileThreshold independently of integer validation
    expect(
      evaluateRatchet(
        {
          largeFileThreshold: 5000,
          globalMaxLines: 4000,
          pins: {
            'packages/core/src/small.ts': 4000,
          },
        },
        new Map([['packages/core/src/small.ts', 4000]]),
      ),
    ).toEqual([
      'globalMaxLines must be an integer >= largeFileThreshold (got 4000)',
    ]);
  });

  it('exits non-zero with actionable diagnostics when the standalone CLI detects a violation', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ts-ratchet-cli-'));
    try {
      mkdirSync(join(tmp, 'scripts'), { recursive: true });
      for (const root of SOURCE_ROOTS) {
        mkdirSync(join(tmp, root), { recursive: true });
      }
      copyFileSync(
        resolve(REPO_ROOT, 'scripts/ts-file-size-ratchet.mjs'),
        join(tmp, 'scripts/ts-file-size-ratchet.mjs'),
      );
      writeFileSync(
        join(tmp, 'packages/core/src/overgrown.ts'),
        'export const x = 1;\n'.repeat(12),
      );
      writeFileSync(
        join(tmp, 'scripts/ts-file-size-ratchet.json'),
        JSON.stringify({
          largeFileThreshold: 10,
          globalMaxLines: 20,
          pins: {
            'packages/core/src/overgrown.ts': 10,
          },
        }),
      );

      const failRun = spawnSync(
        process.execPath,
        [join(tmp, 'scripts/ts-file-size-ratchet.mjs')],
        { cwd: tmp, encoding: 'utf8' },
      );
      expect(failRun.status).toBe(1);
      expect(failRun.stderr).toContain(
        'packages/core/src/overgrown.ts grew to 12 lines, above its ratchet ceiling 10',
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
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

  it('passes when invoked as a standalone CLI against the repository', () => {
    const run = spawnSync(
      process.execPath,
      [resolve(REPO_ROOT, 'scripts/ts-file-size-ratchet.mjs')],
      { cwd: tmpdir(), encoding: 'utf8' },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('TS file-size ratchet passed:');
  });
});
