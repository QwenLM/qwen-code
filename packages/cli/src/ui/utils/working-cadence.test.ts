/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  blendHexColors,
  buildShimmerSegments,
  getSettleColor,
  getWorkingPulseColor,
  SETTLE_EASE_OUT,
  shouldUseMotionTransitions,
} from './working-cadence.js';

describe('working-cadence', () => {
  it('returns undefined when noColor is set', () => {
    expect(
      getWorkingPulseColor(0, 'thinking', { noColor: true }),
    ).toBeUndefined();
    expect(
      getWorkingPulseColor(2, 'streaming', { noColor: true }),
    ).toBeUndefined();
    expect(getWorkingPulseColor(2, 'tool', { noColor: true })).toBeUndefined();
    expect(
      getWorkingPulseColor(0, 'waiting', { noColor: true }),
    ).toBeUndefined();
  });

  it('returns distinct phase-aware harmonic colors for thinking, streaming, tool, and waiting', () => {
    const thinking0 = getWorkingPulseColor(0, 'thinking');
    const thinking2 = getWorkingPulseColor(2, 'thinking');
    const streaming0 = getWorkingPulseColor(0, 'streaming');
    const tool0 = getWorkingPulseColor(0, 'tool');
    const waiting = getWorkingPulseColor(0, 'waiting');

    expect(thinking0).toMatch(/^#[0-9a-f]{6}$/i);
    expect(thinking2).not.toBe(thinking0);
    expect(streaming0).not.toBe(thinking0);
    expect(tool0).toMatch(/^#[0-9a-f]{6}$/i);
    expect(tool0).not.toBe(thinking0);
    expect(waiting).not.toBe(streaming0);
  });

  it('adapts ramps for light themes', () => {
    const dark = getWorkingPulseColor(2, 'streaming', { isLight: false });
    const light = getWorkingPulseColor(2, 'streaming', { isLight: true });
    expect(light).toMatch(/^#[0-9a-f]{6}$/i);
    expect(light).not.toBe(dark);

    const toolDark = getWorkingPulseColor(2, 'tool', { isLight: false });
    const toolLight = getWorkingPulseColor(2, 'tool', { isLight: true });
    expect(toolLight).toMatch(/^#[0-9a-f]{6}$/i);
    expect(toolLight).not.toBe(toolDark);
  });

  it('blends hex colors smoothly and falls back cleanly for non-hex values', () => {
    expect(blendHexColors('#000000', '#ffffff', 0)).toBe('#000000');
    expect(blendHexColors('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(blendHexColors('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(blendHexColors('gray', 'green', 0.2)).toBe('gray');
    expect(blendHexColors('gray', 'green', 0.8)).toBe('green');
  });

  it('builds lossless shimmer segments with highlight wave advancing by frame', () => {
    const text = 'Running 2 commands…';
    const segs0 = buildShimmerSegments(text, 0, {
      baseColor: '#71717a',
      peakColor: '#f4f4f5',
    });
    const segs6 = buildShimmerSegments(text, 6, {
      baseColor: '#71717a',
      peakColor: '#f4f4f5',
    });

    expect(segs0.map((s) => s.text).join('')).toBe(text);
    expect(segs6.map((s) => s.text).join('')).toBe(text);
    expect(segs6.length).toBeGreaterThan(1);
    expect(segs6.some((s) => s.color !== '#71717a')).toBe(true);
  });

  it('eases settle colors from flash to settled tone', () => {
    const start = getSettleColor(0, '#22c55e', '#d1fae5');
    const mid = getSettleColor(2, '#22c55e', '#d1fae5');
    const end = getSettleColor(
      SETTLE_EASE_OUT.length - 1,
      '#22c55e',
      '#d1fae5',
    );
    expect(start).toBe('#d1fae5');
    expect(mid).not.toBe('#22c55e');
    expect(mid).not.toBe('#d1fae5');
    expect(end).toBe('#22c55e');
  });

  it('gates motion transitions to interactive TTYs with env override', () => {
    expect(shouldUseMotionTransitions({}, true)).toBe(true);
    expect(shouldUseMotionTransitions({}, false)).toBe(false);
    expect(shouldUseMotionTransitions({ CI: '1' }, true)).toBe(false);
    expect(shouldUseMotionTransitions({ NO_COLOR: '1' }, true)).toBe(false);
    expect(shouldUseMotionTransitions({ VITEST: 'true' }, true)).toBe(false);
    expect(shouldUseMotionTransitions({ TMUX: '/tmp/tmux' }, true)).toBe(false);
    expect(shouldUseMotionTransitions({ QWEN_STREAM_SMOOTH: '0' }, true)).toBe(
      false,
    );
    expect(
      shouldUseMotionTransitions({ CI: '1', QWEN_STREAM_SMOOTH: '1' }, false),
    ).toBe(true);
  });
});
