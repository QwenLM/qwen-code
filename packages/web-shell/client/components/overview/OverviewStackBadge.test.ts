/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CSS_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../SessionOverviewPanel.module.css',
);

describe('OverviewStackBadge touch targets', () => {
  it('expands the row pill and popover member hit areas to at least 44px on coarse pointers', () => {
    const css = readFileSync(CSS_PATH, 'utf8');
    const coarseIndex = css.indexOf('@media (pointer: coarse)');
    expect(coarseIndex).toBeGreaterThanOrEqual(0);
    const coarse = css.slice(coarseIndex);

    const trigger = /\.stackBadgeTrigger\s*\{([^}]*)\}/.exec(coarse)?.[1] ?? '';
    expect(trigger).toMatch(/padding:\s*12px/);
    expect(trigger).toMatch(/margin:\s*-12px/);

    const member = /\.stackMemberButton\s*\{([^}]*)\}/.exec(coarse)?.[1] ?? '';
    expect(member).toMatch(/min-height:\s*44px/);
  });
});
