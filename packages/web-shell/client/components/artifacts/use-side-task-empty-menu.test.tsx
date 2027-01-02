// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { useSideTaskEmptyMenu } from './use-side-task-empty-menu';

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nProvider language="en">{children}</I18nProvider>
);
const strictWrapper = ({ children }: { children: ReactNode }) => (
  <StrictMode>
    <I18nProvider language="en">{children}</I18nProvider>
  </StrictMode>
);
const baseProps = {
  items: ['sideTask'],
  sideTaskAvailable: true,
  canCreateSideTask: true,
  sideTasks: [],
  archivedSideTasks: [],
  sideTaskArchiveLoadFailed: false,
  sideTaskArchiveRetrying: false,
  restoring: false,
  tabs: [],
  overloadPaused: false,
  sideTaskEntryDisabled: false,
  sessionKey: 'session-1',
  open: true,
  setOpen: vi.fn(),
  onOpen: vi.fn(),
};
const failed = { retrying: true, retry: vi.fn() };

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

describe('useSideTaskEmptyMenu focus intent', () => {
  it('restores focus intent for a shadow-root entry when focus is lost before the empty result', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const innerHost = document.createElement('div');
    shadow.appendChild(innerHost);
    const innerShadow = innerHost.attachShadow({ mode: 'open' });
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('data-side-task-entry', '');
    item.tabIndex = 0;
    innerShadow.appendChild(item);
    const { result, rerender } = renderHook(
      (props) => useSideTaskEmptyMenu(props),
      { initialProps: { ...baseProps, sideTaskListError: failed }, wrapper },
    );
    act(() => item.focus());
    expect(document.activeElement).toBe(host);
    expect(shadow.activeElement).toBe(innerHost);
    expect(innerShadow.activeElement).toBe(item);
    item.remove();
    rerender({ ...baseProps, open: false });
    expect(result.current.shouldFocusEntry).toBe(true);
  });

  it('ignores a menu opened without focus', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const item = document.createElement('div');
    item.setAttribute('data-side-task-entry', '');
    item.tabIndex = 0;
    shadow.appendChild(item);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    const { result, rerender } = renderHook(
      (props) => useSideTaskEmptyMenu(props),
      { initialProps: { ...baseProps, sideTaskListError: failed }, wrapper },
    );
    act(() => item.focus());
    act(() => outside.focus());
    rerender({ ...baseProps, sideTaskListError: failed, open: true });
    expect(result.current.shouldFocusEntry).toBe(false);
  });

  it('keeps focus intent on pointerdown inside a shadow entry', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const item = document.createElement('div');
    item.setAttribute('data-side-task-entry', '');
    item.tabIndex = 0;
    shadow.appendChild(item);
    const { result, rerender } = renderHook(
      (props) => useSideTaskEmptyMenu(props),
      { initialProps: { ...baseProps, sideTaskListError: failed }, wrapper },
    );
    act(() => item.focus());
    act(() => {
      item.dispatchEvent(
        new MouseEvent('pointerdown', {
          bubbles: true,
          composed: true,
          button: 0,
        }),
      );
    });
    rerender({ ...baseProps, open: false });
    expect(result.current.shouldFocusEntry).toBe(true);
  });

  it('resets focus intent and closes an open menu when the session changes', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const item = document.createElement('div');
    item.setAttribute('data-side-task-entry', '');
    item.tabIndex = 0;
    shadow.appendChild(item);
    const setOpen = vi.fn();
    const { result, rerender } = renderHook(
      (props) => useSideTaskEmptyMenu(props),
      {
        initialProps: {
          ...baseProps,
          setOpen,
          sideTaskListError: failed,
        },
        wrapper: strictWrapper,
      },
    );
    act(() => item.focus());
    rerender({
      ...baseProps,
      setOpen,
      sessionKey: 'session-2',
      sideTaskListError: failed,
      open: true,
    });
    expect(result.current.shouldFocusEntry).toBe(false);
    expect(setOpen).toHaveBeenCalledWith(false);
    rerender({
      ...baseProps,
      setOpen,
      sessionKey: 'session-2',
      sideTaskListError: failed,
      open: false,
    });
    expect(result.current.shouldFocusEntry).toBe(false);
    act(() => item.blur());
    act(() => item.focus());
    rerender({
      ...baseProps,
      setOpen,
      sessionKey: 'session-2',
      sideTaskListError: failed,
      open: false,
    });
    expect(result.current.shouldFocusEntry).toBe(true);
  });

  it('clears focus intent when focus moves to an outside control without pointerdown', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('data-side-task-entry', '');
    item.tabIndex = 0;
    shadow.appendChild(item);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    const { result, rerender } = renderHook(
      (props) => useSideTaskEmptyMenu(props),
      { initialProps: { ...baseProps, sideTaskListError: failed }, wrapper },
    );
    act(() => item.focus());
    act(() => outside.focus());
    expect(document.activeElement).toBe(outside);
    rerender({ ...baseProps, open: false });
    expect(result.current.shouldFocusEntry).toBe(false);
  });

  it('keeps the menu mounted when only a continuation page exists', () => {
    const { result } = renderHook((props) => useSideTaskEmptyMenu(props), {
      initialProps: {
        ...baseProps,
        sideTasks: [],
        archivedSideTasks: [],
        hasMoreSideTasks: true,
      },
      wrapper,
    });
    expect(result.current.showSideTaskMenuItems).toBe(true);
    expect(result.current.hasSideTaskMenu).toBe(true);
    expect(result.current.retryItem).toBeNull();
  });

  it('keeps focus intent outside when pointerdown dismisses the entry', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('data-side-task-entry', '');
    item.tabIndex = 0;
    shadow.appendChild(item);
    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const { result, rerender } = renderHook(
      (props) => useSideTaskEmptyMenu(props),
      { initialProps: { ...baseProps, sideTaskListError: failed }, wrapper },
    );
    act(() => item.focus());
    act(() => {
      outside.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    item.remove();
    rerender({ ...baseProps, open: false });
    expect(result.current.shouldFocusEntry).toBe(false);
  });
});
