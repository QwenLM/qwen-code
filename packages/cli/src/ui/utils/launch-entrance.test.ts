/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, afterEach } from 'vitest';
import {
  computeHairlineReveal,
  computeSpecularLogoRowColors,
  markLaunchEntrancePlayed,
  resetLaunchEntranceForTest,
  shouldPlayLaunchEntrance,
} from './launch-entrance.js';

describe('launch-entrance', () => {
  afterEach(() => {
    resetLaunchEntranceForTest();
  });

  it('degrades silently to static in test / CI / screen-reader / noColor environments', () => {
    expect(shouldPlayLaunchEntrance()).toBe(false);
    expect(shouldPlayLaunchEntrance({ screenReader: true })).toBe(false);
    expect(shouldPlayLaunchEntrance({ noColor: true })).toBe(false);
    markLaunchEntrancePlayed();
    expect(shouldPlayLaunchEntrance()).toBe(false);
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
