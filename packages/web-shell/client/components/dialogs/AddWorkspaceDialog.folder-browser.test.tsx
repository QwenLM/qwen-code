// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import { cleanupReact, mountReact } from '../../test/reactHarness';
import {
  AddWorkspaceDialog,
  type WorkspacePathSuggestions,
} from './AddWorkspaceDialog';

afterEach(() => {
  cleanupReact();
  vi.useRealTimers();
});

describe('AddWorkspaceDialog folder browser', () => {
  it.each([
    ['/home/me/code/', '/home/me/'],
    ['C:\\code\\', 'C:\\'],
    ['/', '/'],
    ['C:\\', 'C:\\'],
  ])(
    'clears registration errors only when leaving %s',
    async (path, parent) => {
      const onAdd = vi.fn().mockRejectedValue(new Error('Cannot add folder'));
      mountReact(
        <I18nProvider language="en">
          <AddWorkspaceDialog
            browseDirectories
            initialPath={path}
            onClose={vi.fn()}
            onAdd={onAdd}
          />
        </I18nProvider>,
      );
      const input = document.querySelector<HTMLInputElement>(
        '#add-workspace-path',
      )!;
      const submit = document.querySelector<HTMLButtonElement>(
        'button[type="submit"]',
      )!;
      const up = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Parent folder"]',
      )!;
      const error = () => document.querySelector('[role="alert"]');
      await act(async () => submit.click());
      expect(error()?.textContent).toBe('Cannot add folder');
      act(() => up.click());
      expect(input.value).toBe(parent);
      expect(error() !== null).toBe(path === parent);
      expect(input.hasAttribute('aria-invalid')).toBe(path === parent);
      expect(onAdd).toHaveBeenCalledTimes(1);
    },
  );

  it('clears a failed registration when Enter descends into a folder', async () => {
    const onAdd = vi.fn().mockRejectedValue(new Error('Cannot add folder'));
    mountReact(
      <I18nProvider language="en">
        <AddWorkspaceDialog
          browseDirectories
          initialPath="/home/me"
          onClose={vi.fn()}
          onAdd={onAdd}
        />
      </I18nProvider>,
    );
    const path = document.querySelector<HTMLInputElement>(
      '#add-workspace-path',
    )!;
    expect(document.activeElement).toBe(path);
    expect(document.querySelector('[role="status"]')).toBeNull();
    await act(async () => path.form!.requestSubmit());
    expect(path.getAttribute('aria-invalid')).toBe('true');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Cannot add folder',
    );
    act(() => {
      path.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(path.value).toBe('/home/me/');
    expect(path.hasAttribute('aria-invalid')).toBe(false);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('keeps the pending lookup when Browse returns the current path', async () => {
    vi.useFakeTimers();
    const pending = createDeferred<WorkspacePathSuggestions>();
    const onSuggest = vi.fn(() => pending.promise);
    const onPick = vi.fn().mockResolvedValue('/home/me/');
    mountReact(
      <I18nProvider language="en">
        <AddWorkspaceDialog
          browseDirectories
          initialPath="/home/me/"
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={onPick}
          onSuggest={onSuggest}
        />
      </I18nProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(onSuggest).toHaveBeenCalledExactlyOnceWith('/home/me/');
    const browse = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Browse…',
    )!;
    await act(async () => browse.click());
    expect(onPick).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve({
        dir: '/home/me',
        sep: '/',
        suggestions: [
          { name: 'code', path: '/home/me/code' },
          { name: 'docs', path: '/home/me/docs' },
        ],
        truncated: false,
      });
    });
    const options = document.querySelectorAll('[role="option"]');
    expect(Array.from(options, (item) => item.textContent)).toEqual([
      'code/',
      'docs/',
    ]);
    expect(document.querySelector('[role="status"]')).toBeNull();
    expect(onSuggest).toHaveBeenCalledTimes(1);

    // A row can move under a stationary mouse during keyboard navigation.
    act(() => {
      options[1]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(options[1]!.getAttribute('aria-selected')).toBe('true');
    act(() => {
      options[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(options[1]!.getAttribute('aria-selected')).toBe('true');
  });
});
