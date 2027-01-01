/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { userShellStatusLabel } from './userShellStatus';

function createTranslator() {
  return vi.fn((key: string, vars?: Record<string, string | number>) =>
    vars ? `${key}:${vars['code']}` : key,
  );
}

describe('userShellStatusLabel', () => {
  it('covers every status branch and failed exit-code fallback', () => {
    const t = createTranslator();
    expect(userShellStatusLabel('running', undefined, t)).toBe(
      'shell.result.running',
    );
    expect(userShellStatusLabel('aborted', 1, t)).toBe('shell.card.aborted');
    expect(userShellStatusLabel('timed_out', 1, t)).toBe('shell.card.timedOut');
    expect(userShellStatusLabel('failed', 7, t)).toBe('shell.card.exitCode:7');
    expect(userShellStatusLabel('failed', null, t)).toBe('shell.card.failed');
    expect(userShellStatusLabel('failed', undefined, t)).toBe(
      'shell.card.failed',
    );
    expect(userShellStatusLabel(undefined, 0, t)).toBeUndefined();
    expect(userShellStatusLabel(undefined, 3, t)).toBe('shell.card.exitCode:3');
    expect(userShellStatusLabel(undefined, null, t)).toBeUndefined();
    expect(userShellStatusLabel(undefined, undefined, t)).toBeUndefined();
    expect(t).toHaveBeenCalledWith('shell.card.exitCode', { code: 3 });
  });
});
