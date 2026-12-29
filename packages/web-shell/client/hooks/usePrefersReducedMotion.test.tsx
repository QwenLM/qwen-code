// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prefersReducedMotion,
  resolveScrollBehavior,
  usePrefersReducedMotion,
} from './usePrefersReducedMotion';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('usePrefersReducedMotion', () => {
  it('downgrades smooth scroll behavior only when reduced motion is active', () => {
    let matches = false;
    vi.spyOn(window, 'matchMedia').mockImplementation(
      () => ({ matches }) as MediaQueryList,
    );

    expect(prefersReducedMotion()).toBe(false);
    expect(resolveScrollBehavior('smooth')).toBe('smooth');
    expect(resolveScrollBehavior('auto')).toBe('auto');

    matches = true;
    expect(prefersReducedMotion()).toBe(true);
    expect(resolveScrollBehavior('smooth')).toBe('auto');
    expect(resolveScrollBehavior('auto')).toBe('auto');
    expect(resolveScrollBehavior('instant')).toBe('instant');
  });

  it('updates when the system preference changes', () => {
    let matches = false;
    const listeners = new Set<() => void>();
    vi.spyOn(window, 'matchMedia').mockImplementation(
      () =>
        ({
          get matches() {
            return matches;
          },
          addEventListener: (_type, listener) => {
            listeners.add(listener as () => void);
          },
          removeEventListener: (_type, listener) => {
            listeners.delete(listener as () => void);
          },
        }) as MediaQueryList,
    );

    function Harness() {
      const reducedMotion = usePrefersReducedMotion();
      return <div data-reduced-motion={reducedMotion} />;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => root.render(<Harness />));
    expect(
      container
        .querySelector('[data-reduced-motion]')
        ?.getAttribute('data-reduced-motion'),
    ).toBe('false');

    act(() => {
      matches = true;
      for (const listener of listeners) listener();
    });
    expect(
      container
        .querySelector('[data-reduced-motion]')
        ?.getAttribute('data-reduced-motion'),
    ).toBe('true');

    act(() => root.unmount());
    expect(listeners).toHaveLength(0);
  });
});
