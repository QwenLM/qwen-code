// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import type { PermissionRequest } from '../../adapters/types';
import { AskUserQuestion, type AskUserQuestionDraft } from './AskUserQuestion';
import { BrowserTurnNotifications } from '../../browser-turn-notifications';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const request: PermissionRequest = {
  id: 'req-1',
  content: [],
  options: [
    { id: 'submit', label: 'Submit', kind: 'allow_once' },
    { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
  ],
  rawInput: {
    questions: [
      {
        question: 'Pick a color',
        header: 'Color',
        options: [
          { label: 'Red', description: 'warm' },
          { label: 'Blue', description: 'cool' },
        ],
      },
    ],
  },
};

const multiRequest: PermissionRequest = {
  id: 'req-multi',
  content: [],
  options: [
    { id: 'submit', label: 'Submit', kind: 'allow_once' },
    { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
  ],
  rawInput: {
    questions: [
      {
        question: 'Pick options',
        header: 'Options',
        options: [
          { label: 'Option A', description: 'a' },
          { label: 'Option B', description: 'b' },
          { label: 'Option C', description: 'c' },
        ],
        multiSelect: true,
      },
    ],
  },
};

const multipleQuestionsRequest: PermissionRequest = {
  ...request,
  id: 'req-multiple',
  rawInput: {
    questions: [
      ...(request.rawInput?.questions as NonNullable<
        PermissionRequest['rawInput']
      >['questions']),
      {
        question: 'Pick a size',
        header: 'Size',
        options: [
          { label: 'Small', description: 'compact' },
          { label: 'Large', description: 'roomy' },
        ],
      },
    ],
  },
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let onConfirm: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;

beforeEach(() => {
  onConfirm = vi.fn().mockResolvedValue(true);
  onError = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

function rerender(
  keyboardActive?: boolean,
  req: PermissionRequest = request,
  onAskDetails?: () => void,
  disabled?: boolean,
  language: WebShellLanguage = 'en',
): void {
  act(() =>
    root!.render(
      <I18nProvider language={language}>
        <AskUserQuestion
          request={req}
          onConfirm={onConfirm}
          onError={onError}
          keyboardActive={keyboardActive}
          onAskDetails={onAskDetails}
          disabled={disabled}
        />
      </I18nProvider>,
    ),
  );
}

function render(
  keyboardActive?: boolean,
  req: PermissionRequest = request,
  onAskDetails?: () => void,
  disabled?: boolean,
  language: WebShellLanguage = 'en',
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  rerender(keyboardActive, req, onAskDetails, disabled, language);
}

function optionButtons(): HTMLButtonElement[] {
  return Array.from(
    container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-ask-option]',
    ),
  );
}

function submitButton(): HTMLButtonElement | null {
  return (
    Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) =>
        b.textContent === 'Submit' ||
        b.textContent === 'Submitting...' ||
        b.textContent === '提交' ||
        b.textContent === '提交中...',
    ) ?? null
  );
}

function pressKey(
  target: Element,
  key: string,
  init: Omit<KeyboardEventInit, 'key' | 'bubbles'> = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AskUserQuestion accessibility', () => {
  it('exposes a non-modal dialog of real buttons and focuses the first option', () => {
    render(undefined);
    const panel = container!.querySelector('[data-web-shell-ask-panel]');
    expect(panel?.getAttribute('role')).toBe('dialog');
    expect(panel?.hasAttribute('aria-modal')).toBe(false);

    // Two answer options + the "Other" trigger.
    const opts = optionButtons();
    expect(opts).toHaveLength(3);
    expect(opts.every((o) => o.tagName === 'BUTTON')).toBe(true);
    expect(document.activeElement).toBe(opts[0]);
  });

  it('exposes single-select options as radios in a radiogroup', () => {
    render(undefined);
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    expect(panel.querySelector('[role="radiogroup"]')).not.toBeNull();

    const opts = optionButtons();
    // Radios (not toggle buttons) convey mutual exclusivity; the default first
    // option is checked.
    expect(opts[0]!.getAttribute('role')).toBe('radio');
    expect(opts[0]!.getAttribute('aria-checked')).toBe('true');
    expect(opts[1]!.getAttribute('aria-checked')).toBe('false');
    expect(opts[0]!.hasAttribute('aria-pressed')).toBe(false);
  });

  it('arrow keys change the single-select answer, not just the highlight', () => {
    // Radiogroup contract: arrow keys move focus AND selection. aria-checked
    // must follow the option the user moved to, and Submit must send it — not
    // the originally-checked default.
    render(undefined);
    const opts = optionButtons();
    pressKey(opts[0]!, 'ArrowDown'); // Red -> Blue

    expect(opts[1]!.getAttribute('aria-checked')).toBe('true');
    expect(opts[0]!.getAttribute('aria-checked')).toBe('false');

    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Blue' });
  });

  it('Home/End change the single-select answer too (radiogroup contract)', () => {
    render(undefined);
    const opts = optionButtons();
    pressKey(opts[0]!, 'ArrowDown'); // -> Blue, answer=Blue
    expect(opts[1]!.getAttribute('aria-checked')).toBe('true');

    // Home jumps to the first option and commits it as the answer.
    pressKey(opts[1]!, 'Home');
    expect(document.activeElement).toBe(opts[0]);
    expect(opts[0]!.getAttribute('aria-checked')).toBe('true');
    expect(opts[1]!.getAttribute('aria-checked')).toBe('false');

    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Red' });
  });

  it('moving to "Other" clears the regular single-select answer', () => {
    render(undefined);
    const opts = optionButtons(); // [Red, Blue, "Other" trigger]
    pressKey(opts[0]!, 'ArrowDown'); // -> Blue, checked
    expect(opts[1]!.getAttribute('aria-checked')).toBe('true');

    // Arrow onto "Other": no regular option may stay checked while focus is on
    // "Other" (the custom answer isn't committed until the user types it).
    pressKey(opts[1]!, 'ArrowDown'); // -> Other
    expect(document.activeElement).toBe(opts[2]);
    expect(opts[0]!.getAttribute('aria-checked')).toBe('false');
    expect(opts[1]!.getAttribute('aria-checked')).toBe('false');
  });

  it('clicking the "Other" row padding (not just the trigger) opens the input', () => {
    render(undefined);
    const trigger = optionButtons()[2]; // custom trigger button
    const row = trigger.parentElement!; // the .option wrapper (cursor:pointer)
    // A mouse user clicking the row's padding area must also activate "Other".
    act(() => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container!.querySelector('input')).not.toBeNull();
  });

  it('keeps the custom input focused when its row padding is clicked', () => {
    render(undefined);
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    const row = input.parentElement!;
    expect(document.activeElement).toBe(input);

    const inputMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => input.dispatchEvent(inputMouseDown));
    expect(inputMouseDown.defaultPrevented).toBe(false);

    const rowMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      row.dispatchEvent(rowMouseDown);
    });

    expect(rowMouseDown.defaultPrevented).toBe(true);
    expect(container!.querySelector('input')).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  it('names the expanded dialog with both the tool name and the question', () => {
    render(undefined);
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    const labelledby = panel.getAttribute('aria-labelledby');
    expect(labelledby).toBeTruthy();
    // aria-labelledby must reference two existing elements (tool name + question)
    // so the tool-name context isn't dropped when the dialog is expanded.
    const referenced = labelledby!
      .split(' ')
      .map((id) => document.getElementById(id));
    expect(referenced).toHaveLength(2);
    expect(referenced.every((el) => el !== null)).toBe(true);
    expect(
      referenced.some((el) => el!.textContent!.includes('Pick a color')),
    ).toBe(true);
  });

  it('does not steal focus when keyboardActive is false (split-view panes)', () => {
    render(false);
    expect(optionButtons().some((o) => o === document.activeElement)).toBe(
      false,
    );
  });

  it('moves focus between options with arrow keys', () => {
    render(undefined);
    const opts = optionButtons();
    expect(document.activeElement).toBe(opts[0]);

    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);
    expect(opts[1]!.tabIndex).toBe(0);
    expect(opts[0]!.tabIndex).toBe(-1);
  });

  it('selects an option then submits the answer', () => {
    render(undefined);
    act(() => {
      optionButtons()[1]!.click();
    });
    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Blue' });
  });

  it('picks by digit shortcut, scoped to the panel', () => {
    render(undefined);
    pressKey(optionButtons()[0]!, '2');
    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Blue' });
  });

  it('does not answer on a modified digit (the navigation chord)', () => {
    // A modified digit is the shell's navigation chord, not an answer:
    // an unconsumed Cmd/Ctrl+digit must not commit the choice the user
    // aimed at navigation.
    render(undefined);
    const opts = optionButtons(); // [Red, Blue, "Other" trigger]
    pressKey(opts[0]!, '2', { metaKey: true, cancelable: true });
    expect(opts[0]!.getAttribute('aria-checked')).toBe('true');
    expect(opts[1]!.getAttribute('aria-checked')).toBe('false');
    pressKey(opts[0]!, '2', { ctrlKey: true, shiftKey: true, cancelable: true });
    expect(opts[0]!.getAttribute('aria-checked')).toBe('true');
  });

  it('ignores (cancels) on Escape', () => {
    render(undefined);
    pressKey(optionButtons()[0]!, 'Escape');
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'cancel', undefined);
  });

  it('jumps to first/last with Home/End', () => {
    render(undefined);
    const opts = optionButtons(); // [Red, Blue, "Other" trigger]
    expect(document.activeElement).toBe(opts[0]);

    pressKey(opts[0]!, 'End');
    expect(document.activeElement).toBe(opts[2]);
    expect(opts[2]!.tabIndex).toBe(0);

    pressKey(opts[2]!, 'Home');
    expect(document.activeElement).toBe(opts[0]);
    expect(opts[0]!.tabIndex).toBe(0);
  });

  it('restores the selected option when re-activated, not the safe default', () => {
    // Mirrors the ToolApproval guard: a covering panel flips keyboardActive
    // false then true; focus must return to the option the user had selected,
    // not snap back to the default (which would silently change what Enter
    // submits).
    render(undefined); // keyboardActive=true (topmost)
    const opts = optionButtons(); // [Red, Blue, "Other" trigger]
    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);

    rerender(false); // a covering panel opens
    rerender(true); // it closes

    expect(document.activeElement).toBe(opts[1]);
  });

  it('restores focus to the "Other" trigger when re-activated', () => {
    // Covers the focus effect's customRef branch (idx === options.length): when
    // the "Other" option is current and a covering panel closes, focus must
    // return to its trigger rather than falling back to body/an option.
    render(undefined);
    const opts = optionButtons(); // [Red, Blue, "Other" trigger]
    pressKey(opts[0]!, 'End'); // End → last item = the "Other" trigger
    expect(document.activeElement).toBe(opts[2]);

    rerender(false);
    rerender(true);

    expect(document.activeElement).toBe(opts[2]);
  });

  it('focuses the first option when a new question arrives while active', () => {
    // Symmetric to the ToolApproval guard. The focus effect reads
    // selectedIdxRef.current (written by a separate reset effect), so an
    // effect-ordering refactor could silently break focus on new-question
    // arrival — lock the behavior in.
    render(undefined);
    const opts = optionButtons();
    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);

    rerender(true, { ...request, id: 'req-2' });
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  it('handles a shorter new request while viewing a later question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');

    expect(() =>
      rerender(undefined, { ...request, id: 'req-shorter' }),
    ).not.toThrow();
    expect(container!.textContent).toContain('Pick a color');
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  it('focuses the first question when a same-length new request arrives', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');
    expect(container!.textContent).toContain('Pick a size');

    const replacementRequest: PermissionRequest = {
      ...multipleQuestionsRequest,
      id: 'req-replacement',
      rawInput: {
        questions: [
          {
            question: 'Pick a shape',
            header: 'Shape',
            options: [{ label: 'Circle', description: 'round' }],
          },
          {
            question: 'Pick a speed',
            header: 'Speed',
            options: [{ label: 'Fast', description: 'quick' }],
          },
        ],
      },
    };
    rerender(undefined, replacementRequest);

    expect(container!.textContent).toContain('Pick a shape');
    expect(optionButtons()[0]!.textContent).toContain('Circle');
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  it('advances on rapid repeated ArrowDown without a re-render in between', () => {
    // Regression: moveSelection must write selectedIdxRef synchronously, else a
    // held key (repeating faster than React re-renders) reads a stale ref and
    // the cursor sticks. Two keydowns in one act() run before any re-render.
    render(undefined);
    const opts = optionButtons();
    expect(document.activeElement).toBe(opts[0]);

    act(() => {
      opts[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
      opts[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(opts[2]);
  });

  it('does not treat digits as shortcuts while typing in the custom input', () => {
    render(undefined);
    // Reveal the "Other" input.
    act(() => {
      optionButtons()[2]!.click();
    });
    const input = container!.querySelector('input');
    expect(input).not.toBeNull();

    const event = new KeyboardEvent('keydown', {
      key: '1',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input!.dispatchEvent(event);
    });
    // isEditableTarget exempts the input: the digit is typed, not a shortcut
    // (an unguarded handler would have called preventDefault).
    expect(event.defaultPrevented).toBe(false);
  });

  it('exits custom-input editing on Escape, then cancels on a second Escape', () => {
    render(undefined);
    act(() => {
      optionButtons()[2]!.click();
    });
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Escape');

    expect(onConfirm).not.toHaveBeenCalled();
    expect(container!.querySelector('input')).toBeNull();
    const other = optionButtons()[2]!;
    expect(other.textContent).toContain('Purple');
    expect(document.activeElement).toBe(other);

    pressKey(other, 'Escape');
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'cancel', undefined);
  });

  it('leaves custom-input Escape to an active IME composition', () => {
    render(undefined);
    act(() => {
      optionButtons()[2]!.click();
    });
    const input = container!.querySelector<HTMLInputElement>('input')!;
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'isComposing', { value: true });

    act(() => input.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBe(input);
    expect(onConfirm).not.toHaveBeenCalled();

    const keyCodeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCodeEvent, 'keyCode', { value: 229 });
    act(() => input.dispatchEvent(keyCodeEvent));
    expect(keyCodeEvent.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBe(input);
  });

  it('leaves custom-input Enter to an active IME composition', () => {
    render(undefined);
    act(() => {
      optionButtons()[2]!.click();
    });
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const composingEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEvent, 'isComposing', { value: true });
    act(() => input.dispatchEvent(composingEvent));

    expect(composingEvent.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBe(input);
    expect(onConfirm).not.toHaveBeenCalled();

    const keyCodeEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(keyCodeEvent, 'keyCode', { value: 229 });
    act(() => input.dispatchEvent(keyCodeEvent));

    expect(keyCodeEvent.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBe(input);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('does not apply option shortcuts when focus is on an action button', () => {
    render(undefined);
    act(() => {
      optionButtons()[1]!.click();
    });
    const submit = submitButton()!;
    submit.focus();

    pressKey(submit, '1', { cancelable: true });
    act(() => submit.click());
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', { '0': 'Blue' });
  });

  it('cancels on Escape from an action button', () => {
    render(undefined);
    const submit = submitButton()!;
    submit.focus();

    pressKey(submit, 'Escape', { cancelable: true });

    expect(onConfirm).toHaveBeenCalledWith('req-1', 'cancel', undefined);
  });

  it('submits a single question directly with Enter', () => {
    render();
    act(() => optionButtons()[1]!.click());

    pressKey(optionButtons()[1]!, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', {
      '0': 'Blue',
    });
  });

  it('restores option navigation with arrows from another dialog control', () => {
    render(undefined);
    const submit = submitButton()!;
    submit.focus();

    pressKey(submit, 'ArrowDown');

    expect(document.activeElement).toBe(optionButtons()[0]);
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('true');

    pressKey(optionButtons()[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(optionButtons()[1]);
  });

  it('keeps keyboard navigation scoped after clicking dialog content', () => {
    render(undefined);
    const panel = container!.querySelector<HTMLElement>(
      '[data-web-shell-ask-panel]',
    )!;
    const questionText = Array.from(panel.querySelectorAll('p')).find(
      (element) => element.textContent === 'Pick a color',
    )!;

    act(() => {
      questionText.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(panel);

    pressKey(panel, 'ArrowDown');
    expect(document.activeElement).toBe(optionButtons()[0]);

    pressKey(optionButtons()[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(optionButtons()[1]);
  });

  it('submits a custom answer for a single question with Enter', () => {
    render();
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', {
      '0': 'Purple',
    });
  });

  it('restores focus to the custom answer after Enter submission fails', async () => {
    onConfirm.mockRejectedValueOnce(new Error('network unavailable'));
    render();
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');
    await act(async () => {
      await Promise.resolve();
    });

    const other = optionButtons()[2]!;
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'network unavailable' }),
      'Failed to submit answer',
    );
    expect(other.textContent).toContain('Purple');
    expect(document.activeElement).toBe(other);
  });

  it('does not restore custom answer focus after focus moves elsewhere', async () => {
    const pending = deferred<boolean>();
    onConfirm.mockReturnValueOnce(pending.promise);
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);
    render();
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');
    outsideButton.focus();
    await act(async () => {
      pending.reject(new Error('network unavailable'));
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(outsideButton);
    outsideButton.remove();
  });

  it('reopens a whitespace-only custom answer instead of submitting it', () => {
    render();
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, '   ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Escape', { cancelable: true });
    const other = optionButtons()[2]!;
    pressKey(other, 'Enter', { cancelable: true });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(container!.querySelector('input')).not.toBeNull();
    expect(document.activeElement).toBe(
      container!.querySelector<HTMLInputElement>('input'),
    );
  });

  it('keeps an accepted submission locked while awaiting resolution', async () => {
    const pending = deferred<boolean>();
    onConfirm.mockReturnValue(pending.promise);
    render(undefined);

    act(() => {
      submitButton()!.click();
      submitButton()!.click();
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(submitButton()!.disabled).toBe(true);
    expect(submitButton()!.textContent).toBe('Submitting...');

    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });

    expect(submitButton()!.disabled).toBe(true);
  });

  it('reports a rejected submit and allows retrying', async () => {
    onConfirm
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(true);
    render(undefined);

    await act(async () => {
      submitButton()!.click();
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'network unavailable' }),
      'Failed to submit answer',
    );
    expect(submitButton()!.disabled).toBe(false);

    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('reports an unaccepted submit and allows retrying', async () => {
    onConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(undefined);

    await act(async () => {
      submitButton()!.click();
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Failed to submit answer' }),
      'Failed to submit answer',
    );
    expect(submitButton()!.disabled).toBe(false);

    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale failure after a new request starts submitting', async () => {
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    onConfirm
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    render(undefined);

    act(() => {
      submitButton()!.click();
    });
    rerender(undefined, { ...request, id: 'req-2' });
    act(() => {
      submitButton()!.click();
    });

    await act(async () => {
      first.reject(new Error('stale failure'));
      try {
        await first.promise;
      } catch {
        // Expected: the stale attempt rejects.
      }
    });

    expect(onError).not.toHaveBeenCalled();
    expect(submitButton()!.disabled).toBe(true);
  });

  it('reports a missing submit option without calling onConfirm', () => {
    render(undefined, {
      ...request,
      options: request.options.filter((option) => option.kind !== 'allow_once'),
    });

    act(() => {
      submitButton()!.click();
    });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Submit option is unavailable' }),
      'Submit option is unavailable',
    );
  });
});

describe('AskUserQuestion multiple questions', () => {
  it('advances with Enter and focuses the destination answer', () => {
    render(undefined, multipleQuestionsRequest);
    const firstQuestionOptions = optionButtons();
    pressKey(firstQuestionOptions[0]!, 'ArrowDown');

    pressKey(firstQuestionOptions[1]!, 'Enter');

    expect(container!.textContent).toContain('Pick a size');
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  it('restores focus to the checked answer when returning to a question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'ArrowDown');
    const next = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'next')!;
    act(() => next.click());
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;

    act(() => previous.click());

    const restoredOptions = optionButtons();
    expect(restoredOptions[1]!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(restoredOptions[1]);
  });

  it('moves between questions with horizontal arrows from an option', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain('← previous · ↑↓ select');
    pressKey(optionButtons()[0]!, 'ArrowLeft');

    expect(container!.textContent).toContain('Pick a color');
    expect(container!.textContent).not.toContain('← previous');

    pressKey(optionButtons()[0]!, 'ArrowRight');
    expect(container!.textContent).toContain('Pick a size');
    expect(container!.textContent).not.toContain('→ next');
  });

  it('mirrors the horizontal arrows and the previous hint in Arabic', () => {
    render(undefined, multipleQuestionsRequest, undefined, undefined, 'ar');
    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain('→ السابق');
    expect(container!.textContent).not.toContain('← السابق');

    pressKey(optionButtons()[0]!, 'ArrowRight');
    expect(container!.textContent).toContain('Pick a color');
    expect(container!.textContent).not.toContain('→ السابق');

    pressKey(optionButtons()[0]!, 'ArrowLeft');
    expect(container!.textContent).toContain('Pick a size');
  });

  it('moves between questions with horizontal arrows from an action button', () => {
    render(undefined, multipleQuestionsRequest);
    const next = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'next')!;
    act(() => next.click());
    const submit = submitButton()!;
    submit.focus();

    pressKey(submit, 'ArrowLeft', { cancelable: true });
    expect(container!.textContent).toContain('Pick a color');

    submit.focus();
    pressKey(submit, 'ArrowRight', { cancelable: true });
    expect(container!.textContent).toContain('Pick a size');
  });

  it('does not restore the default answer when returning to empty Other', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'End');
    const next = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'next')!;
    act(() => next.click());
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;
    act(() => previous.click());

    const restoredOptions = optionButtons();
    expect(document.activeElement).toBe(restoredOptions[2]);
    expect(restoredOptions[0]!.getAttribute('aria-checked')).toBe('false');
    expect(restoredOptions[1]!.getAttribute('aria-checked')).toBe('false');

    pressKey(restoredOptions[2]!, 'Enter', {
      ctrlKey: true,
      cancelable: true,
    });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('submits directly when Enter is pressed on the last question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');
    pressKey(optionButtons()[0]!, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-multiple', 'submit', {
      '0': 'Red',
      '1': 'Small',
    });
  });

  it('submits all answers with Command/Ctrl+Enter when complete', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');

    pressKey(optionButtons()[1]!, 'Enter', { ctrlKey: true });

    expect(onConfirm).toHaveBeenCalledWith('req-multiple', 'submit', {
      '0': 'Red',
      '1': 'Small',
    });
  });

  it('does not submit incomplete answers with Command/Ctrl+Enter', () => {
    render(undefined, multipleQuestionsRequest);

    const event = pressKey(optionButtons()[0]!, 'Enter', {
      metaKey: true,
      cancelable: true,
    });

    expect(event.defaultPrevented).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it.each([
    ['Control', { ctrlKey: true }],
    ['Command', { metaKey: true }],
  ] as const)(
    'does not submit incomplete answers from custom input with %s+Enter',
    (_modifier, modifierInit) => {
      render(undefined, multipleQuestionsRequest);
      act(() => optionButtons()[2]!.click());
      const input = container!.querySelector<HTMLInputElement>('input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set?.call(input, 'Purple');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const event = pressKey(input, 'Enter', {
        ...modifierInit,
        cancelable: true,
      });

      expect(event.defaultPrevented).toBe(true);
      expect(onConfirm).not.toHaveBeenCalled();
    },
  );

  it('associates global shortcuts with their action buttons', () => {
    render();

    const ignore = Array.from(container!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Ignore',
    )!;
    expect(ignore.getAttribute('aria-keyshortcuts')).toBe('Escape');
    expect(ignore.dataset.shortcut).toBe('Esc');

    const submit = submitButton()!;
    expect(submit.getAttribute('aria-keyshortcuts')).toBe(
      'Control+Enter Meta+Enter',
    );
    expect(submit.dataset.shortcut).toMatch(/^(Ctrl↵|⌘↵)$/);
  });

  it('shows contextual keyboard hints', () => {
    render();
    expect(container!.textContent).toContain('↑↓ select · Enter submit');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
    const singleHint = Array.from(container!.querySelectorAll('p')).find(
      (element) => element.textContent?.includes('Enter submit'),
    );
    expect(singleHint?.parentElement).toBe(submitButton()?.parentElement);
    act(() => optionButtons()[2]!.click());
    expect(container!.textContent).toContain(
      'Type an answer · Esc stop editing',
    );
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container!.textContent).toContain('Enter submit · Esc stop editing');
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');

    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;

    render(undefined, multipleQuestionsRequest);
    expect(container!.textContent).toContain('↑↓ select · Enter next');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');

    act(() => optionButtons()[2]!.click());
    expect(container!.textContent).toContain(
      'Type an answer · Esc stop editing',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
  });

  it('describes Enter as editing when the empty custom row is focused', () => {
    render();
    pressKey(optionButtons()[0]!, 'End');

    expect(container!.textContent).toContain('↑↓ select · Enter edit');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(container!.textContent).not.toContain('Enter submit');

    pressKey(optionButtons()[2]!, 'Enter');
    expect(container!.querySelector('input')).not.toBeNull();
  });

  it('keeps the shortcut footer hidden while the dialog is collapsed', () => {
    render();
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    const collapse = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Collapse"]',
    )!;

    expect(collapse.textContent).toBe('Collapse');
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    act(() => collapse.click());

    expect(panel.getAttribute('aria-labelledby')).toBeNull();
    expect(container!.textContent).not.toContain('Enter submit');
    const expand = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Expand"]',
    )!;
    expect(expand.textContent).toBe('Expand');
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    act(() => expand.click());
    expect(container!.textContent).toContain('Enter submit');
  });

  it('keeps action shortcuts inert while the dialog is collapsed', () => {
    render(undefined, multipleQuestionsRequest);
    const collapse = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Collapse"]',
    )!;
    act(() => collapse.click());
    const expand = container!.querySelector<HTMLButtonElement>(
      '[aria-label="Expand"]',
    )!;

    const escapeEvent = pressKey(expand, 'Escape', { cancelable: true });
    const submitEvent = pressKey(expand, 'Enter', {
      ctrlKey: true,
      cancelable: true,
    });

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(submitEvent.defaultPrevented).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(container!.querySelector('[aria-label="Expand"]')).not.toBeNull();
  });

  it('does not advertise the global submit shortcut on the last question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain('↑↓ select · Enter submit');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');

    act(() => optionButtons()[2]!.click());
    expect(container!.textContent).toContain(
      'Type an answer · Esc stop editing',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
  });

  it('confirms a custom answer with Enter and advances', () => {
    render(undefined, multipleQuestionsRequest);
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');

    expect(container!.textContent).toContain('Pick a size');
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  it('restores a custom answer and its focus when returning to a question', () => {
    render(undefined, multipleQuestionsRequest);
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Purple');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;
    act(() => previous.click());

    const other = optionButtons()[2]!;
    expect(other.textContent).toBe('Purple');
    expect(other.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(other);
  });

  it('submits a custom answer with Enter on the last question', () => {
    render(undefined, multipleQuestionsRequest);
    pressKey(optionButtons()[0]!, 'Enter');
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Medium');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-multiple', 'submit', {
      '0': 'Red',
      '1': 'Medium',
    });
  });
});

