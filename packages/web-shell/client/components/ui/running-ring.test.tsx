/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { RunningRingIcon } from './running-ring';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | undefined;

function render(label?: string, className?: string) {
  container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(<RunningRingIcon label={label} className={className} />),
  );
  const ring = container.querySelector('svg')!;
  const unmount = () => {
    act(() => root.unmount());
    container?.remove();
  };
  return { ring, unmount };
}

afterEach(() => {
  document.body.replaceChildren();
  container = undefined;
});

describe('RunningRingIcon', () => {
  it('draws a 22% track and a round-ended arc', () => {
    const { ring, unmount } = render();
    expect(ring.getAttribute('data-running-ring')).toBe('');
    expect(ring.querySelector('circle')?.getAttribute('stroke-opacity')).toBe(
      '0.22',
    );
    expect(ring.querySelector('path')?.getAttribute('stroke-linecap')).toBe(
      'round',
    );
    expect(ring.getAttribute('stroke-width')).toBe('1.7');
    expect(ring.getAttribute('width')).toBe('14');
    expect(ring.getAttribute('height')).toBe('14');
    unmount();
  });

  it('is decorative unless a label is supplied', () => {
    const decorative = render();
    expect(decorative.ring.getAttribute('aria-hidden')).toBe('true');
    expect(decorative.ring.getAttribute('role')).toBeNull();
    expect(decorative.ring.getAttribute('data-slot')).toBeNull();
    decorative.unmount();

    const labeled = render('Loading');
    expect(labeled.ring.getAttribute('role')).toBe('status');
    expect(labeled.ring.getAttribute('aria-label')).toBe('Loading');
    expect(labeled.ring.getAttribute('data-slot')).toBe('spinner');
    expect(labeled.ring.getAttribute('aria-hidden')).toBeNull();
    expect(labeled.ring.getAttribute('data-running-ring')).toBe('');
    labeled.unmount();
  });

  it('keeps the shared animation and merges consumer classes', () => {
    const { ring, unmount } = render('Running', 'size-3 text-muted-foreground');
    expect(ring.getAttribute('class')).toContain('animate-spin');
    expect(ring.getAttribute('class')).toContain('[animation-duration:1.15s]');
    expect(ring.getAttribute('class')).toContain('motion-reduce:animate-none');
    expect(ring.getAttribute('class')).toContain('size-3');
    unmount();
  });
});
