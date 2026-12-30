/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { materializeLazyWorktree } = vi.hoisted(() => ({
  materializeLazyWorktree: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/services/lazy-worktree.js', () => ({
  materializeLazyWorktree,
}));

import { materializeShellCwd } from './session-shell-materialization.js';

describe('materializeShellCwd', () => {
  beforeEach(() => {
    materializeLazyWorktree.mockReset();
  });

  const cases: Array<
    [string, (controller: AbortController) => void, boolean | Error]
  > = [
    [
      'returns false when materialization rejects with AbortError after abort',
      (controller) => {
        controller.abort();
        materializeLazyWorktree.mockRejectedValueOnce(
          new DOMException('Aborted', 'AbortError'),
        );
      },
      false,
    ],
    [
      'rethrows a non-abort failure',
      () => {
        materializeLazyWorktree.mockRejectedValueOnce(
          new Error('checkout failed'),
        );
      },
      new Error('checkout failed'),
    ],
    [
      'returns false when abort lands after materialization resolves',
      (controller) => {
        materializeLazyWorktree.mockImplementationOnce(async () => {
          controller.abort();
        });
      },
      false,
    ],
  ];

  it.each(cases)('%s', async (_name, arrange, expected) => {
    const controller = new AbortController();
    arrange(controller);
    const result = materializeShellCwd('/tmp/worktree', controller.signal);
    if (expected instanceof Error) {
      await expect(result).rejects.toThrow(expected.message);
    } else {
      await expect(result).resolves.toBe(expected);
    }
  });
});
