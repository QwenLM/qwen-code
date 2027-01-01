/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  new URL('./GoalStatusStrip.module.css', import.meta.url),
  'utf8',
);
const coarseBlock =
  css.match(/@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';

describe('GoalStatusStrip stylesheet', () => {
  it('keeps 44px touch targets for the summary and action controls on coarse pointers', () => {
    expect(coarseBlock).toMatch(/\.summary[^{]*\{[^}]*min-height:\s*44px/);
    expect(coarseBlock).toMatch(/\.action[^{]*\{[^}]*min-height:\s*44px/);
    expect(coarseBlock).toMatch(/\.action[^{]*\{[^}]*min-width:\s*44px/);
  });
});
