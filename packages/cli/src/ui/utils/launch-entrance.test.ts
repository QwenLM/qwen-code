/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, afterEach } from 'vitest';
import {
  computeHairlineReveal,
  computeSpecularLogoRowColors,
  isUserKeyInterrupt,
  markLaunchEntrancePlayed,
  resetLaunchEntranceForTest,
  shouldPlayLaunchEntrance,
} from './launch-entrance.js';

describe('launch-entrance', () => {
  afterEach(() => {
    resetLaunchEntranceForTest();
  });

  it('degrades silently to static in test / CI / static-fallback / screen-reader / noColor environments', () => {
    expect(shouldPlayLaunchEntrance()).toBe(false);
    expect(shouldPlayLaunchEntrance({ screenReader: true })).toBe(false);
    expect(shouldPlayLaunchEntrance({ noColor: true })).toBe(false);
    expect(shouldPlayLaunchEntrance({ isStaticFallback: true })).toBe(false);
    markLaunchEntrancePlayed();
    expect(shouldPlayLaunchEntrance()).toBe(false);
  });

  it('accepts genuine user keypresses and ignores terminal startup control noise', () => {
    expect(isUserKeyInterrupt({ name: 'a', sequence: 'a' })).toBe(true);
    expect(isUserKeyInterrupt({ name: 'return', sequence: '\r' })).toBe(true);
    expect(isUserKeyInterrupt({ name: 'escape', sequence: '\x1b' })).toBe(true);
    expect(isUserKeyInterrupt({ name: 'c', ctrl: true })).toBe(true);
    expect(isUserKeyInterrupt({ sequence: '/' })).toBe(true);
    // Focus-in, OSC replies, and unknown CSI sequences must NOT abort the sweep.
    expect(isUserKeyInterrupt({ name: 'focus', sequence: '\x1b[I' })).toBe(
      false,
    );
    expect(
      isUserKeyInterrupt({ sequence: '\x1b]11;rgb:1212/1212/1414\x07' }),
    ).toBe(false);
    expect(
      isUserKeyInterrupt({ name: 'mouse', sequence: '\x1b[<35;1;1M' }),
    ).toBe(false);
    expect(isUserKeyInterrupt({})).toBe(false);
  });

  it('computes diagonal specular highlight colors while animating and returns null when settled', () => {
    const mid = computeSpecularLogoRowColors(
      ['#a594e8', '#c4b5fd'],
      32,
      0,
      0.5,
      false,
    );
    expect(mid).toHaveLength(32);
    expect(mid?.every((c) => /^#[0-9a-f]{6}$/i.test(c))).toBe(true);
    // Settled progress drops back to standard static gradient
    expect(
      computeSpecularLogoRowColors(['#a594e8', '#c4b5fd'], 32, 0, 1, false),
    ).toBeNull();
  });

  it('reveals hairline monotonically without changing total column width', () => {
    const start = computeHairlineReveal(44, 0);
    const mid = computeHairlineReveal(44, 0.5);
    const end = computeHairlineReveal(44, 1);

    expect(start.drawn + start.trail).toBe(44);
    expect(mid.drawn + mid.trail).toBe(44);
    expect(mid.drawn).toBeGreaterThan(start.drawn);
    expect(end).toEqual({ drawn: 44, trail: 0 });
  });
});
