// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearProgrammaticScrollTarget,
  isProgrammaticScrollTarget,
  markProgrammaticScrollTarget,
} from './programmaticScroll';

describe('programmatic scroll tracking', () => {
  afterEach(() => vi.useRealTimers());

  it('recognizes a delayed event when the scroll position is unchanged', () => {
    vi.useFakeTimers();
    const element = document.createElement('div');
    element.scrollTop = 120;
    markProgrammaticScrollTarget(element);
    vi.advanceTimersByTime(300);
    expect(isProgrammaticScrollTarget(element)).toBe(true);
  });

  it('clears a pending mark when the user starts a scroll', () => {
    const element = document.createElement('div');
    element.scrollTop = 120;
    markProgrammaticScrollTarget(element);
    clearProgrammaticScrollTarget(element);
    expect(isProgrammaticScrollTarget(element)).toBe(false);
  });

  it('does not suppress a user scroll to a different position', () => {
    vi.useFakeTimers();
    const element = document.createElement('div');
    element.scrollTop = 120;
    markProgrammaticScrollTarget(element);
    element.scrollTop = 80;
    expect(isProgrammaticScrollTarget(element)).toBe(false);
  });
});
