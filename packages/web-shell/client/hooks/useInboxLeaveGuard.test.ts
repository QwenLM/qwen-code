// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useInboxLeaveGuard } from './useInboxLeaveGuard';

const message = 'Discard unsaved settings?';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(activePanel = 'event-inbox', confirmResult = true) {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(confirmResult);
  const hook = renderHook(({ panel }) => useInboxLeaveGuard(panel, message), {
    initialProps: { panel: activePanel },
  });
  return { confirm, ...hook };
}

function navigation(page: string) {
  return {
    current: {
      route: { page },
      openPage: vi.fn(),
    },
  };
}

it('only guards the active Event Inbox panel', () => {
  const confirm = vi.spyOn(window, 'confirm');
  const { result, rerender } = renderHook(
    ({ panel }) => useInboxLeaveGuard(panel, message),
    { initialProps: { panel: 'settings' } },
  );
  act(() => result.current.onSettingsDirtyChange(true));
  expect(result.current.canLeaveEventInbox()).toBe(true);
  expect(result.current.blockRouteLeave(undefined, navigation('chat'))).toBe(
    false,
  );
  expect(confirm).not.toHaveBeenCalled();

  rerender({ panel: 'event-inbox' });
  expect(
    result.current.blockRouteLeave(
      { id: 'event-inbox', mount: 'inline' },
      navigation('chat'),
    ),
  ).toBe(false);
  expect(confirm).not.toHaveBeenCalled();
});

it('prompts once per confirmed leave and respects accept or dismiss', () => {
  const { confirm, result } = setup('event-inbox', false);
  act(() => result.current.onSettingsDirtyChange(true));

  expect(result.current.canLeaveEventInbox()).toBe(false);
  confirm.mockReturnValueOnce(true);
  expect(result.current.canLeaveEventInbox()).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm).toHaveBeenLastCalledWith(message);
});

it('restores the inbox route when a navigation leave is dismissed', () => {
  const { confirm, result } = setup('event-inbox', false);
  act(() => result.current.onSettingsDirtyChange(true));
  const nav = navigation('chat');

  expect(result.current.blockRouteLeave(undefined, nav)).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(nav.current.openPage).toHaveBeenCalledWith('event-inbox');
});

it('allows a navigation leave when confirmed without restoring the route', () => {
  const { confirm, result } = setup('event-inbox', true);
  act(() => result.current.onSettingsDirtyChange(true));
  const nav = navigation('chat');

  expect(result.current.blockRouteLeave(undefined, nav)).toBe(false);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(nav.current.openPage).not.toHaveBeenCalled();
});

it('keeps blocking an already-inbox route without re-prompting after dismiss', () => {
  const { confirm, result } = setup('event-inbox', false);
  act(() => result.current.onSettingsDirtyChange(true));
  const nav = navigation('event-inbox');

  expect(result.current.blockRouteLeave(undefined, nav)).toBe(true);
  expect(result.current.blockRouteLeave(undefined, nav)).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(nav.current.openPage).not.toHaveBeenCalled();

  act(() => result.current.onSettingsDirtyChange(false));
  expect(result.current.blockRouteLeave(undefined, nav)).toBe(false);
  act(() => result.current.onSettingsDirtyChange(true));
  expect(result.current.blockRouteLeave(undefined, nav)).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
});

it('clears a dismissed no-op block when leaving the inbox panel', () => {
  const { confirm, result, rerender } = setup('event-inbox', false);
  act(() => result.current.onSettingsDirtyChange(true));
  const nav = navigation('event-inbox');
  expect(result.current.blockRouteLeave(undefined, nav)).toBe(true);

  rerender({ panel: 'settings' });
  expect(result.current.blockRouteLeave(undefined, nav)).toBe(false);
  rerender({ panel: 'event-inbox' });
  expect(result.current.blockRouteLeave(undefined, nav)).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
});
