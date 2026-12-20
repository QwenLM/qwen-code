/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { subSessionCompletionTtlMsFromSettings } from './sub-session-settings.js';

describe('subSessionCompletionTtlMsFromSettings', () => {
  it('passes through non-negative integer hours', () => {
    expect(
      subSessionCompletionTtlMsFromSettings({
        subSessionCompletionTtlHours: 24,
      }),
    ).toEqual({ completionTtlMs: 86_400_000 });
    expect(
      subSessionCompletionTtlMsFromSettings({
        subSessionCompletionTtlHours: 2,
      }),
    ).toEqual({ completionTtlMs: 7_200_000 });
    // 0 is VALID: it disables auto-removal (the pre-TTL behavior).
    expect(
      subSessionCompletionTtlMsFromSettings({
        subSessionCompletionTtlHours: 0,
      }),
    ).toEqual({ completionTtlMs: 0 });
  });

  it('omits the key when absent so the launcher default applies, without warning', () => {
    const onWarning = vi.fn();
    expect(subSessionCompletionTtlMsFromSettings({}, onWarning)).toEqual({});
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('rejects negative, fractional, string, and NaN values', () => {
    const onWarning = vi.fn();
    for (const value of [-1, 1.5, '10', Number.NaN]) {
      expect(
        subSessionCompletionTtlMsFromSettings(
          { subSessionCompletionTtlHours: value },
          onWarning,
        ),
      ).toEqual({});
    }
    expect(onWarning).toHaveBeenCalledTimes(4);
  });

  it('warns naming the present-but-invalid key', () => {
    const onWarning = vi.fn();
    subSessionCompletionTtlMsFromSettings(
      { subSessionCompletionTtlHours: '-2' },
      onWarning,
    );
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0][0]).toContain(
      'serve.subSessionCompletionTtlHours',
    );
    expect(onWarning.mock.calls[0][0]).toContain('"-2"');
  });
});