describe('AskUserQuestion multi-select', () => {
  it('keeps selected option ids separate from custom text while retaining legacy answers', () => {
    const structuredRequest: PermissionRequest = {
      ...multiRequest,
      rawInput: {
        questions: [
          {
            id: 'notes',
            question: 'Pick options',
            header: 'Options',
            options: [
              { id: 'dry', label: 'Dry run', description: '' },
              { id: 'verbose', label: 'Verbose', description: '' },
            ],
            multiSelect: true,
          },
        ],
      },
    };
    render(undefined, structuredRequest);
    act(() => optionButtons()[0]!.click());
    act(() => optionButtons()[2]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Verbose');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => submitButton()!.click());

    expect(onConfirm).toHaveBeenCalledWith(
      'req-multi',
      'submit',
      { '0': 'Dry run, Verbose' },
      [
        {
          questionId: 'notes',
          value: 'Dry run, Verbose',
          optionIds: ['dry'],
          text: 'Verbose',
        },
      ],
    );
  });

  it('toggles same-labelled and id-colliding options independently', () => {
    const duplicateLabels: PermissionRequest = {
      ...multiRequest,
      rawInput: {
        questions: [
          {
            id: 'q',
            question: 'Pick options',
            header: 'Options',
            options: [
              { id: 'one', label: 'Same, label', description: '' },
              { id: 'two', label: 'Same, label', description: 'duplicate' },
              { id: 'three', label: 'one', description: 'id collision' },
            ],
            multiSelect: true,
          },
        ],
      },
    };
    render(undefined, duplicateLabels);
    const options = optionButtons();
    act(() => options[0]!.click());
    act(() => options[1]!.click());
    act(() => options[2]!.click());
    expect(options[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(options[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(options[2]!.getAttribute('aria-pressed')).toBe('true');
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledWith(
      'req-multi',
      'submit',
      { '0': 'Same, label, Same, label, one' },
      [
        {
          questionId: 'q',
          value: 'Same, label, Same, label, one',
          optionIds: ['one', 'two', 'three'],
        },
      ],
    );
  });

  it('retains the legacy three-argument submission when identifiers are incomplete', () => {
    const partialIds: PermissionRequest = {
      ...request,
      rawInput: {
        questions: [
          {
            id: 'color',
            question: 'Pick a color',
            header: 'Color',
            options: [
              { id: 'red', label: 'Red', description: 'warm' },
              { label: 'Blue', description: 'cool' },
            ],
          },
        ],
      },
    };
    render(undefined, partialIds);
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'submit', {
      '0': 'Red',
    });
  });

  it('describes moving when the empty custom row is focused', () => {
    render(undefined, multiRequest);
    pressKey(optionButtons()[0]!, 'End');

    expect(container!.textContent).toContain('↑↓ move · Enter edit');
    expect(container!.textContent).not.toContain('↑↓ select · Enter edit');
  });

  it('does not advertise the global submit shortcut on a final multi-select question', () => {
    const requestWithMultiFinal: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithMultiFinal);
    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain(
      '↑↓ move · Space select/deselect · Enter select & submit',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
  });

  it('submits a single multi-select question with Enter without advertising the global shortcut', () => {
    render(undefined, multiRequest);

    expect(container!.textContent).toContain(
      '↑↓ move · Space select/deselect · Enter select & submit',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
    pressKey(optionButtons()[0]!, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-multi', 'submit', {
      '0': 'Option A',
    });
  });

  it('uses group + toggle-button semantics, not radiogroup', () => {
    render(undefined, multiRequest);
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    expect(panel.querySelector('[role="group"]')).not.toBeNull();
    expect(panel.querySelector('[role="radiogroup"]')).toBeNull();

    // Multi-select options are toggle buttons (aria-pressed), not radios.
    const opts = optionButtons();
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(opts[0]!.tabIndex).toBe(0);
    expect(submitButton()!.disabled).toBe(true);
    expect(opts[0]!.hasAttribute('aria-checked')).toBe(false);
    expect(opts[0]!.getAttribute('role')).not.toBe('radio');
  });

  it('does not select the first option when navigating to a multi-select question', () => {
    const requestWithMultiSecond: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithMultiSecond);

    pressKey(optionButtons()[0]!, 'Enter');

    const opts = optionButtons();
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(opts[0]!.tabIndex).toBe(0);
    expect(submitButton()!.disabled).toBe(true);
  });

  it('toggles options and submits the joined selection', () => {
    render(undefined, multiRequest);
    const opts = optionButtons();
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(opts[1]!.getAttribute('aria-pressed')).toBe('false');

    // Toggle Option B on, then Option A on and off.
    act(() => {
      opts[1]!.click();
    });
    expect(opts[1]!.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      opts[0]!.click();
    });
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      opts[0]!.click();
    });
    expect(opts[0]!.getAttribute('aria-pressed')).toBe('false');

    // Submit → only Option B remains, joined into the answer.
    act(() => {
      submitButton()!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-multi', 'submit', {
      '0': 'Option B',
    });
  });

  it('submits regular and custom multi-select answers together with Enter', () => {
    render(undefined, multiRequest);
    act(() => optionButtons()[1]!.click());
    act(() => optionButtons()[3]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Custom option');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pressKey(input, 'Enter');

    expect(onConfirm).toHaveBeenCalledWith('req-multi', 'submit', {
      '0': 'Option B, Custom option',
    });
  });

  it('cancels a selection when the same option is clicked twice rapidly', () => {
    render(undefined, multiRequest);
    const optionB = optionButtons()[1]!;

    act(() => {
      optionB.click();
      optionB.click();
    });

    expect(optionB.getAttribute('aria-pressed')).toBe('false');
  });

  it('preserves each selection when different options are clicked rapidly', () => {
    render(undefined, multiRequest);
    const options = optionButtons();

    act(() => {
      options[1]!.click();
      options[2]!.click();
    });

    expect(options[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(options[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(options[2]!.getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps mouse focus changes separate from multi-select state', () => {
    render(undefined, multiRequest);
    const options = optionButtons();

    act(() => {
      options[1]!.focus();
      options[1]!.click();
    });
    act(() => {
      options[2]!.focus();
      options[2]!.click();
    });

    expect(options[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(options[2]!.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      options[1]!.focus();
      options[1]!.click();
    });

    expect(options[1]!.getAttribute('aria-pressed')).toBe('false');
    expect(options[2]!.getAttribute('aria-pressed')).toBe('true');
  });

  it('uses Enter to advance without toggling the selected option', () => {
    const requestWithNextQuestion: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithNextQuestion);
    const first = optionButtons()[0]!;
    expect(first.getAttribute('aria-pressed')).toBe('false');

    act(() => first.click());
    expect(first.getAttribute('aria-pressed')).toBe('true');

    pressKey(first, 'Enter');

    expect(container!.textContent).toContain('Pick a color');
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;
    act(() => previous.click());
    expect(optionButtons()[0]!.getAttribute('aria-pressed')).toBe('true');
  });

  it('selects an unselected option with Enter before advancing', () => {
    const requestWithNextQuestion: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithNextQuestion);

    expect(container!.textContent).toContain(
      '↑↓ move · Space select/deselect · Enter select & next',
    );
    expect(container!.textContent).not.toContain('⌘/Ctrl+Enter');
    expect(container!.textContent).not.toContain('Esc ignore');
    expect(optionButtons()[0]!.getAttribute('aria-pressed')).toBe('false');

    pressKey(optionButtons()[0]!, 'Enter');

    expect(container!.textContent).toContain('Pick a color');
    const previous = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'previous')!;
    act(() => previous.click());
    expect(optionButtons()[0]!.getAttribute('aria-pressed')).toBe('true');
  });

  it('does not submit from the final question when an earlier answer is missing', () => {
    const requestWithMultiFinal: PermissionRequest = {
      ...multipleQuestionsRequest,
      rawInput: {
        questions: [
          ...(request.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
          ...(multiRequest.rawInput?.questions as NonNullable<
            PermissionRequest['rawInput']
          >['questions']),
        ],
      },
    };
    render(undefined, requestWithMultiFinal);

    pressKey(optionButtons()[0]!, 'End');
    act(() => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'next')!
        .click();
    });
    pressKey(optionButtons()[0]!, 'Enter');

    expect(optionButtons()[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(submitButton()!.disabled).toBe(true);
  });
});

function renderNotificationQuestion() {
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal(
    'Notification',
    Object.assign(vi.fn(), { permission: 'granted' }),
  );
  render();
  act(() =>
    root!.render(
      <I18nProvider language="en">
        <BrowserTurnNotifications language="en">
          <AskUserQuestion
            request={request}
            onConfirm={onConfirm}
            onError={onError}
          />
        </BrowserTurnNotifications>
      </I18nProvider>,
    ),
  );
  const option = optionButtons()[0];
  act(() => option.focus());
  const bell = container!.querySelector<HTMLButtonElement>(
    '[aria-label="Task notifications"]',
  )!;
  act(() =>
    bell.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })),
  );
  return { bell, option };
}

it.each(['Escape', 'Control+Enter'])(
  'isolates %s from the focused question under hover-opened notification help',
  (key) => {
    const { option } = renderNotificationQuestion();
    expect(document.activeElement).toBe(option);
    expect(
      document.querySelector('[data-web-shell-notification-help]'),
    ).not.toBeNull();
    pressKey(option, key === 'Escape' ? 'Escape' : 'Enter', {
      cancelable: true,
      ctrlKey: key === 'Control+Enter',
    });
    expect(onConfirm).not.toHaveBeenCalled();
    if (key === 'Escape') {
      expect(
        document.querySelector('[data-web-shell-notification-help]'),
      ).toBeNull();
      expect(document.activeElement).toBe(option);
    } else {
      expect(
        document.querySelector('[data-web-shell-notification-help]'),
      ).not.toBeNull();
      expect(document.activeElement).toBe(option);
    }
  },
);

it('preserves navigation and collapse controls under hover-opened notification help', () => {
  const { bell, option } = renderNotificationQuestion();
  pressKey(option, 'ArrowDown', { cancelable: true });
  expect(document.activeElement).toBe(optionButtons()[1]);
  const collapse = container!.querySelector<HTMLButtonElement>(
    '[aria-label="Collapse"]',
  )!;
  act(() => collapse.focus());
  act(() =>
    bell.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })),
  );
  expect(
    document.querySelector('[data-web-shell-notification-help]'),
  ).not.toBeNull();
  for (const key of ['Enter', ' ']) {
    expect(pressKey(collapse, key, { cancelable: true }).defaultPrevented).toBe(
      false,
    );
  }
  act(() => collapse.click());
  expect(collapse.getAttribute('aria-expanded')).toBe('false');
  expect(onConfirm).not.toHaveBeenCalled();
});

