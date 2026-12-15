// @vitest-environment jsdom

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { SessionTitleSuggestionHandler } from './sessionTitleSuggestion';
import { SessionRenameEditor } from './SessionRenameEditor';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function renderEditor(
  overrides: {
    label?: string;
    initialName?: string;
    onDraftChange?: (name: string) => void;
    onCommit?: (name: string) => void;
    onCancel?: () => void;
    onSuggestTitle?: SessionTitleSuggestionHandler;
    onSuggestError?: (err: unknown, fallbackMessage: string) => void;
  } = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onCommit = overrides.onCommit ?? vi.fn();
  const onCancel = overrides.onCancel ?? vi.fn();
  const onDraftChange = overrides.onDraftChange ?? vi.fn();
  const onSuggestError = overrides.onSuggestError ?? vi.fn();
  act(() => {
    root.render(
      <I18nProvider language="en">
        <SessionRenameEditor
          label={overrides.label ?? 'Original name'}
          initialName={overrides.initialName}
          onDraftChange={onDraftChange}
          onCommit={onCommit}
          onCancel={onCancel}
          onSuggestTitle={overrides.onSuggestTitle}
          onSuggestError={onSuggestError}
        />
      </I18nProvider>,
    );
  });
  const input = container.querySelector('input');
  expect(input).not.toBeNull();
  return {
    container,
    input: input!,
    onDraftChange,
    onCommit,
    onCancel,
    onSuggestError,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('SessionRenameEditor', () => {
  it('records the draft on every edit and commits it on submit', () => {
    const { container, input, onDraftChange, onCommit, unmount } =
      renderEditor();

    expect(input.value).toBe('Original name');
    act(() => type(input, 'Renamed session'));
    expect(input.value).toBe('Renamed session');
    // The draft is recorded outside the editor so a remount can restore it;
    // the rename itself is not committed until submit.
    expect(onDraftChange).toHaveBeenCalledWith('Renamed session');
    expect(onCommit).not.toHaveBeenCalled();

    act(() =>
      container
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        ),
    );
    expect(onCommit).toHaveBeenCalledWith('Renamed session');
    unmount();
  });

  it('restores an in-progress draft after a remount', () => {
    const first = renderEditor({ initialName: 'My unsaved draft' });
    expect(first.input.value).toBe('My unsaved draft');
    first.unmount();

    const second = renderEditor({ initialName: 'My unsaved draft' });
    expect(second.input.value).toBe('My unsaved draft');
    second.unmount();
  });

  it('cancels on Escape without committing', () => {
    const { input, onCancel, onCommit, unmount } = renderEditor();

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
    unmount();
  });

  it('cancels when the input loses focus', () => {
    const { input, onCancel, unmount } = renderEditor();

    act(() => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('omits the AI button when onSuggestTitle is not provided', () => {
    const { container, unmount } = renderEditor();
    expect(container.querySelector('button')).toBeNull();
    unmount();
  });

  it('populates the draft on AI suggestion without prematurely cancelling on blur or auto-committing', async () => {
    const onSuggestTitle = vi.fn(async () => ({
      sessionId: 's-1',
      title: 'Fix sidebar rename blur race',
    }));
    const { container, input, onDraftChange, onCommit, onCancel, unmount } =
      renderEditor({ onSuggestTitle });

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Generate title with AI"]',
    );
    expect(button).not.toBeNull();

    // Moving focus from the input to the AI button inside the form must not cancel editing.
    act(() => {
      input.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: button }),
      );
    });
    expect(onCancel).not.toHaveBeenCalled();

    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      button!.dispatchEvent(mouseDown);
    });
    expect(mouseDown.defaultPrevented).toBe(true);

    await act(async () => {
      button!.click();
    });

    expect(onSuggestTitle).toHaveBeenCalledOnce();
    expect(input.value).toBe('Fix sidebar rename blur race');
    expect(onDraftChange).toHaveBeenCalledWith('Fix sidebar rename blur race');
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    unmount();
  });

  it('aborts an in-flight AI suggestion when the user types manually so late results never clobber edits', async () => {
    let resolveSuggest:
      | ((value: { sessionId: string; title: string | null }) => void)
      | undefined;
    let capturedSignal: AbortSignal | undefined;
    const onSuggestTitle = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ sessionId: string; title: string | null }>((resolve) => {
          capturedSignal = signal;
          resolveSuggest = resolve;
        }),
    );
    const { container, input, onDraftChange, unmount } = renderEditor({
      onSuggestTitle,
    });
    const button = container.querySelector<HTMLButtonElement>('button')!;

    act(() => {
      button.click();
    });
    expect(capturedSignal?.aborted).toBe(false);

    act(() => type(input, 'Manual title'));
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveSuggest?.({ sessionId: 's-1', title: 'Stale AI title' });
    });
    expect(input.value).toBe('Manual title');
    expect(onDraftChange).toHaveBeenLastCalledWith('Manual title');
    unmount();
  });

  it('reports localized errors when AI suggestion returns null or rejects', async () => {
    const emptySuggest = vi.fn(async () => ({
      sessionId: 's-1',
      title: null,
      reason: 'empty_history' as const,
    }));
    const first = renderEditor({ onSuggestTitle: emptySuggest });
    await act(async () => {
      first.container.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(first.onSuggestError).toHaveBeenCalledWith(
      null,
      'Not enough conversation to generate a title',
    );
    first.unmount();

    const failingSuggest = vi.fn(async () => {
      throw new Error('network down');
    });
    const second = renderEditor({ onSuggestTitle: failingSuggest });
    await act(async () => {
      second.container.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(second.onSuggestError).toHaveBeenCalledWith(
      expect.any(Error),
      'Failed to generate title',
    );
    second.unmount();

    const whitespaceSuggest = vi.fn(async () => ({
      sessionId: 's-1',
      title: '   ',
    }));
    const third = renderEditor({
      label: 'Keep me',
      onSuggestTitle: whitespaceSuggest,
    });
    await act(async () => {
      third.container.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(third.input.value).toBe('Keep me');
    expect(third.onSuggestError).toHaveBeenCalledWith(
      null,
      'Failed to generate title',
    );
    third.unmount();
  });

  it('aborts an in-flight AI suggestion and cancels pending focus rAF on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    const hanging = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ sessionId: string; title: string | null }>(() => {
          capturedSignal = signal;
        }),
    );
    const first = renderEditor({ onSuggestTitle: hanging });
    act(() => {
      first.container.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(capturedSignal?.aborted).toBe(false);
    first.unmount();
    expect(capturedSignal?.aborted).toBe(true);

    const rafSpy = vi
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockReturnValue(77);
    const cancelRafSpy = vi
      .spyOn(globalThis, 'cancelAnimationFrame')
      .mockImplementation(() => undefined);
    try {
      const resolved = vi.fn(async () => ({
        sessionId: 's-1',
        title: 'Suggested before unmount',
      }));
      const second = renderEditor({ onSuggestTitle: resolved });
      await act(async () => {
        second.container.querySelector<HTMLButtonElement>('button')!.click();
      });
      expect(rafSpy).toHaveBeenCalledTimes(1);
      second.unmount();
      expect(cancelRafSpy).toHaveBeenCalledWith(77);
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it('cancels the rename on Escape while the AI button has focus', () => {
    const onSuggestTitle = vi.fn(async () => ({
      sessionId: 's-1',
      title: 'Suggested',
    }));
    const { container, onCancel, onCommit, unmount } = renderEditor({
      onSuggestTitle,
    });
    const button = container.querySelector('button');
    expect(button).not.toBeNull();

    act(() => {
      button!.focus();
      button!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });

    expect(onCancel).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
    unmount();
  });
});
