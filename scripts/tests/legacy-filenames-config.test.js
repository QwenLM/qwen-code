/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';
import { legacyFilenames } from '../../eslint.legacy-filenames.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SCOPED_ROOTS = ['packages/core/src', 'packages/cli/src'];
// Matches eslint.config.js global ignores that can fall under packages/{core,cli}/src.
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist']);
const GLOBALLY_IGNORED_PREFIXES = [
  'packages/core/src/skills/bundled/browser-use/runtime/',
];
const KEBAB_CASE_RE =
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const FORBIDDEN_ENTRY_CHARS_RE = /[/*?[\]{}\\]/;

function collectTsBasenames(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    const relPath = relative(REPO_ROOT, fullPath).split(sep).join('/');
    if (
      GLOBALLY_IGNORED_PREFIXES.some((prefix) =>
        `${relPath}/`.startsWith(prefix),
      )
    ) {
      continue;
    }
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
      cwd: REPO_ROOT,
      overrideConfigFile: resolve(REPO_ROOT, 'eslint.config.js'),
      ruleFilter: ({ ruleId }) =>
        ruleId === 'check-file/filename-naming-convention',
    });
    const [
      camelInCli,
      camelInCore,
      kebabInCli,
      legacyInCli,
      legacyDottedTestInCli,
      legacyPrefixCollisionInCli,
    ] = await Promise.all([
      eslint.lintText('export const value = 1;\n', {
        filePath: resolve(REPO_ROOT, 'packages/cli/src/ui/fixtureCamelCase.ts'),
      }),
      eslint.lintText('export const value = 1;\n', {
        filePath: resolve(
          REPO_ROOT,
          'packages/core/src/utils/fixtureCamelCase.ts',
        ),
      }),
      eslint.lintText('export const value = 1;\n', {
        filePath: resolve(
          REPO_ROOT,
          'packages/cli/src/ui/fixture-kebab-case.ts',
        ),
      }),
      eslint.lintText('export const value = 1;\n', {
        filePath: resolve(
          REPO_ROOT,
          `packages/cli/src/ui/${legacyFilenames[0]}.ts`,
        ),
      }),
      eslint.lintText('export const value = 1;\n', {
        filePath: resolve(
          REPO_ROOT,
          `packages/cli/src/ui/${legacyFilenames[0]}.test.ts`,
        ),
      }),
      eslint.lintText('export const value = 1;\n', {
        filePath: resolve(
          REPO_ROOT,
          `packages/cli/src/ui/${legacyFilenames[0]}Extra.ts`,
        ),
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
    expect(hasViolation(legacyDottedTestInCli)).toBe(false);
    expect(hasViolation(legacyPrefixCollisionInCli)).toBe(true);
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

  it('contains only unique non-kebab filename stems without path or glob characters', () => {
    expect(legacyFilenames.length).toBeGreaterThan(0);
    const seen = new Set();
    const duplicates = [];
    const invalid = [];
    const redundantKebab = [];
    for (const name of legacyFilenames) {
      if (
        typeof name !== 'string' ||
        name.length === 0 ||
        FORBIDDEN_ENTRY_CHARS_RE.test(name)
      ) {
        invalid.push(name);
      } else if (KEBAB_CASE_RE.test(name)) {
        redundantKebab.push(name);
      }
      if (seen.has(name)) duplicates.push(name);
      seen.add(name);
    }
    expect(invalid).toEqual([]);
    expect(redundantKebab).toEqual([]);
    expect(duplicates).toEqual([]);
  });

  it('lists only entries that still match a .ts file in packages/core/src or packages/cli/src', () => {
    const basenames = SCOPED_ROOTS.flatMap((root) =>
      collectTsBasenames(resolve(REPO_ROOT, root)),
    );
    expect(basenames.length).toBeGreaterThan(0);
    const stale = legacyFilenames.filter(
      (name) => !basenames.some((base) => matchesLegacyFilename(name, base)),
    );
    expect(stale).toEqual([]);
  });
});
