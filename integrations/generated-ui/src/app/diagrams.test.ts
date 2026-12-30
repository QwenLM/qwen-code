/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { ViewSurface } from './surface.js';

it.each([0, 2])(
  'restores authored SVG attributes after decorating with %i spare elements',
  (spare) => {
    const frame = document.createElement('iframe');
    document.body.replaceChildren(frame);
    const doc = frame.contentDocument!;
    const surface = new ViewSurface(frame, vi.fn(), vi.fn());
    surface.attach(
      doc,
      '<div id="pad">' +
        '<i></i>'.repeat(510 - spare) +
        '</div><svg class="gu-clock" id="icon" viewBox="0 0 20 20" fill="teal" aria-hidden="false" stroke-linecap="square"></svg>',
      '',
    );
    const icon = doc.getElementById('icon')!;
    expect(icon.querySelectorAll('path')).toHaveLength(spare);
    expect(icon.getAttribute('aria-hidden')).toBe(spare ? 'true' : 'false');
    surface.apply([
      { kind: 'text', id: 'pad', value: '' },
      {
        kind: 'html',
        id: 'icon',
        value: '<svg><circle cx="10" cy="10" r="8"/></svg>',
      },
    ]);
    expect(icon.querySelector('svg > circle')).not.toBeNull();
    expect(icon.getAttribute('viewBox')).toBe('0 0 20 20');
    expect(icon.getAttribute('aria-hidden')).toBe('false');
    expect(icon.getAttribute('fill')).toBe('teal');
    expect(icon.getAttribute('stroke-linecap')).toBe('square');
    expect(icon.hasAttribute('stroke-linejoin')).toBe(false);
  },
);
