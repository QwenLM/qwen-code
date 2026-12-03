/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';
import { legacyFilenames } from '../../eslint.legacy-filenames.mjs';

const SCOPED_ROOTS = ['packages/core/src', 'packages/cli/src'];

function collectTsBasenames(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsBasenames(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(entry.name);
    }
  }
  return out;
}

// Mirrors eslint.config.js's `legacyFilenames.flatMap((name) => ['**/' + name + '.ts', '**/' + name + '.*.ts'])`.
function matchesLegacyFilename(entry, basename) {
  return (
    entry.length > 0 &&
    basename.endsWith('.ts') &&
    (basename === `${entry}.ts` || basename.startsWith(`${entry}.`))
  );
}

describe('legacy filenames flat-config integration', () => {
  it('enforces kebab-case for new .ts files while exempting legacy entries', async () => {
    const eslint = new ESLint({
      cwd: process.cwd(),
      overrideConfigFile: 'eslint.config.js',
    });
    const [camelInCli, camelInCore, kebabInCli, legacyInCli] =
      await Promise.all([
        eslint.lintText('export const value = 1;\n', {
          filePath: 'packages/cli/src/ui/fixtureCamelCase.ts',
        }),
        eslint.lintText('export const value = 1;\n', {
          filePath: 'packages/core/src/utils/fixtureCamelCase.ts',
        }),
        eslint.lintText('export const value = 1;\n', {
          filePath: 'packages/cli/src/ui/fixture-kebab-case.ts',
        }),
        eslint.lintText('export const value = 1;\n', {
          filePath: `packages/cli/src/ui/${legacyFilenames[0]}.ts`,
        }),
      ]);

    const hasViolation = (results) =>
      results.some((r) =>
        r.messages.some(
          (m) => m.ruleId === 'check-file/filename-naming-convention',
        ),
      );

    expect(hasViolation(camelInCli)).toBe(true);
    expect(hasViolation(camelInCore)).toBe(true);
    expect(hasViolation(kebabInCli)).toBe(false);
    expect(hasViolation(legacyInCli)).toBe(false);
  });

  it('matches exact and dotted .ts basenames without prefix false positives', () => {
    expect(matchesLegacyFilename('acpAgent', 'acpAgent.ts')).toBe(true);
    expect(matchesLegacyFilename('acpAgent', 'acpAgent.worktree.test.ts')).toBe(
      true,
    );
    expect(matchesLegacyFilename('acpAgent', 'acpAgentExtra.ts')).toBe(false);
    expect(matchesLegacyFilename('acpAgent', 'acpAgent.tsx')).toBe(false);
    expect(matchesLegacyFilename('eventBus', 'otherEventBus.ts')).toBe(false);
  });

  it('has no duplicate entries', () => {
    expect(legacyFilenames.length).toBeGreaterThan(0);
    const seen = new Set();
    const duplicates = [];
    for (const name of legacyFilenames) {
      if (seen.has(name)) duplicates.push(name);
      seen.add(name);
    }
    expect(duplicates).toEqual([]);
  });

  it('lists only entries that still match a .ts file in packages/core/src or packages/cli/src', () => {
    const basenames = SCOPED_ROOTS.flatMap((root) => collectTsBasenames(root));
    expect(basenames.length).toBeGreaterThan(0);
    const stale = legacyFilenames.filter(
      (name) => !basenames.some((base) => matchesLegacyFilename(name, base)),
    );
    expect(stale).toEqual([]);
  });
});
