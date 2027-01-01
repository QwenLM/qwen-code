/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  new URL('./GoalFilters.module.css', import.meta.url),
  'utf8',
);
const coarseBlock =
  css.match(/@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';

describe('GoalFilters stylesheet', () => {
  it('keeps 44px touch targets for controls and portaled menu items in coarse-pointer mode', () => {
    expect(coarseBlock).toMatch(
      /\.row\s*:is\(input,\s*button\)\s*\{[^}]*min-height:\s*44px/,
    );
    expect(coarseBlock).toMatch(
      /\.menu\s+\[data-slot='dropdown-menu-radio-item'\]\s*\{[^}]*min-height:\s*44px/,
    );
  });

  it('does not override the shared mobile search font-size', () => {
    expect(css).not.toMatch(/font-size\s*:/);
  });
});
