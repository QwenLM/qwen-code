/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  fileURLToPath(new URL('./WebShellSidebar.module.css', import.meta.url)),
  'utf8',
);

describe('workspace header actions visibility contract', () => {
  it.each([
    ['.workspaceHeaderActions[data-workspace-actions]', true],
    [
      '.sidebar.mobileOpen .workspaceHeaderActions[data-workspace-actions]',
      false,
    ],
  ])(
    'keeps %s visible and interactive in non-hover contexts',
    (selector, coarse) => {
      const root = postcss.parse(css);
      let matched = 0;
      root.walkRules((rule) => {
        if (rule.selector !== selector) return;
        const parent = rule.parent;
        const isCoarse =
          parent?.type === 'atrule' &&
          parent.name === 'media' &&
          parent.params === '(pointer: coarse)';
        if (isCoarse !== coarse) return;
        matched += 1;
        const values = Object.fromEntries(
          rule.nodes.map((n) => [
            (n as postcss.Declaration).prop,
            (n as postcss.Declaration).value,
          ]),
        );
        expect(values).toMatchObject({
          visibility: 'visible',
          opacity: '1',
          'pointer-events': 'auto',
        });
      });
      expect(matched).toBeGreaterThan(0);
    },
  );
});
