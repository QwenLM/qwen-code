// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { PointerEvent } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useComposerHover } from './use-composer-hover';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('cancels queued previews on scope change, disable, removal and unmount', () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const button = document.createElement('button');
  document.body.append(button);
  const rects = vi
    .spyOn(button, 'getClientRects')
    .mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  const { result, rerender, unmount } = renderHook(
    ({ sessionId, blocked }) =>
      useComposerHover(blocked, {
        sessionId,
        composerId: 'one',
        language: 'en',
        theme: 'dark',
      }),
    { initialProps: { sessionId: 'a', blocked: false } },
  );
  const enter = (pointerType = 'mouse') =>
    result.current.hover.model.trigger.onPointerEnter({
      pointerType,
      buttons: 0,
      currentTarget: button,
    } as PointerEvent<HTMLButtonElement>);
  const advance = () =>
    act(() => {
      vi.advanceTimersByTime(200);
    });
  enter('touch');
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);
  enter();
  rerender({ sessionId: 'b', blocked: false });
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);
  enter();
  rerender({ sessionId: 'b', blocked: true });
  advance();
  rerender({ sessionId: 'b', blocked: false });
  expect(rects).not.toHaveBeenCalled();
  enter();
  advance();
  expect(result.current.modelDropdownOpen).toBe(true);
  act(() => {
    window.dispatchEvent(new Event('blur'));
  });
  expect(result.current.modelDropdownOpen).toBe(false);
  enter();
  button.remove();
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);
  enter();
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores pointer entry without hover capability or while a button is held', () => {
  vi.useFakeTimers();
  let matches = false;
  const matchMedia = vi.fn(() => ({ matches }));
  vi.stubGlobal('matchMedia', matchMedia);
  const button = document.createElement('button');
  document.body.append(button);
  vi.spyOn(button, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  const { result } = renderHook(() =>
    useComposerHover(false, {
      sessionId: 'a',
      composerId: 'one',
      language: 'en',
      theme: 'dark',
    }),
  );
  const enter = (buttons = 0) =>
    result.current.hover.model.trigger.onPointerEnter({
      pointerType: 'mouse',
      buttons,
      currentTarget: button,
    } as PointerEvent<HTMLButtonElement>);
  const advance = () =>
    act(() => {
      vi.advanceTimersByTime(200);
    });

  enter();
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);
  expect(matchMedia).toHaveBeenCalledWith('(hover: hover) and (pointer: fine)');

  matches = true;
  enter(1);
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);

  enter();
  advance();
  expect(result.current.modelDropdownOpen).toBe(true);
});