it('allows spaces in a custom answer while blocking modifier-Enter under hover-opened help', () => {
  const { bell, option } = renderNotificationQuestion();
  pressKey(option, 'Escape', { cancelable: true });
  act(() => optionButtons().at(-1)!.click());
  const input = container!.querySelector<HTMLInputElement>('input')!;
  act(() => input.focus());
  act(() =>
    bell.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })),
  );
  expect(pressKey(input, ' ', { cancelable: true }).defaultPrevented).toBe(
    false,
  );
  expect(
    pressKey(input, 'Enter', { ctrlKey: true, cancelable: true })
      .defaultPrevented,
  ).toBe(true);
  expect(onConfirm).not.toHaveBeenCalled();
});

describe('ask-for-details action', () => {
  function detailsButton(): HTMLButtonElement | null {
    return (
      Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent === 'Ask for details',
      ) ?? null
    );
  }

  it('stays hidden when the host provides no details callback', () => {
    render();
    expect(detailsButton()).toBeNull();
  });

  it('opens the details side task without answering the question', () => {
    const onAskDetails = vi.fn();
    render(undefined, request, onAskDetails);
    const button = detailsButton();
    expect(button).not.toBeNull();
    expect(button!.title).toBe(
      'Open a side task that explains this question before you answer',
    );

    act(() => button!.click());

    expect(onAskDetails).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(submitButton()!.disabled).toBe(false);
  });

  it('stays out of the option group and its digit shortcuts', () => {
    const onAskDetails = vi.fn();
    render(undefined, request, onAskDetails);
    const button = detailsButton()!;
    expect(optionButtons()).not.toContain(button);

    // Move the committed answer off the default (option 0) so a leaked digit
    // would observably rewrite it; asserting option 0 stays selected otherwise
    // passes even when the digit leaks, because '1' maps to the default.
    const opts = optionButtons();
    act(() => opts[0]!.focus());
    pressKey(opts[0]!, 'ArrowDown'); // Red -> Blue
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');

    act(() => button.focus());
    pressKey(button, '1', { cancelable: true });

    expect(onAskDetails).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    // The digit did not leak into the option group's shortcuts: the committed
    // answer is still Blue, not reset to option 0.
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('true');
  });

  it('is disabled while a submission is in flight', async () => {
    const pending = deferred<boolean>();
    onConfirm.mockReturnValue(pending.promise);
    const onAskDetails = vi.fn();
    render(undefined, request, onAskDetails);

    act(() => submitButton()!.click());
    expect(detailsButton()!.disabled).toBe(true);

    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });
    expect(onAskDetails).not.toHaveBeenCalled();
  });
});

