// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { useSideTaskEmptyMenu } from './use-side-task-empty-menu';

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nProvider language="en">{children}</I18nProvider>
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
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('data-side-task-entry', '');
    item.tabIndex = 0;
    shadow.appendChild(item);
    const { result, rerender } = renderHook(
      (props) => useSideTaskEmptyMenu(props),
      { initialProps: { ...baseProps, sideTaskListError: failed }, wrapper },
    );
    act(() => item.focus());
    expect(document.activeElement).toBe(host);
    expect(shadow.activeElement).toBe(item);
    item.remove();
    rerender({ ...baseProps, open: false });
    expect(result.current.shouldFocusEntry).toBe(true);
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
    const outside = document.createElement('input');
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
    act(() => outside.focus());
    item.remove();
    rerender({ ...baseProps, open: false });
    expect(result.current.shouldFocusEntry).toBe(false);
  });
});
