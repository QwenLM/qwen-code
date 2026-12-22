// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  flush,
  mockConnection,
  mockSessionActions,
  mockStore,
  mockWorkspace,
  renderApp,
  sessionCatalogController,
} from './test/app-fixture';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

const header = '[data-testid="chat-context-header"]';
const trigger = `${header} button[aria-label="Rename current session: Session One"]`;

function editTitle(container: HTMLElement) {
  act(() => container.querySelector<HTMLButtonElement>(trigger)!.click());
  const input = container.querySelector<HTMLInputElement>(`${header} input`)!;
  expect(document.activeElement).toBe(input);
  return input;
}

function press(input: HTMLInputElement, key: string, isComposing = false) {
  input.dispatchEvent(
    new KeyboardEvent('keydown', { key, isComposing, bubbles: true }),
  );
}

describe('App chat header rename', () => {
  it('selects the title in one click and saves literal text on blur', async () => {
    mockSessionActions.renameSession.mockResolvedValueOnce({
      displayName: 'Stored title',
    });
    const { container } = renderApp();
    await flush();
    vi.useFakeTimers();
    const button = container.querySelector<HTMLButtonElement>(trigger)!;
    act(() => {
      button.dispatchEvent(new Event('pointermove', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Rename current session',
    );
    vi.useRealTimers();
    const input = editTitle(container);
    expect(input.value).toBe('Session One');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(input.maxLength).toBe(256);
    input.value = '  --auto  ';
    mockStore.dispatch.mockClear();
    await act(async () => input.blur());
    expect(mockSessionActions.renameSession).toHaveBeenCalledExactlyOnceWith(
      '--auto',
    );
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      '/tmp/project',
      'session-1',
      'Stored title',
    );
    expect(mockStore.dispatch).not.toHaveBeenCalled();
    expect(container.querySelector(`${header} input`)).toBeNull();
  });

  it('respects IME composition and saves a standalone title once on Enter', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    const { container } = renderApp();
    const input = editTitle(container);
    input.value = '新标题';
    act(() => press(input, 'Enter', true));
    expect(document.activeElement).toBe(input);
    expect(mockWorkspace.client.renameStandaloneSession).not.toHaveBeenCalled();
    await act(async () => press(input, 'Enter'));
    expect(
      mockWorkspace.client.renameStandaloneSession,
    ).toHaveBeenCalledExactlyOnceWith('session-1', '新标题');
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
    expect(container.querySelector(header)?.textContent).toContain('新标题');
  });

  it('does not submit unchanged, blank or cancelled edits', async () => {
    const { container } = renderApp();
    await flush();
    for (const value of [' Session One ', '   ']) {
      const input = editTitle(container);
      input.value = value;
      act(() => input.blur());
    }
    const input = editTitle(container);
    input.value = 'Discard me';
    act(() => press(input, 'Escape'));
    expect(container.querySelector(trigger)).not.toBeNull();
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
  });

  it('drops the draft when a different workspace takes over the same id', async () => {
    const { container, rerender } = renderApp();
    await flush();
    editTitle(container).value = 'Unfinished draft';
    mockConnection.workspaceCwd = '/tmp/other';
    mockConnection.displayName = 'Other session';
    rerender();
    await flush();
    expect(container.querySelector(`${header} input`)).toBeNull();
    expect(container.querySelector(header)?.textContent).toContain(
      'Other session',
    );
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
  });

  it('keeps the saved title and reports a failed rename', async () => {
    mockSessionActions.renameSession.mockRejectedValueOnce(new Error('Failed'));
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    const input = editTitle(container);
    input.value = 'Rejected';
    await act(async () => input.blur());
    expect(onToast).toHaveBeenCalledWith('error', 'Failed');
    expect(editTitle(container).value).toBe('Session One');
  });

  it('leaves disabled and still-loading titles as plain text', async () => {
    const { container, rerender } = renderApp({
      sidebar: { sessionActions: { items: ['details'] } },
    });
    await flush();
    expect(container.querySelector(header)?.textContent).toContain(
      'Session One',
    );
    expect(container.querySelector(trigger)).toBeNull();
    mockConnection.loadingTranscript = true;
    rerender({});
    await flush();
    expect(container.querySelector(header)?.textContent).toContain(
      'Session One',
    );
    expect(container.querySelector(trigger)).toBeNull();
  });
});
