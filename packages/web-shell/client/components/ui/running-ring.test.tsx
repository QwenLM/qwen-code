/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { RunningRingIcon } from './running-ring';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(label?: string, className?: string) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(<RunningRingIcon label={label} className={className} />),
  );
  return container.querySelector('svg')!;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('RunningRingIcon', () => {
  it('draws a 22% track and a round-ended arc', () => {
    const ring = render();
    expect(ring.getAttribute('data-running-ring')).toBe('');
    expect(ring.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(ring.getAttribute('fill')).toBe('none');
    const tracks = ring.querySelectorAll('circle');
    const arcs = ring.querySelectorAll('path');
    expect(tracks).toHaveLength(1);
    expect(arcs).toHaveLength(1);
    const track = tracks[0];
    expect(track.getAttribute('cx')).toBe('12');
    expect(track.getAttribute('cy')).toBe('12');
    expect(track.getAttribute('r')).toBe('9');
    expect(track.getAttribute('stroke-opacity')).toBe('0.22');
    expect(track.getAttribute('stroke')).toBe('currentColor');
    const arc = arcs[0];
    expect(arc.getAttribute('d')).toBe('M4.206 16.5a9 9 0 0 1 12.294-12.294');
    expect(arc.getAttribute('stroke-linecap')).toBe('round');
    expect(arc.getAttribute('stroke')).toBe('currentColor');
    expect(arc.getAttribute('stroke-opacity')).toBeNull();
    expect(ring.getAttribute('stroke-width')).toBe('1.7');
    for (const child of ring.querySelectorAll('*')) {
      expect(child.getAttribute('stroke-width')).toBeNull();
      expect(child.getAttribute('fill')).toBeNull();
      expect((child as SVGElement).style.strokeWidth).toBe('');
    }
    expect(ring.getAttribute('width')).toBe('14');
    expect(ring.getAttribute('height')).toBe('14');
  });

  it('is decorative unless a label is supplied', () => {
    const decorative = render();
    expect(decorative.getAttribute('aria-hidden')).toBe('true');
    expect(decorative.getAttribute('role')).toBeNull();
    expect(decorative.getAttribute('data-slot')).toBeNull();
    act(() => root!.unmount());
    container?.remove();

    const labeled = render('Loading');
    expect(labeled.getAttribute('role')).toBe('status');
    expect(labeled.getAttribute('aria-label')).toBe('Loading');
    expect(labeled.getAttribute('data-slot')).toBe('spinner');
    expect(labeled.getAttribute('aria-hidden')).toBeNull();
    expect(labeled.getAttribute('data-running-ring')).toBe('');
  });

  it('keeps the shared animation and merges consumer classes', () => {
    const ring = render('Running', 'size-3 text-muted-foreground');
    expect(ring.getAttribute('class')).toContain('animate-spin');
    expect(ring.getAttribute('class')).toContain('[animation-duration:1.15s]');
    expect(ring.getAttribute('class')).toContain('motion-reduce:animate-none');
    expect(ring.getAttribute('class')).toContain('size-3');
    expect(ring.getAttribute('class')).toContain('text-muted-foreground');
  });
});
