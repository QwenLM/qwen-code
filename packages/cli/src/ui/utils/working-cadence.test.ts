/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getWorkingPulseColor } from './working-cadence.js';

describe('working-cadence', () => {
  it('returns undefined when noColor is set', () => {
    expect(
      getWorkingPulseColor(0, 'thinking', { noColor: true }),
    ).toBeUndefined();
    expect(
      getWorkingPulseColor(2, 'streaming', { noColor: true }),
    ).toBeUndefined();
    expect(
      getWorkingPulseColor(0, 'waiting', { noColor: true }),
    ).toBeUndefined();
  });

  it('returns distinct phase-aware harmonic colors for thinking, streaming, and waiting', () => {
    const thinking0 = getWorkingPulseColor(0, 'thinking');
    const thinking2 = getWorkingPulseColor(2, 'thinking');
    const streaming0 = getWorkingPulseColor(0, 'streaming');
    const waiting = getWorkingPulseColor(0, 'waiting');

    expect(thinking0).toMatch(/^#[0-9a-f]{6}$/i);
    expect(thinking2).not.toBe(thinking0);
    expect(streaming0).not.toBe(thinking0);
    expect(waiting).not.toBe(streaming0);
  });

  it('adapts ramps for light themes', () => {
    const dark = getWorkingPulseColor(2, 'streaming', { isLight: false });
    const light = getWorkingPulseColor(2, 'streaming', { isLight: true });
    expect(light).toMatch(/^#[0-9a-f]{6}$/i);
    expect(light).not.toBe(dark);
  });
});
