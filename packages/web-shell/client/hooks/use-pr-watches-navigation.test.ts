// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { usePrWatchesNavigation } from './use-pr-watches-navigation';

afterEach(cleanup);

it('bumps the nonce on every deep-link open, including the URL already targeted', () => {
  const closeMobileDrawer = vi.fn();
  const openFullPage = vi.fn(() => true);
  const { result } = renderHook(() =>
    usePrWatchesNavigation(closeMobileDrawer, openFullPage),
  );
  expect(result.current.target).toBeUndefined();
  expect(result.current.nonce).toBe(0);

  const url = 'https://github.com/o/r/pull/7';
  act(() => result.current.open(url));
  expect(result.current.target).toBe(url);
  expect(result.current.nonce).toBe(1);

  act(() => result.current.open(url));
  expect(result.current.target).toBe(url);
  expect(result.current.nonce).toBe(2);

  // The navigation rail opens the page with no target: nothing to reset for.
  act(() => result.current.open());
  expect(result.current.target).toBeUndefined();
  expect(result.current.nonce).toBe(2);
  expect(closeMobileDrawer).toHaveBeenCalledTimes(3);
  expect(openFullPage.mock.calls).toEqual([
    ['prWatches', 'pr-watches'],
    ['prWatches', 'pr-watches'],
    ['prWatches', 'pr-watches'],
  ]);
});

it('keeps the drawer and target unchanged when navigation is denied', () => {
  const closeMobileDrawer = vi.fn();
  const openFullPage = vi.fn(() => false);
  const { result } = renderHook(() =>
    usePrWatchesNavigation(closeMobileDrawer, openFullPage),
  );
  const url = 'https://github.com/o/r/pull/7';
  let opened: boolean | undefined;
  act(() => {
    opened = result.current.open(url);
  });
  expect(opened).toBe(false);
  expect(closeMobileDrawer).not.toHaveBeenCalled();
  expect(result.current.target).toBeUndefined();
  expect(result.current.nonce).toBe(0);
});
