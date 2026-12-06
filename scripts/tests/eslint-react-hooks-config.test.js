/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

// `eslint-plugin-oxlint` derives its delegation from `.oxlintrc.json`. Pin the
// behaviors that previously regressed across the Oxlint/ESLint boundary rather
// than config text alone.
describe('dual-track Oxlint + ESLint config integration', () => {
  const repoRoot = process.cwd();
  const isWin = process.platform === 'win32';
  // `node_modules/.bin/*` shims are `.cmd` wrappers on Windows and need a
  // shell to execute.
  const spawnBin = (name, args) =>
    spawnSync(
      path.join(repoRoot, 'node_modules', '.bin', isWin ? `${name}.cmd` : name),
      args,
      { cwd: repoRoot, encoding: 'utf8', shell: isWin },
    );
  const eslint = new ESLint({
    cwd: repoRoot,
    overrideConfigFile: 'eslint.config.js',
  });

  it('keeps exhaustive-deps enabled for hook modules outside JSX/TSX', async () => {
    const [result] = await eslint.lintText(
      [
        "import { useEffect } from 'react';",
        'export function useThing(count) {',
        '  useEffect(() => {',
        '    globalThis.__value = count;',
        '  }, []);',
        '}',
        '',
      ].join('\n'),
      { filePath: 'packages/cli/src/ui/hooks/use-thing-probe.ts' },
    );

    expect(
      result.messages.some(
        (message) => message.ruleId === 'react-hooks/exhaustive-deps',
      ),
      JSON.stringify(result.messages),
    ).toBe(true);
  });

  it('enforces React createElement rules in plain .ts files', () => {
    const probeDir = path.join(
      repoRoot,
      'packages/cli/src/ui/commands/__oxlint-react-ts-probe__',
    );
    const probeFile = path.join(probeDir, 'danger-probe.ts');
    mkdirSync(probeDir, { recursive: true });
    writeFileSync(
      probeFile,
      [
        "import React from 'react';",
        'export const el = React.createElement(',
        "  'div',",
        "  { dangerouslySetInnerHTML: { __html: 'x' } },",
        "  'child',",
        ');',
        '',
      ].join('\n'),
    );
    try {
      const res = spawnBin('oxlint', ['--deny-warnings', probeFile]);
      expect(res.status, res.stdout + res.stderr).toBe(1);
      expect(res.stdout + res.stderr).toContain('no-danger-with-children');
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it('reports unused eslint-disable directives for ESLint-owned rules while ignoring delegated ones', async () => {
    const [owned] = await eslint.lintText(
      [
        '// eslint-disable-next-line no-restricted-syntax',
        'export const result = 1;',
        '',
      ].join('\n'),
      { filePath: 'packages/cli/src/ui/commands/unused-disable-probe.ts' },
    );
    expect(
      owned.messages.some(
        (message) =>
          message.ruleId === null &&
          message.message.includes('no-restricted-syntax'),
      ),
      JSON.stringify(owned.messages),
    ).toBe(true);

    const [delegated] = await eslint.lintText(
      [
        '// eslint-disable-next-line no-console',
        'export const result = 1;',
        '',
      ].join('\n'),
      { filePath: 'packages/cli/src/ui/commands/unused-disable-probe.ts' },
    );
    expect(delegated.messages, JSON.stringify(delegated.messages)).toEqual([]);
  });

  it('keeps cross-file import checks deterministic across consecutive runs without file caching', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    );
    expect(pkg.scripts.lint).not.toContain('--cache');
    expect(pkg.scripts['lint:ci']).not.toContain('--cache');

    const probeDir = path.join(
      repoRoot,
      'packages/cli/src/ui/commands/__cross-file-probe__',
    );
    const depFile = path.join(probeDir, 'widget.mjs');
    const importerFile = path.join(probeDir, 'use-widget.ts');
    mkdirSync(probeDir, { recursive: true });
    const runEslint = () =>
      spawnBin('eslint', [
        '--ext',
        '.ts,.tsx',
        '--max-warnings',
        '0',
        importerFile,
      ]);

    try {
      writeFileSync(
        depFile,
        'export default function Widget() { return 1; }\n',
      );
      writeFileSync(
        importerFile,
        "import Widget from './widget.mjs';\nexport const value = Widget();\n",
      );
      const clean = runEslint();
      expect(clean.status, clean.stdout + clean.stderr).toBe(0);

      // Mutate only the imported module: the importer's own content is unchanged.
      writeFileSync(
        depFile,
        'export const Widget = 2;\nexport default function defaultWidget() { return 1; }\n',
      );
      const afterMutation = runEslint();
      expect(
        afterMutation.status,
        afterMutation.stdout + afterMutation.stderr,
      ).toBe(1);
      expect(afterMutation.stdout + afterMutation.stderr).toContain(
        'import/no-named-as-default',
      );
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  });
});
