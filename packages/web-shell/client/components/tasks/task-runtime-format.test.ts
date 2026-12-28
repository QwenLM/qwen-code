/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildStableEventKeys,
  formatCpuDuration,
  formatDeltaMs,
  sanitizeLogFilename,
} from './task-runtime-format';

describe('task-runtime-format', () => {
  it('keeps rounded CPU durations inside their formatting band', () => {
    expect(formatCpuDuration(999.6)).toBe('999 ms');
    expect(formatCpuDuration(999)).toBe('999 ms');
    expect(formatCpuDuration(1000)).toBe('1.0s');
    expect(formatCpuDuration(59_960)).toBe('59.9s');
    expect(formatCpuDuration(60_000)).not.toBe('60.0s');
    expect(formatCpuDuration(60_000)).toMatch(/^1m/);
    expect(formatDeltaMs(999.6)).toBe('999 ms');
    expect(formatDeltaMs(250)).toBe('250 ms');
    expect(formatDeltaMs(1500)).toBe('1.5s');
  });

  it('marks downloads of truncated logs as partial', () => {
    expect(sanitizeLogFilename('bg_1f9bc0c4')).toBe('bg_1f9bc0c4.log');
    expect(sanitizeLogFilename('bg_1f9bc0c4', { partial: true })).toBe(
      'bg_1f9bc0c4.partial.log',
    );
    expect(sanitizeLogFilename('a/b c', { partial: false })).toBe('a-b-c.log');
  });

  it('builds stable event keys across ring-buffer rotation and keeps duplicate disambiguation', () => {
    const first = [
      { at: 100, line: 'one' },
      { at: 200, line: 'two' },
    ];
    const second = [
      { at: 200, line: 'two' },
      { at: 300, line: 'three' },
    ];
    expect(buildStableEventKeys(first)[1]).toBe(
      buildStableEventKeys(second)[0],
    );
    const duplicates = buildStableEventKeys([
      { at: 100, line: 'same' },
      { at: 100, line: 'same' },
    ]);
    expect(new Set(duplicates).size).toBe(2);

    // Length prefix keeps keys injective even when raw lines end in `#1`.
    const adversarial = buildStableEventKeys([
      { at: 1, line: 'a' },
      { at: 1, line: 'a' },
      { at: 1, line: 'a#1' },
    ]);
    expect(new Set(adversarial).size).toBe(3);
  });
});
