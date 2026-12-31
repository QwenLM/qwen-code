// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  flush,
  mockConnection,
  mockWorkspace,
  overloadPauseStub,
  renderApp,
  testState,
} from './test/app-fixture';

const failure = 'Could not load active side tasks';
const task = { sessionId: 'child', displayName: 'Cached child' };
const trigger = () =>
  Array.from(
    document.querySelectorAll<HTMLButtonElement>(
      '[data-testid="right-panel-empty-actions"] button',
    ),
  ).find((item) => item.textContent?.includes('Side task'))!;
const menuItem = (text: string) =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (item) => item.textContent?.includes(text),
  );

async function setup(archiveFailure = false) {
  mockConnection.capabilities.features = [
    'session_side_task',
    'session_archive',
  ];
  const active = vi.fn(async (_parent?: string) => ({ sessions: [task] }));
  active.mockRejectedValueOnce(new Error('offline'));
  const archived = vi.fn(async () => ({ sessions: [] }));
  if (archiveFailure) archived.mockRejectedValue(new Error('archive offline'));
  mockWorkspace.client.listWorkspaceSessionsPage = vi.fn(
    async (
      _cwd: string,
      options?: { archiveState?: string; sourceId?: string },
    ) => {
      if (!options?.sourceId) return { sessions: [] };
      return options.archiveState === 'archived'
        ? archived()
        : active(options.sourceId);
    },
  );
  const open = { open: true, tabs: [], activeTabId: null };
  window.localStorage.setItem(
    'qwen-code-web-shell-right-panel-state',
    JSON.stringify({
      '/tmp/project\0session-1': open,
      '/tmp/project\0session-2': open,
    }),
  );
  const { rerender } = renderApp();
  await flush();
  expect(trigger().textContent).toContain(failure);
  act(() => {
    trigger().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  await flush();
  expect(active).toHaveBeenCalledExactlyOnceWith('session-1');
  return { active, archived, rerender };
}

describe('active side task catalog recovery', () => {
  it('keeps the menu open for a single retry and retains rows on failed refresh', async () => {
    const { active } = await setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    active.mockImplementationOnce(async () => {
      await pending;
      return { sessions: [task] };
    });
    const staleRetry =
      testState.latestArtifactPanelProps!.sideTaskListError!.retry;
    const retry = menuItem('Try again')!;
    expect(retry.textContent).toContain(failure);
    await act(async () => {
      retry.focus();
      retry.click();
      retry.click();
    });
    expect(menuItem('Loading...')?.getAttribute('aria-disabled')).toBe('true');
    act(() => menuItem('Loading...')!.click());
    expect(active).toHaveBeenCalledTimes(2);
    await act(async () => staleRetry());
    expect(active).toHaveBeenCalledTimes(2);
    release();
    await flush();
    expect(trigger().textContent).not.toContain(failure);
    expect(trigger().querySelector('[data-error]')).toBeNull();
    expect(menuItem('Cached child')).toBeDefined();
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    expect(active).toHaveBeenCalledTimes(2);
    active.mockRejectedValueOnce(new Error('refresh failed'));
    await act(async () => {
      testState.latestArtifactPanelProps?.onSideTaskMenuOpen?.();
    });
    expect(menuItem('Cached child')).toBeDefined();
    expect(menuItem(failure)).toBeDefined();
    active.mockResolvedValueOnce({ sessions: [] });
    await act(async () => menuItem('Try again')!.click());
    expect(trigger().getAttribute('aria-haspopup')).toBeNull();
    expect(trigger().textContent).toContain('View or create side tasks');
    expect(testState.latestArtifactPanelProps?.tabs).toEqual([]);
  });

  it('does not reopen a dismissed menu when tasks appear after an empty retry', async () => {
    const { active } = await setup();
    active.mockResolvedValueOnce({ sessions: [] });
    await act(async () => {
      const retry = menuItem('Try again')!;
      retry.focus();
      retry.click();
    });
    await flush();
    expect(trigger().hasAttribute('aria-haspopup')).toBe(false);
    const focusedAfterRetry = document.activeElement === trigger();
    await act(async () => {
      testState.latestArtifactPanelProps!.onSideTaskMenuOpen!();
    });
    expect(active).toHaveBeenCalledTimes(3);
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(
      document.querySelector('[role="menu"], [role="menuitem"]'),
    ).toBeNull();
    expect(focusedAfterRetry).toBe(true);
    expect(document.activeElement).toBe(trigger());
    await act(async () => {
      trigger().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(menuItem('Cached child')).toBeDefined();
    expect(active).toHaveBeenCalledTimes(4);
  });

  it('restores focus to the entry when the menu closes before an empty retry resolves', async () => {
    const { active } = await setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    active.mockImplementationOnce(async () => {
      await pending;
      return { sessions: [] };
    });
    await act(async () => {
      const retry = menuItem('Try again')!;
      retry.focus();
      retry.click();
    });
    expect(menuItem('Loading...')).toBeDefined();
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
        }),
      );
    });
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    release();
    await flush();
    expect(trigger().hasAttribute('aria-haspopup')).toBe(false);
    expect(document.activeElement).toBe(trigger());
  });

  it('keeps focus outside when an outside click dismissed the menu before an empty retry resolves', async () => {
    const { active } = await setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    active.mockImplementationOnce(async () => {
      await pending;
      return { sessions: [] };
    });
    await act(async () => {
      const retry = menuItem('Try again')!;
      retry.focus();
      retry.click();
    });
    expect(menuItem('Loading...')).toBeDefined();
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    await act(async () => {
      outside.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flush();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(async () => {
      outside.focus();
    });
    expect(document.activeElement).toBe(outside);
    release();
    await flush();
    expect(trigger().hasAttribute('aria-haspopup')).toBe(false);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('keeps archive recovery independent and disables retry while paused', async () => {
    overloadPauseStub.paused = true;
    const { active, archived, rerender } = await setup(true);
    expect(menuItem('Click to retry')).toBeDefined();
    expect(menuItem('Try again')?.getAttribute('aria-disabled')).toBe('true');
    act(() => menuItem('Try again')!.click());
    expect(active).toHaveBeenCalledTimes(1);
    await act(async () => {
      testState.latestArtifactPanelProps?.sideTaskListError?.retry();
    });
    expect(active).toHaveBeenCalledTimes(1);
    overloadPauseStub.paused = false;
    rerender();
    const beforeArchiveRetry = archived.mock.calls.length;
    await act(async () => menuItem('Click to retry')!.click());
    const archiveCalls = archived.mock.calls.length;
    expect(archiveCalls).toBeGreaterThan(beforeArchiveRetry);
    expect(active).toHaveBeenCalledTimes(1);
    expect(menuItem(failure)).toBeDefined();
    await act(async () => menuItem('Try again')!.click());
    expect(menuItem('Click to retry')).toBeDefined();
    expect(menuItem(failure)).toBeUndefined();
    expect(archived).toHaveBeenCalledTimes(archiveCalls);
  });

  it('blocks a retry callback captured before overload paused', async () => {
    const { active, rerender } = await setup();
    const staleRetry =
      testState.latestArtifactPanelProps!.sideTaskListError!.retry;
    overloadPauseStub.paused = true;
    rerender();
    await act(async () => staleRetry());
    expect(active).toHaveBeenCalledTimes(1);
  });

  it('restores focus to a waiting entry after overload clears', async () => {
    const { active, archived, rerender } = await setup(true);
    active.mockResolvedValueOnce({ sessions: [] });
    await act(async () => {
      const retry = menuItem('Try again')!;
      retry.focus();
      retry.click();
    });
    await flush();
    expect(menuItem('Click to retry')).toBeDefined();
    overloadPauseStub.paused = true;
    rerender();
    archived.mockResolvedValueOnce({ sessions: [] });
    await act(async () => {
      const retryArchive = menuItem('Click to retry')!;
      retryArchive.focus();
      retryArchive.click();
    });
    await flush();
    expect(trigger().hasAttribute('aria-haspopup')).toBe(false);
    expect(trigger().disabled).toBe(true);
    overloadPauseStub.paused = false;
    rerender();
    expect(trigger().disabled).toBe(false);
    expect(document.activeElement).toBe(trigger());
  });

  it('ignores a late reject after returning to the same parent', async () => {
    const { active, rerender } = await setup();
    let rejectOld!: (error: Error) => void;
    const oldRequest = new Promise<never>((_, reject) => {
      rejectOld = reject;
    });
    active.mockImplementationOnce(() => oldRequest);
    await act(async () => menuItem('Try again')!.click());
    expect(active).toHaveBeenCalledTimes(2);
    active.mockResolvedValueOnce({ sessions: [] });
    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    expect(active).toHaveBeenLastCalledWith('session-2');
    active.mockResolvedValueOnce({ sessions: [task] });
    mockConnection.sessionId = 'session-1';
    rerender();
    await flush();
    expect(active).toHaveBeenLastCalledWith('session-1');
    expect(testState.latestArtifactPanelProps?.sideTasks).toMatchObject([
      { sessionId: 'child' },
    ]);
    expect(
      testState.latestArtifactPanelProps?.sideTaskListError,
    ).toBeUndefined();
    await act(async () => {
      rejectOld(new Error('late old parent'));
      await oldRequest.catch(() => {});
    });
    await flush();
    expect(testState.latestArtifactPanelProps?.sideTasks).toMatchObject([
      { sessionId: 'child' },
    ]);
    expect(
      testState.latestArtifactPanelProps?.sideTaskListError,
    ).toBeUndefined();
    expect(trigger().textContent).not.toContain(failure);
  });

  it.each(['resolve', 'reject'])(
    'ignores a late %s after switching parents',
    async (result) => {
      const { active, rerender } = await setup();
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      active.mockImplementationOnce(async () => {
        await pending;
        if (result === 'reject') throw new Error('old parent');
        return { sessions: [] };
      });
      await act(async () => menuItem('Try again')!.click());
      mockConnection.sessionId = 'session-2';
      rerender();
      await flush();
      expect(active).toHaveBeenLastCalledWith('session-2');
      release();
      await flush();
      expect(trigger().textContent).not.toContain(failure);
      expect(testState.latestArtifactPanelProps?.sideTasks).toMatchObject([
        { sessionId: 'child' },
      ]);
    },
  );
});
