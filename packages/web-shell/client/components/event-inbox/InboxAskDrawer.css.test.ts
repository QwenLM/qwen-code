// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const normalizedCss = readFileSync(
  resolve(__dirname, 'InboxAskDrawer.module.css'),
  'utf8',
)
  .replace(/\s+/g, ' ')
  .trim();

describe('InboxAskDrawer CSS', () => {
  it('hides the answer body and footer while the source preview is open', () => {
    expect(normalizedCss).toMatch(
      /\.body\.hidden, \.footer\.hidden \{ display: none; \}/,
    );
  });
});
