/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  resolve(__dirname, 'PrReviewGuideSection.module.css'),
  'utf8',
);

describe('PrReviewGuideSection CSS', () => {
  it('uses theme-aware semantic color tokens for status badges and +/- stats', () => {
    const rules: Array<[string, string]> = [
      ['statusAdded', '--success-color'],
      ['statusRemoved', '--error-color'],
      ['statusModified', '--warning-color'],
      ['statusRenamed', '--session-running-color'],
      ['statAdd', '--success-color'],
      ['statDel', '--error-color'],
    ];
    for (const [className, token] of rules) {
      const match = css.match(new RegExp(`\\.${className}\\s*\\{[^}]*\\}`));
      expect(match, `${className} rule`).not.toBeNull();
      expect(match![0], `${className} color token`).toContain(
        `color: var(${token},`,
      );
    }
  });
});