describe('managed question contract parity', () => {
  function ignoreButton(): HTMLButtonElement | null {
    return (
      Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent === 'Ignore',
      ) ?? null
    );
  }

  function nextButton(): HTMLButtonElement {
    return Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent === 'next')!;
  }

  const managedOnlyOptions: PermissionRequest['options'] = [
    { id: 'submit', label: 'Submit', kind: 'allow_once' },
  ];

  it('hides the Ignore button and ignores Escape when no reject option exists', () => {
    render(undefined, {
      ...request,
      options: managedOnlyOptions,
    });
    expect(ignoreButton()).toBeNull();
    const ev = pressKey(optionButtons()[0]!, 'Escape', { cancelable: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('leaves optional single-select unselected, supports click-to-clear, arrow focus without commit, and omits unanswered optional entries from structured answers', () => {
    const req: PermissionRequest = {
      id: 'req-opt',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Optional single choice',
            header: 'q1',
            required: false,
            allowText: true,
            options: [
              { id: 'a', label: 'Alpha', description: '' },
              { id: 'b', label: 'Beta', description: '' },
            ],
          },
          {
            id: 'q2',
            question: 'Required strict choice',
            header: 'q2',
            required: true,
            allowText: false,
            options: [
              { id: 'x', label: 'X', description: '' },
              { id: 'y', label: 'Y', description: '' },
            ],
          },
        ],
      },
    };
    render(true, req);
    // Optional Q1 must NOT auto-select option 0.
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');
    // Required Q2 is not yet answered, so submit stays disabled.
    expect(submitButton()!.disabled).toBe(true);

    // ArrowDown moves roving focus only — does NOT fabricate a selection.
    act(() => optionButtons()[0]!.focus());
    pressKey(optionButtons()[0]!, 'ArrowDown', { cancelable: true });
    expect(document.activeElement).toBe(optionButtons()[1]);
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');

    // Click selects and a second click clears the optional single-select.
    act(() => optionButtons()[1]!.click());
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('true');
    act(() => optionButtons()[1]!.click());
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');

    // Visit Q2 (required, allowText: false): auto-selects X, hides custom row.
    act(() => nextButton().click());
    expect(optionButtons()).toHaveLength(2);
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('true');
    expect(submitButton()!.disabled).toBe(false);

    // Submit with Q1 skipped: structured answers omit unanswered optional Q1.
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-opt',
      'submit',
      { '0': '', '1': 'X' },
      [{ questionId: 'q2', value: 'X', optionIds: ['x'] }],
    );
  });

  it('commits focused option on Enter for optional single-select without stale-state lag on the final question', () => {
    const req: PermissionRequest = {
      id: 'req-opt-enter',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Optional single',
            header: 'q1',
            required: false,
            allowText: false,
            options: [
              { id: 'a', label: 'Alpha', description: '' },
              { id: 'b', label: 'Beta', description: '' },
            ],
          },
        ],
      },
    };
    render(true, req);
    expect(submitButton()!.disabled).toBe(false);
    act(() => optionButtons()[0]!.focus());
    pressKey(optionButtons()[0]!, 'ArrowDown', { cancelable: true });
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');
    pressKey(optionButtons()[1]!, 'Enter', { cancelable: true });
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-opt-enter',
      'submit',
      { '0': 'Beta' },
      [{ questionId: 'q1', value: 'Beta', optionIds: ['b'] }],
    );
  });

  it('enforces allowText: false across rendering, Arrow/End wrapping, and digit shortcuts', () => {
    const req: PermissionRequest = {
      id: 'req-no-text',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'strict',
            question: 'Choose strictly',
            header: 'strict',
            required: true,
            allowText: false,
            options: [
              { id: 'one', label: 'One', description: '' },
              { id: 'two', label: 'Two', description: '' },
            ],
          },
        ],
      },
    };
    render(true, req);
    const opts = optionButtons();
    expect(opts).toHaveLength(2);
    expect(container!.querySelector('input')).toBeNull();

    // End lands on the last real option (index 1), not a non-existent custom row.
    pressKey(opts[0]!, 'End', { cancelable: true });
    expect(document.activeElement).toBe(opts[1]);
    // ArrowDown wraps back to index 0.
    pressKey(opts[1]!, 'ArrowDown', { cancelable: true });
    expect(document.activeElement).toBe(opts[0]);
    // Digit '3' is out of bounds and does not open an input.
    const ev = pressKey(opts[0]!, '3', { cancelable: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(container!.querySelector('input')).toBeNull();
  });

  it('handles empty-option questions safely for both allowText: true (text-only) and allowText: false', () => {
    const textOnlyReq: PermissionRequest = {
      id: 'req-text-only',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'free',
            question: 'Write a note',
            header: 'free',
            required: true,
            allowText: true,
            maxTextLength: 8192,
            options: [],
          },
        ],
      },
    };
    render(true, textOnlyReq);
    expect(optionButtons()).toHaveLength(1);
    expect(document.activeElement).toBe(optionButtons()[0]);
    expect(submitButton()!.disabled).toBe(true);

    act(() => optionButtons()[0]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    expect(input).not.toBeNull();
    expect(input.maxLength).toBe(8192);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Only text');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(submitButton()!.disabled).toBe(false);
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-text-only',
      'submit',
      { '0': 'Only text' },
      [{ questionId: 'free', value: 'Only text', text: 'Only text' }],
    );

    // Defensive empty question (options: [] and allowText: false): no NaN crash.
    onConfirm.mockClear();
    rerender(true, {
      id: 'req-empty-strict',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'empty',
            question: 'No choices',
            header: 'empty',
            required: false,
            allowText: false,
            options: [],
          },
        ],
      },
    });
    expect(optionButtons()).toHaveLength(0);
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    expect(() => {
      pressKey(panel, 'ArrowDown', { cancelable: true });
      pressKey(panel, 'End', { cancelable: true });
    }).not.toThrow();
  });

  it('disables answering and keyboard shortcuts when disabled is true while keeping question navigation inspectable', () => {
    render(true, multipleQuestionsRequest, undefined, true);
    expect(submitButton()!.disabled).toBe(true);
    expect(ignoreButton()!.disabled).toBe(true);
    for (const button of optionButtons()) {
      expect(button.disabled).toBe(true);
    }

    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    pressKey(panel, 'Enter', { ctrlKey: true, cancelable: true });
    pressKey(panel, 'Escape', { cancelable: true });
    pressKey(optionButtons()[0]!, '2', { cancelable: true });
    pressKey(optionButtons()[0]!, 'Enter', { cancelable: true });
    expect(onConfirm).not.toHaveBeenCalled();

    // Navigating to Q2 stays available so a read-only viewer can inspect all questions.
    expect(nextButton().disabled).toBe(false);
    act(() => nextButton().click());
    expect(container!.textContent).toContain('Pick a size');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('hydrates initialDraft without auto-selecting option 0 over custom text and emits onDraftChange only after user edits', () => {
    const req: PermissionRequest = {
      id: 'req-draft',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Choose the library',
            header: 'q1',
            required: true,
            multiSelect: false,
            allowText: true,
            options: [
              { id: 'q1o1', label: 'Same, label', description: 'First' },
              { id: 'q1o2', label: 'Same, label', description: 'Second' },
            ],
          },
          {
            id: 'q2',
            question: 'Choose features',
            header: 'q2',
            required: true,
            multiSelect: true,
            allowText: true,
            options: [
              { id: 'q2o1', label: 'Read, write', description: '' },
              { id: 'q2o2', label: 'Search', description: '' },
            ],
          },
        ],
      },
    };
    const drafts: AskUserQuestionDraft[] = [];
    const initialDraft: AskUserQuestionDraft = {
      q1: { optionIds: [], text: '  A different library  ' },
      q2: { optionIds: ['q2o2', 'unknown-id', 'q2o1'], text: 'also: extra' },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderWithDraft = (inlineDraft?: AskUserQuestionDraft) => {
      act(() =>
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <AskUserQuestion
                request={req}
                onConfirm={onConfirm}
                onError={onError}
                keyboardActive={false}
                initialDraft={inlineDraft}
                onDraftChange={(next) => drafts.push(next)}
              />
            </I18nProvider>
          </StrictMode>,
        ),
      );
    };
    renderWithDraft(initialDraft);
    // Passive mount must NOT emit onDraftChange (even with inline callback).
    expect(drafts).toEqual([]);
    // Hydrated custom text suppresses auto-select of option 0 on required single-select.
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[1]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[2]!.getAttribute('aria-checked')).toBe('true');
    expect(optionButtons()[2]!.textContent).toBe('  A different library  ');
    // Both questions are already answered by the hydrated draft -> Submit enabled.
    expect(submitButton()!.disabled).toBe(false);

    // Inline callback rerender with no user edits must stay silent.
    renderWithDraft(initialDraft);
    expect(drafts).toEqual([]);

    // User selects option 1 on Q1 -> clears custom text and emits updated draft.
    act(() => optionButtons()[1]!.click());
    expect(drafts.at(-1)).toEqual({
      q1: { optionIds: ['q1o2'], text: '' },
      q2: { optionIds: ['q2o1', 'q2o2'], text: 'also: extra' },
    });

    // Submitting emits exact restored + edited structured answers.
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-draft',
      'submit',
      { '0': 'Same, label', '1': 'Search, Read, write, also: extra' },
      [
        { questionId: 'q1', value: 'Same, label', optionIds: ['q1o2'] },
        {
          questionId: 'q2',
          value: 'Search, Read, write, also: extra',
          optionIds: ['q2o2', 'q2o1'],
          text: 'also: extra',
        },
      ],
    );
  });

  it('blocks only submission when submitDisabled is true while keeping options and custom input editable', () => {
    const req: PermissionRequest = {
      id: 'req-submit-blocked',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Write a note',
            header: 'q1',
            required: true,
            multiSelect: false,
            allowText: true,
            options: [{ id: 'a', label: 'Alpha', description: '' }],
          },
        ],
      },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <AskUserQuestion
            request={req}
            onConfirm={onConfirm}
            onError={onError}
            submitDisabled
          />
        </I18nProvider>,
      ),
    );
    expect(submitButton()!.disabled).toBe(true);
    // Options and custom row remain editable so user can shorten over-limit text.
    expect(optionButtons()[0]!.disabled).toBe(false);
    expect(optionButtons()[1]!.disabled).toBe(false);

    // Ctrl+Enter and Enter on final question must not submit while submitDisabled.
    const panel = container!.querySelector('[data-web-shell-ask-panel]')!;
    pressKey(panel, 'Enter', { ctrlKey: true, cancelable: true });
    pressKey(optionButtons()[0]!, 'Enter', { cancelable: true });
    expect(onConfirm).not.toHaveBeenCalled();

    // Opening and editing the custom input still works while submitDisabled.
    act(() => optionButtons()[1]!.click());
    const input = container!.querySelector<HTMLInputElement>('input')!;
    expect(input).not.toBeNull();
    expect(input.disabled).toBe(false);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'Shortened');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('Shortened');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('preserves multi-line custom answers across draft hydration, editing, Shift+Enter, and in-place request updates', () => {
    const req1: PermissionRequest = {
      id: 'req-ml-1',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q1',
            question: 'Explain details',
            header: 'q1',
            required: true,
            multiSelect: false,
            allowText: true,
            multilineText: true,
            options: [{ id: 'a', label: 'Alpha', description: '' }],
          },
        ],
      },
    };
    const req2: PermissionRequest = {
      id: 'req-ml-2',
      content: [],
      options: managedOnlyOptions,
      rawInput: {
        questions: [
          {
            id: 'q2',
            question: 'Second request',
            header: 'q2',
            required: true,
            multiSelect: false,
            allowText: true,
            options: [{ id: 'b', label: 'Beta', description: '' }],
          },
        ],
      },
    };
    const drafts: AskUserQuestionDraft[] = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderReq = (
      req: PermissionRequest,
      draft?: AskUserQuestionDraft,
    ) => {
      act(() =>
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <AskUserQuestion
                request={req}
                onConfirm={onConfirm}
                onError={onError}
                keyboardActive={false}
                initialDraft={draft}
                onDraftChange={(next) => drafts.push(next)}
              />
            </I18nProvider>
          </StrictMode>,
        ),
      );
    };

    renderReq(req1, { q1: { optionIds: [], text: 'line1\nline2' } });
    // Opening the restored draft uses a textarea and preserves the newline.
    act(() => optionButtons()[1]!.click());
    const textarea = container!.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea).not.toBeNull();
    expect(textarea.value).toBe('line1\nline2');
    // Shift+Enter does NOT submit the form.
    pressKey(textarea, 'Enter', { shiftKey: true, cancelable: true });
    expect(onConfirm).not.toHaveBeenCalled();

    // Editing preserves existing and new line breaks in onDraftChange.
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(textarea, 'line1\nline2\nline3');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(drafts.at(-1)).toEqual({
      q1: { optionIds: [], text: 'line1\nline2\nline3' },
    });

    // Rerendering the SAME mounted instance with a new request.id hydrates the new initialDraft
    // (exercises the reset useEffect path) and still uses textarea when the draft has a newline
    // even if multilineText is omitted.
    renderReq(req2, { q2: { optionIds: [], text: 'next1\nnext2' } });
    expect(optionButtons()[0]!.getAttribute('aria-checked')).toBe('false');
    expect(optionButtons()[1]!.textContent).toBe('next1\nnext2');
    act(() => optionButtons()[1]!.click());
    const textarea2 =
      container!.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textarea2).not.toBeNull();
    expect(textarea2.value).toBe('next1\nnext2');
    // Deleting the newline while editing must NOT unmount the textarea mid-edit.
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(textarea2, 'single-line-now');
      textarea2.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container!.querySelector('textarea')).toBe(textarea2);
    // Restore multi-line text and submit with bare Enter.
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(textarea2, 'next1\nnext2');
      textarea2.dispatchEvent(new Event('input', { bubbles: true }));
    });
    pressKey(textarea2, 'Enter', { cancelable: true });
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-ml-2',
      'submit',
      { '0': 'next1\nnext2' },
      [{ questionId: 'q2', value: 'next1\nnext2', text: 'next1\nnext2' }],
    );

    // Single-line daemon questions (no multilineText, no newline) keep <input>
    // and preserve Shift+Enter submission parity.
    onConfirm.mockClear();
    renderReq(
      {
        ...req2,
        id: 'req-single-line-shift-enter',
      },
      undefined,
    );
    act(() => optionButtons()[1]!.click());
    const singleInput = container!.querySelector<HTMLInputElement>('input')!;
    expect(singleInput).not.toBeNull();
    expect(container!.querySelector('textarea')).toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(singleInput, 'single line answer');
      singleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    pressKey(singleInput, 'Enter', { shiftKey: true, cancelable: true });
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-single-line-shift-enter',
      'submit',
      { '0': 'single line answer' },
      [
        {
          questionId: 'q2',
          value: 'single line answer',
          text: 'single line answer',
        },
      ],
    );
  });

  it('renders localized recommended badges, deduplicates legacy suffixes, and submits raw option labels', () => {
    const onConfirm = vi.fn().mockResolvedValue(true);
    const onError = vi.fn();
    const req: PermissionRequest = {
      id: 'req-recommended',
      sessionId: 'sess-1',
      toolCallId: 'tc-rec',
      toolName: 'ask_user_question',
      title: '选择数据库？',
      content: [],
      options: [
        { id: 'submit', label: 'Submit', kind: 'allow_once' },
        { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
      ],
      rawInput: {
        questions: [
          {
            question: '选择数据库？',
            header: '数据库',
            options: [
              {
                label: 'PostgreSQL (Recommended) ',
                description: '关系型数据库',
                recommended: true,
              },
              {
                label: '(Recommended)',
                description: '仅含旧标记',
                recommended: true,
              },
              {
                label: 'SQLite (Recommended)',
                description: '嵌入式数据库',
                recommended: 'no' as unknown as boolean,
              },
            ],
            multiSelect: false,
          },
        ],
      },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <StrictMode>
          <I18nProvider language="zh-CN">
            <AskUserQuestion
              request={req}
              onConfirm={onConfirm}
              onError={onError}
              keyboardActive={false}
            />
          </I18nProvider>
        </StrictMode>,
      ),
    );

    const badges = container.querySelectorAll(
      '[data-web-shell-recommended-badge]',
    );
    expect(badges).toHaveLength(2);
    expect(badges[0]!.textContent).toBe('推荐');
    expect(badges[1]!.textContent).toBe('推荐');
    const firstOption = optionButtons()[0]!;
    expect(firstOption.textContent).toContain('PostgreSQL');
    expect(firstOption.textContent).not.toContain('(Recommended)');
    // Marker-only label displays only the localized badge without repeating English text.
    const markerOnlyOption = optionButtons()[1]!;
    expect(markerOnlyOption.textContent).not.toContain('(Recommended)');
    expect(markerOnlyOption.textContent).toContain('推荐');
    // Non-boolean recommended must neither render a badge nor alter the label.
    const thirdOption = optionButtons()[2]!;
    expect(thirdOption.textContent).toContain('SQLite (Recommended)');

    // Submitting keeps the raw option label untouched.
    act(() => submitButton()!.click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'req-recommended',
      'submit',
      { '0': 'PostgreSQL (Recommended) ' },
    );
  });
});
