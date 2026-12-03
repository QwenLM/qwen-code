/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

// `eslint-plugin-oxlint` derives its delegation from `.oxlintrc.json`. The
// `correctness` category is off there, but a future plugin version (or an
// added category) could still disable `react-hooks/exhaustive-deps`, which
// ESLint keeps unscoped precisely so hook modules living in plain `.ts` files
// stay covered. Pin the behavior, not the config text.
describe('react-hooks flat-config integration', () => {
  const eslint = new ESLint({
    cwd: process.cwd(),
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
});
