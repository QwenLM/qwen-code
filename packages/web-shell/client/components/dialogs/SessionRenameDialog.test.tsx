// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { SessionTitleSuggestionHandler } from '../sidebar/sessionTitleSuggestion';
import { SessionRenameDialog } from './SessionRenameDialog';

describe('SessionRenameDialog', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function render(
    value: string,
    busy = false,
    error?: string,
    onSuggestTitle?: SessionTitleSuggestionHandler,
  ) {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SessionRenameDialog
            value={value}
            busy={busy}
            error={error}
            onChange={onChange}
            onSubmit={onSubmit}
            onClose={onClose}
            onSuggestTitle={onSuggestTitle}
          />
        </I18nProvider>,
      );
    });
    return { onChange, onSubmit, onClose };
  }

  function input() {
    return document.querySelector<HTMLInputElement>(
      'input[aria-label="Rename"]',
    )!;
  }

  async function submit() {
    await act(async () => {
      input().form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
  }

  it('focuses the forwarded input and submits a trimmed name through the form', async () => {
    const { onSubmit } = await render('  New name  ');
    expect(document.activeElement).toBe(input());
    expect(input().maxLength).toBe(256);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith('New name');
  });

  it.each(['   ', 'x'.repeat(257)])(
    'does not submit an invalid name',
    async (value) => {
      const { onSubmit } = await render(value);
      await submit();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(
        document.querySelector<HTMLButtonElement>('button[type="submit"]')!
          .disabled,
      ).toBe(true);
    },
  );

  it('keeps failure text visible and prevents resubmission while busy', async () => {
    const { onSubmit } = await render('Name', true, 'Outcome unknown');
    await submit();
    expect(input().disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Outcome unknown',
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('cancels with Escape without submitting', async () => {
    const { onSubmit, onClose } = await render('Unsubmitted');
    await act(async () => {
      input().dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('cancels with the Cancel button without submitting', async () => {
    const { onSubmit, onClose } = await render('Unsubmitted');
    await act(async () => {
      [...document.querySelectorAll('button')]
        .find((button) => button.textContent === 'cancel')!
        .click();
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'does not submit an IME confirmation Enter (%j)',
    async (composition) => {
      const { onSubmit } = await render('输入中');
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        ...composition,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        input().dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it('hides the AI button when onSuggestTitle is omitted', async () => {
    await render('Name');
    expect(
      document.querySelector('button[aria-label="Generate title with AI"]'),
    ).toBeNull();
  });

  it('fills the draft via onChange when AI generates a title without auto-submitting', async () => {
    const onSuggestTitle = vi.fn(async () => ({
      sessionId: 's-1',
      title: 'Refactor sidebar rename dialog',
    }));
    const { onChange, onSubmit } = await render(
      'Old name',
      false,
      undefined,
      onSuggestTitle,
    );
    const aiButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Generate title with AI"]',
    )!;
    expect(aiButton).not.toBeNull();

    await act(async () => {
      aiButton.click();
    });

    expect(onSuggestTitle).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith('Refactor sidebar rename dialog');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('shows inline alert on suggestion failure and aborts on close', async () => {
    const onSuggestEmpty = vi.fn(async () => ({
      sessionId: 's-1',
      title: null,
      reason: 'transcript_too_large' as const,
    }));
    await render('Old name', false, undefined, onSuggestEmpty);
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Generate title with AI"]',
        )!
        .click();
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Conversation is too large to generate a title',
    );

    let capturedSignal: AbortSignal | undefined;
    const hangingSuggest = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ sessionId: string; title: string | null }>(() => {
          capturedSignal = signal;
        }),
    );
    await render('Old name', false, undefined, hangingSuggest);
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Generate title with AI"]',
        )!
        .click();
    });
    expect(capturedSignal?.aborted).toBe(false);
    await act(async () => {
      [...document.querySelectorAll('button')]
        .find((button) => button.textContent === 'cancel')!
        .click();
    });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('ignores whitespace-only suggestions and keeps focus in input when triggered via keyboard', async () => {
    const whitespaceSuggest = vi.fn(async () => ({
      sessionId: 's-1',
      title: '   ',
    }));
    const { onChange } = await render(
      'Original',
      false,
      undefined,
      whitespaceSuggest,
    );
    const aiButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Generate title with AI"]',
    )!;
    aiButton.focus();

    await act(async () => {
      aiButton.click();
    });

    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.querySelector('input'));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Failed to generate title',
    );
  });

  it('aborts an in-flight AI suggestion when the user types', async () => {
    let capturedSignal: AbortSignal | undefined;
    const hanging = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ sessionId: string; title: string | null }>(() => {
          capturedSignal = signal;
        }),
    );
    const { onChange } = await render('Original', false, undefined, hanging);
    const aiButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Generate title with AI"]',
    )!;
    await act(async () => {
      aiButton.click();
    });
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () => {
      const el = input();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(el, 'Manual edit');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(onChange).toHaveBeenCalledWith('Manual edit');
  });

  it('aborts an in-flight AI suggestion when the dialog unmounts', async () => {
    let capturedSignal: AbortSignal | undefined;
    const hanging = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ sessionId: string; title: string | null }>(() => {
          capturedSignal = signal;
        }),
    );
    await render('Old name', false, undefined, hanging);
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Generate title with AI"]',
        )!
        .click();
    });
    expect(capturedSignal?.aborted).toBe(false);

    act(() => root.unmount());
    expect(capturedSignal?.aborted).toBe(true);
    // Re-create root so afterEach cleanup stays valid.
    root = createRoot(container);
  });
});
