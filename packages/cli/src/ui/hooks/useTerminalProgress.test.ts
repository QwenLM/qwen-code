/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { StreamingState } from '../types.js';
import { BEL, OSC_PREFIX } from '../../utils/osc.js';

const mockWrite = vi.hoisted(() => {
  delete process.env['TMUX'];
  delete process.env['STY'];
  return vi.fn();
});

vi.mock('ink', () => ({
  useStdout: () => ({
    stdout: {
      isTTY: true,
      write: mockWrite,
    },
  }),
}));

import { useTerminalProgress } from './useTerminalProgress.js';

describe('useTerminalProgress', () => {
  const originalEnv = { ...process.env };
  let originalIsTTY: PropertyDescriptor | undefined;

  beforeEach(() => {
    mockWrite.mockReset();
    originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: true,
    });
    delete process.env['TMUX'];
    delete process.env['STY'];
    delete process.env['ConEmuPID'];
    delete process.env['WT_SESSION'];
    delete process.env['TERM_PROGRAM'];
    delete process.env['TERM'];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    if (originalIsTTY) {
      Object.defineProperty(process.stdout, 'isTTY', originalIsTTY);
    } else {
      delete (process.stdout as unknown as Record<string, unknown>)['isTTY'];
    }
  });

  it.each([
    { TERM_PROGRAM: 'witty' },
    { TERM: 'xterm-witty' },
  ])('emits OSC 9;4 indeterminate progress for Witty (%j)', (env) => {
    Object.assign(process.env, env);

    const { unmount } = renderHook(() =>
      useTerminalProgress(StreamingState.Responding, true),
    );

    expect(mockWrite).toHaveBeenCalledWith(`${OSC_PREFIX}9;4;3;;${BEL}`);

    unmount();

    expect(mockWrite).toHaveBeenLastCalledWith(`${OSC_PREFIX}9;4;0;${BEL}`);
  });

  it('clears progress when idle on Witty', () => {
    process.env['TERM_PROGRAM'] = 'witty';

    renderHook(() => useTerminalProgress(StreamingState.Idle, false));

    expect(mockWrite).toHaveBeenCalledWith(`${OSC_PREFIX}9;4;0;${BEL}`);
  });
});
