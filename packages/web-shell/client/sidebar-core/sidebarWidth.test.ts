// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  SIDEBAR_COLLAPSE_DRAG_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_RAIL_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  clampSidebarVisualWidth,
  clampSidebarWidth,
  getSidebarDragMaxWidth,
  getSidebarMaxWidth,
  readSidebarWidth,
  writeSidebarWidth,
} from './sidebarWidth';

afterEach(() => {
  window.localStorage.clear();
});

describe('sidebar width helpers', () => {
  it('keeps the 420px floor on small windows and scales with wide ones', () => {
    expect(getSidebarMaxWidth()).toBe(
      Math.max(SIDEBAR_MAX_WIDTH, Math.floor(window.innerWidth / 2)),
    );
  });

  it('clamps stored widths into [min, window max]', () => {
    const max = getSidebarMaxWidth();
    expect(clampSidebarWidth(100, SIDEBAR_MIN_WIDTH)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(10_000, SIDEBAR_MIN_WIDTH)).toBe(max);
    expect(clampSidebarWidth(300, SIDEBAR_MIN_WIDTH)).toBe(300);
  });

  it('caps the drag width at half the container while the window cap still binds storage', () => {
    expect(getSidebarDragMaxWidth(500)).toBe(250);
    expect(clampSidebarVisualWidth(400, SIDEBAR_MIN_WIDTH, 500)).toBe(250);
    expect(clampSidebarWidth(400, SIDEBAR_MIN_WIDTH)).toBe(
      Math.min(getSidebarMaxWidth(), 400),
    );
  });

  it('round-trips the preference and falls back on garbage or missing storage', () => {
    writeSidebarWidth(321);
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('321');
    expect(readSidebarWidth(SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH)).toBe(
      321,
    );
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, 'not-a-number');
    expect(readSidebarWidth(SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH)).toBe(
      SIDEBAR_DEFAULT_WIDTH,
    );
    window.localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
    expect(readSidebarWidth(SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH)).toBe(
      SIDEBAR_DEFAULT_WIDTH,
    );
  });

  it('pins the collapse-by-drag threshold below the visual minimum', () => {
    expect(SIDEBAR_COLLAPSE_DRAG_WIDTH).toBe(144);
    expect(SIDEBAR_COLLAPSE_DRAG_WIDTH).toBeLessThan(SIDEBAR_MIN_WIDTH);
    expect(SIDEBAR_RAIL_WIDTH).toBe(56);
  });
});
