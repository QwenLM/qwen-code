/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  gitProbe: vi.fn(),
}));

vi.mock('@qwen-code/serve/support/commands/review/lib/git.js', () => ({
  gitProbe: mocks.gitProbe,
}));

import { loadCombined } from './load-rules.js';

describe('loadCombined partial nested-rule scan failures', () => {
  beforeEach(() => {
    mocks.gitProbe.mockReset();
  });

  it('records unread when a later ls-tree batch fails after an earlier batch succeeded', () => {
    const paths = Array.from(
      { length: 101 },
      (_, i) => `pkg${String(i).padStart(3, '0')}/file.ts`,
    );
    let lsTreeCalls = 0;
    mocks.gitProbe.mockImplementation((...args: string[]) => {
      if (args.includes('ls-tree')) {
        lsTreeCalls += 1;
        if (lsTreeCalls === 1) {
          return {
            out: '100644 blob deadbeef\tpkg000/AGENTS.md\0',
            status: 0,
            refusal: null,
          };
        }
        return { out: null, status: 128, refusal: null };
      }
      return { out: null, status: 128, refusal: null };
    });

    const res = loadCombined('origin/main', { paths });
    expect(lsTreeCalls).toBe(2);
    expect(res.unread).toEqual([
      'nested AGENTS.md/QWEN.md (partial scan; ls-tree exited 128)',
    ]);
  });

  it('stays silent when the first batch fails (bad or unknown base ref)', () => {
    mocks.gitProbe.mockReturnValue({ out: null, status: 128, refusal: null });
    const res = loadCombined('origin/main', { paths: ['pkg000/file.ts'] });
    expect(res.unread).toEqual([]);
  });
});
