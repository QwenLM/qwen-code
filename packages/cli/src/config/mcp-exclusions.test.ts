/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { blockingMcpExclusionPatterns } from './mcp-exclusions.js';

describe('blockingMcpExclusionPatterns', () => {
  it('allows an exact removable entry and names every covering blocker', () => {
    expect(
      blockingMcpExclusionPatterns('docs', [
        { patterns: ['docs'], removable: true },
        { patterns: ['doc*', 'other-*'], removable: true },
        { patterns: ['docs'], removable: false },
        { patterns: ['do?*'], removable: false },
      ]),
    ).toEqual(['doc*', 'docs', 'do?*']);
  });

  it('ignores patterns that do not cover the server', () => {
    expect(
      blockingMcpExclusionPatterns('docs', [
        { patterns: ['docs-*', 'docks'], removable: true },
      ]),
    ).toEqual([]);
  });
});
