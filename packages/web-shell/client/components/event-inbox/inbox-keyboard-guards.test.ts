// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { hasOpenOverlayOverPanel } from './inbox-keyboard-guards';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('hasOpenOverlayOverPanel', () => {
  it('uses the shared open-overlay selector including tooltips', () => {
    const tooltip = document.createElement('div');
    tooltip.dataset['slot'] = 'tooltip-content';
    tooltip.dataset['state'] = 'instant-open';
    document.body.append(tooltip);
    expect(hasOpenOverlayOverPanel(null)).toBe(true);
    tooltip.dataset['state'] = 'closed';
    expect(hasOpenOverlayOverPanel(null)).toBe(false);
  });

  it('checks the shadow portal root for open surfaces', () => {
    const root = document.createElement('div');
    const select = document.createElement('div');
    select.dataset['slot'] = 'select-content';
    select.dataset['state'] = 'open';
    root.append(select);
    expect(hasOpenOverlayOverPanel(root)).toBe(true);
  });
});
