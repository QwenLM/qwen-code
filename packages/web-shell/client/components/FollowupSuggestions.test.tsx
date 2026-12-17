/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import type { EditorHandle } from '../hooks/useComposerCore';
import { followupListMessages } from './followup-list-messages';
import type { ReactNode, RefObject } from 'react';
import {
  FollowupSuggestions,
  useFollowupTranscriptTail,
} from './FollowupSuggestions';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function renderSuggestions(props: {
  suggestions: readonly (string | { label: string; prompt: string })[];
  disabled?: boolean;
  language?: WebShellLanguage;
  onSelect?: (text: string, edited?: string) => boolean | void;
  editorRef?: RefObject<EditorHandle | null>;
  onCommitFollowup?: () => void;
  expand?: () => void;
}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={props.language ?? 'en'}>
        <FollowupSuggestions
          suggestions={props.suggestions}
          disabled={props.disabled}
          onSelect={props.onSelect ?? vi.fn()}
          editorRef={props.editorRef}
          expand={props.expand}
          onCommitFollowup={props.onCommitFollowup ?? vi.fn()}
        />
      </I18nProvider>,
    );
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('FollowupSuggestions', () => {
  it.each([
    ['en', 'Send now'],
    ['zh-CN', '立即发送'],
    ['zh-TW', '立即傳送'],
    ['ru', 'Отправить сейчас'],
    ['ar', 'إرسال الآن'],
  ] as const)(
    'uses localized rendered actions and notices in %s',
    (language, label) => {
      const labels = followupListMessages[language];
      let draft = '';
      let shellMode = false;
      const editorRef = {
        current: {
          getText: vi.fn(() => draft),
          isShellMode: vi.fn(() => shellMode),
          insertText: vi.fn(),
          focus: vi.fn(),
        } as never,
      };
      const el = renderSuggestions({
        suggestions: ['A'],
        language,
        editorRef,
        onCommitFollowup: vi.fn(),
      });
      const buttons = Array.from(el.querySelectorAll('button'));
      const sendIcon = el.querySelector('[data-web-shell-followup-chip] svg');
      expect(sendIcon?.getAttribute('aria-hidden')).toBe('true');
      expect(sendIcon?.classList.contains('rtl:-scale-x-100')).toBe(true);
      expect(el.querySelector('[role=status]')?.textContent).toBe('');
      expect(
        el
          .querySelector('[data-web-shell-followup-chip]')
          ?.getAttribute('aria-label'),
      ).toBe(`${label}: A`);
      expect(
        el
          .querySelector('[data-web-shell-followup-fill]')
          ?.getAttribute('aria-label'),
      ).toBe(`${labels.fill}: A`);
      const dismiss = buttons.find(
        (button) => button.getAttribute('aria-label') === labels.dismiss,
      );
      expect(dismiss?.getAttribute('title')).toBe(labels.dismiss);
      const fullToggle = buttons.find(
        (button) => button.textContent === labels.full,
      )!;
      expect(fullToggle).toBeTruthy();
      act(() => fullToggle.click());
      expect(fullToggle.textContent).toBe(labels.brief);
      expect(fullToggle.hasAttribute('aria-pressed')).toBe(false);

      draft = ' ';
      act(() =>
        el
          .querySelector<HTMLButtonElement>('[data-web-shell-followup-fill]')!
          .click(),
      );
      expect(el.querySelector('[role=status]')?.textContent).toBe(labels.kept);
      draft = '';
      shellMode = true;
      act(() =>
        el
          .querySelector<HTMLButtonElement>('[data-web-shell-followup-fill]')!
          .click(),
      );
      expect(el.querySelector('[role=status]')?.textContent).toBe(labels.shell);
      for (const message of Object.values(labels)) {
        expect(message.trim()).not.toBe('');
        if (language !== 'en')
          expect(Object.values(followupListMessages.en)).not.toContain(message);
      }
    },
  );

  it('renders nothing when the list is empty', () => {
    const el = renderSuggestions({ suggestions: [] });
    expect(el.querySelector('[data-web-shell-followup-chips]')).toBeNull();
  });

  it('renders clickable follow-up options with accessible label and prevents mousedown focus steal', () => {
    const onSelect = vi.fn();
    const el = renderSuggestions({
      suggestions: ['list unpaid policies', 'group by due date'],
      onSelect,
      editorRef: { current: null },
    });
    const group = el.querySelector('[data-web-shell-followup-chips]');
    expect(group?.getAttribute('aria-label')).toBe('You might also ask');

    const chips = el.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    expect(chips).toHaveLength(2);
    expect(chips[0]?.textContent).toBe('list unpaid policies');
    expect(chips[1]?.textContent).toBe('group by due date');

    for (const control of [
      chips[1]!,
      el.querySelector<HTMLButtonElement>('[data-web-shell-followup-fill]')!,
      el.querySelector<HTMLButtonElement>('button[aria-expanded]')!,
      Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'Show full text',
      )!,
    ]) {
      const mouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      control.dispatchEvent(mouseDown);
      expect(mouseDown.defaultPrevented).toBe(true);
    }

    act(() => chips[1]!.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('group by due date');
  });

  it('deduplicates same-tick double clicks and stops click propagation', () => {
    const onSelect = vi.fn();
    const parentClick = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <div onClick={parentClick}>
            <FollowupSuggestions
              suggestions={['Show totals']}
              onSelect={onSelect}
              editorRef={{ current: null }}
              onCommitFollowup={vi.fn()}
            />
          </div>
        </I18nProvider>,
      );
    });
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    act(() => {
      chip!.click();
      chip!.click();
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('Show totals');
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('disables all buttons when disabled is true', () => {
    const onSelect = vi.fn();
    const el = renderSuggestions({
      suggestions: ['list unpaid policies'],
      disabled: true,
      onSelect,
      editorRef: { current: null },
    });
    const chip = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    expect(chip?.disabled).toBe(true);
    act(() => chip!.click());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('toggles full suggestion text and preview state', () => {
    const el = renderSuggestions({
      suggestions: ['A long suggestion'],
      editorRef: { current: null },
    });
    const toggle = Array.from(
      el.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Show full text')!;
    expect(toggle.hasAttribute('aria-pressed')).toBe(false);
    expect(toggle.textContent).toBe('Show full text');
    act(() => toggle.click());
    expect(toggle.hasAttribute('aria-pressed')).toBe(false);
    expect(toggle.textContent).toBe('Show previews');
    act(() => toggle.click());
    expect(toggle.hasAttribute('aria-pressed')).toBe(false);
    expect(toggle.textContent).toBe('Show full text');
  });

  it('links the disclosure toggle to the controlled list region', () => {
    const el = renderSuggestions({
      suggestions: ['Show totals'],
      editorRef: { current: null },
    });
    const toggle = el.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    const listId = toggle.getAttribute('aria-controls');
    expect(listId).toBeTruthy();
    const list = document.getElementById(listId!);
    expect(list?.tagName).toBe('UL');
    expect(list?.getAttribute('role')).toBe('list');
    expect(list?.querySelectorAll('li')).toHaveLength(1);
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(listId!)).toBe(list);
    expect(list?.querySelectorAll('li')).toHaveLength(0);
  });

  it('drops empty and duplicate-normalized suggestions', () => {
    const el = renderSuggestions({
      suggestions: ['Show totals', 'Show   totals', '   ', 'Compare costs'],
    });
    const chips = el.querySelectorAll('[data-web-shell-followup-chip]');
    expect(Array.from(chips).map((chip) => chip.textContent)).toEqual([
      'Show totals',
      'Compare costs',
    ]);
  });

  it('allows a retry after the same-tick latch releases', async () => {
    const onSelect = vi.fn();
    const el = renderSuggestions({ suggestions: ['Show totals'], onSelect });
    const chip = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    )!;
    act(() => chip.click());
    await act(async () => {
      await Promise.resolve();
    });
    act(() => chip.click());
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it('distinguishes the edit action from the send action', () => {
    const el = renderSuggestions({
      suggestions: ['Show totals'],
      editorRef: { current: null },
    });
    expect(
      el
        .querySelector('[data-web-shell-followup-fill]')
        ?.getAttribute('aria-label'),
    ).toBe('Edit in composer: Show totals');
    expect(
      el
        .querySelector('[data-web-shell-followup-chip]')
        ?.getAttribute('aria-label'),
    ).toBe('Send now: Show totals');
  });

  it('shows short labels while filling the full prompt for object suggestions', async () => {
    let draft = '';
    const onSelect = vi.fn(() => true);
    const editorRef = {
      current: {
        getText: vi.fn(() => draft),
        isShellMode: vi.fn(() => false),
        insertText: vi.fn((text: string) => {
          draft = text;
        }),
        focus: vi.fn(),
      } as never,
    };
    const el = renderSuggestions({
      suggestions: [{ label: 'Short label', prompt: 'Full prompt' }],
      editorRef,
      onSelect,
    });
    expect(
      el.querySelector('[data-web-shell-followup-fill]')?.textContent,
    ).toBe('Short label');
    expect(
      el
        .querySelector('[data-web-shell-followup-edit]')
        ?.getAttribute('aria-label'),
    ).toBe('Preview and edit suggestion: Short label');
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-web-shell-followup-chip]',
      )!.click();
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(
      'Short label',
      'Full prompt',
    );
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-web-shell-followup-fill]',
      )!.click();
    });
    expect(editorRef.current.insertText).toHaveBeenCalledExactlyOnceWith(
      'Full prompt',
    );
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe('useFollowupTranscriptTail', () => {
  type TailResult = ReturnType<typeof useFollowupTranscriptTail>;
  let result: TailResult;
  let draft = '';
  let shellMode = false;
  let normalizeLineBreaks = false;
  const editor = {
    getText: vi.fn(() => draft),
    isShellMode: vi.fn(() => shellMode),
    insertText: vi.fn((text: string) => {
      draft = normalizeLineBreaks ? text.replace(/\r\n?/g, '\n') : text;
    }),
    selectFollowupChip: vi.fn(() => true),
    focus: vi.fn(),
  };
  const editorRef = { current: editor as never };
  const commit = vi.fn();
  const setDraft = (text: string) => {
    draft = text;
  };
  const setShellMode = (value: boolean) => {
    shellMode = value;
  };

  function Harness(props: {
    leadingTail?: ReactNode;
    suggestions?: readonly string[];
    hidden?: boolean;
    disabled?: boolean;
    unrelated?: number;
    expand?: () => void;
  }) {
    result = useFollowupTranscriptTail({
      leadingTail: props.leadingTail,
      leadingTailKey: 'lead',
      suggestions: props.suggestions,
      hidden: props.hidden,
      disabled: props.disabled,
      editorRef,
      expand: props.expand,
      onCommitFollowup: commit,
    });
    return <I18nProvider language="en">{result.tailContent}</I18nProvider>;
  }

  function mount(props: Parameters<typeof Harness>[0]) {
    draft = '';
    shellMode = false;
    normalizeLineBreaks = false;
    editor.getText.mockClear();
    editor.isShellMode.mockClear();
    editor.insertText.mockReset();
    editor.insertText.mockImplementation((text: string) => {
      draft = normalizeLineBreaks ? text.replace(/\r\n?/g, '\n') : text;
    });
    editor.selectFollowupChip.mockReset().mockReturnValue(true);
    editor.focus.mockClear();
    commit.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<Harness {...props} />));
    return (next: Parameters<typeof Harness>[0]) =>
      act(() => root!.render(<Harness {...next} />));
  }

  const chipText = () =>
    container!.querySelector('[data-web-shell-followup-chip]')?.textContent;

  it('keeps tailKey stable and renders leadingTail alone and alongside suggestions', () => {
    const lead = <div data-lead="v1" />;
    const rerender = mount({ leadingTail: lead });
    expect(result.tailKey).toBe('lead');
    expect(container!.querySelector('[data-lead="v1"]')).not.toBeNull();
    expect(chipText()).toBeUndefined();

    rerender({ leadingTail: lead, suggestions: ['A'] });
    expect(result.tailKey).toBe('lead');
    expect(container!.querySelector('[data-lead="v1"]')).not.toBeNull();
    expect(chipText()).toBe('A');

    rerender({ leadingTail: <div data-lead="v2" />, suggestions: ['B'] });
    expect(container!.querySelector('[data-lead="v2"]')).not.toBeNull();
    expect(container!.querySelector('[data-lead="v1"]')).toBeNull();
    expect(chipText()).toBe('B');
  });

  it('renders nothing when hidden or empty', () => {
    const rerender = mount({ suggestions: ['A'], hidden: true });
    expect(result.tailContent).toBeUndefined();
    rerender({ suggestions: [] });
    expect(result.tailContent).toBeUndefined();
  });

  it('keeps tailContent referentially stable across unrelated re-renders', () => {
    const suggestions = ['A', 'B'];
    const rerender = mount({ suggestions });
    const first = result.tailContent;
    rerender({ suggestions, unrelated: 1 });
    expect(result.tailContent).toBe(first);
  });

  const button = (selector: string) =>
    container!.querySelector<HTMLButtonElement>(selector)!;

  it('fills once without sending and consumes only a successful insertion', () => {
    mount({ suggestions: ['A', 'B'] });
    const fill = button('[data-web-shell-followup-fill]');
    editor.insertText.mockImplementationOnce(() => {});
    act(() => fill.click());
    expect(editor.insertText).toHaveBeenCalledExactlyOnceWith('A');
    expect(commit).not.toHaveBeenCalled();
    expect(editor.selectFollowupChip).not.toHaveBeenCalled();
    editor.insertText.mockClear();
    act(() => {
      fill.click();
      fill.click();
    });
    expect(editor.insertText).toHaveBeenCalledExactlyOnceWith('A');
    expect(editor.selectFollowupChip).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
  });

  it('consumes a suggestion whose interior line breaks the editor normalizes', () => {
    const suggestion = 'First line\r\nSecond line';
    mount({ suggestions: [suggestion] });
    normalizeLineBreaks = true;
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(editor.insertText).toHaveBeenCalledExactlyOnceWith(suggestion);
    expect(editor.getText()).toBe('First line\nSecond line');
    expect(commit).toHaveBeenCalledOnce();
    expect(container!.querySelector('[role=status]')?.textContent).toBe('');
  });

  it('releases the fill latch when the host keeps the list mounted', async () => {
    mount({ suggestions: ['A', 'B'] });
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(commit).toHaveBeenCalledOnce();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(editor.insertText).toHaveBeenCalledOnce();
    expect(button('[role=status]').textContent).toContain('Draft kept');
    expect(commit).toHaveBeenCalledOnce();
  });

  it('expands a collapsed composer only when a fill is eligible', () => {
    const expand = vi.fn();
    mount({ suggestions: ['A'], expand });
    setDraft('existing');
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(expand).not.toHaveBeenCalled();
    setDraft('');
    setShellMode(true);
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(expand).not.toHaveBeenCalled();
    setShellMode(false);
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(expand).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });

  it('clears the status notice after an accepted send', () => {
    mount({ suggestions: ['A'] });
    setDraft('existing');
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(button('[role=status]').textContent).toContain('Draft kept');
    act(() => button('[data-web-shell-followup-chip]').click());
    expect(container!.querySelector('[role=status]')?.textContent).toBe('');
  });

  it('keeps whitespace and shell input intact and leaves explicit send available', () => {
    mount({ suggestions: ['A', 'B'] });
    setDraft(' ');
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(button('[role=status]').textContent).toContain('Draft kept');
    expect(editor.insertText).not.toHaveBeenCalled();
    setDraft('');
    setShellMode(true);
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(button('[role=status]').textContent).toContain('shell mode');
    expect(editor.insertText).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    act(() => button('[data-web-shell-followup-chip]').click());
    expect(editor.selectFollowupChip).toHaveBeenCalledWith('A', commit);
  });

  it('clears the status notice on fold and reopen and reflects the next action', () => {
    mount({ suggestions: ['A'] });
    setDraft('existing draft');
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(button('[role=status]').textContent).toContain('Draft kept');
    act(() => button('[aria-expanded]').click());
    expect(container!.querySelector('[role=status]')).toBeNull();
    act(() => button('[aria-expanded]').click());
    expect(container!.querySelector('[role=status]')?.textContent).toBe('');
    setDraft('');
    setShellMode(true);
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(button('[role=status]').textContent).toContain('shell mode');
    setShellMode(false);
    act(() => button('[data-web-shell-followup-fill]').click());
    expect(container!.querySelector('[role=status]')?.textContent).toBe('');
    expect(commit).toHaveBeenCalledOnce();
  });

  it('resets disclosure on new content and returns keyboard focus on dismiss', () => {
    const rerender = mount({ suggestions: ['A', 'B'] });
    act(() => button('[aria-expanded]').click());
    expect(chipText()).toBeUndefined();
    rerender({ suggestions: ['C', 'D'] });
    expect(chipText()).toBe('C');
    const dismiss = button('[aria-label="Dismiss all"]');
    dismiss.focus();
    act(() => dismiss.click());
    expect(commit).toHaveBeenCalledOnce();
    expect(editor.focus).toHaveBeenCalledOnce();
    expect(editor.selectFollowupChip).not.toHaveBeenCalled();
  });

  it('forwards disabled to rendered follow-up buttons', () => {
    mount({ suggestions: ['A'], disabled: true });
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    )!;
    expect(chip.disabled).toBe(true);
    const controls = Array.from(container!.querySelectorAll('button'));
    expect(controls).toHaveLength(6);
    expect(controls.every((control) => control.disabled)).toBe(true);
    act(() => controls.forEach((control) => control.click()));
    expect(editor.insertText).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(editor.selectFollowupChip).not.toHaveBeenCalled();
  });

  it('guards rapid sends across rows but permits a later retry', async () => {
    mount({ suggestions: ['A', 'B'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      const send = button('[data-web-shell-followup-chip]');
      await act(async () => send.click());
      clock.mockReturnValue(1200);
      await act(async () =>
        button('li:last-child [data-web-shell-followup-chip]').click(),
      );
      expect(editor.selectFollowupChip).toHaveBeenCalledExactlyOnceWith(
        'A',
        commit,
      );
      clock.mockReturnValue(1600);
      await act(async () => send.click());
      expect(editor.selectFollowupChip).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('does not refocus the composer on an unfocused pointer click', () => {
    mount({ suggestions: ['A'] });
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    )!;
    act(() => chip.click());
    expect(editor.selectFollowupChip).toHaveBeenCalledWith('A', commit);
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it('returns focus when another chip held focus before a pointer click', () => {
    mount({ suggestions: ['A', 'B'] });
    const chips = container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    chips[0]!.focus();
    act(() => chips[1]!.click());
    expect(editor.selectFollowupChip).toHaveBeenCalledWith('B', commit);
    expect(editor.focus).toHaveBeenCalledOnce();
  });

  it('returns focus on dismiss when another list control held focus', () => {
    mount({ suggestions: ['A'] });
    button('[data-web-shell-followup-fill]').focus();
    act(() => button('[aria-label="Dismiss all"]').click());
    expect(commit).toHaveBeenCalledOnce();
    expect(editor.focus).toHaveBeenCalledOnce();
  });

  it('does not refocus on dismiss when focus is outside the list', () => {
    mount({ suggestions: ['A'] });
    act(() => button('[aria-label="Dismiss all"]').click());
    expect(commit).toHaveBeenCalledOnce();
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it('submits through the editor and restores keyboard focus to it', () => {
    mount({ suggestions: ['A'] });
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    )!;
    chip.focus();
    act(() => chip.click());
    expect(editor.selectFollowupChip).toHaveBeenCalledWith('A', commit);
    expect(editor.focus).toHaveBeenCalledOnce();
  });

  it('does not refocus the editor when keyboard activation is refused by submit guards', () => {
    mount({ suggestions: ['A'] });
    editor.selectFollowupChip.mockReturnValueOnce(false);
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    )!;
    chip.focus();
    act(() => chip.click());
    expect(editor.selectFollowupChip).toHaveBeenCalledWith('A', commit);
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it('does not throttle or refocus after a refused send so an immediate retry is allowed', async () => {
    mount({ suggestions: ['A'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      editor.selectFollowupChip.mockReturnValueOnce(false);
      const chip = container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-followup-chip]',
      )!;
      chip.focus();
      await act(async () => chip.click());
      expect(editor.selectFollowupChip).toHaveBeenCalledTimes(1);
      expect(editor.focus).not.toHaveBeenCalled();
      await act(async () => chip.click());
      expect(editor.selectFollowupChip).toHaveBeenCalledTimes(2);
      expect(editor.focus).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it('edits the full prompt separately, rejects blank input and retries a guarded send', async () => {
    const prompt = 'First line\n' + 'Long detail '.repeat(50);
    const suggestions = [prompt, 'B'];
    const rerender = mount({ suggestions });
    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-edit]',
    )!;
    expect(trigger.closest('button button')).toBeNull();
    act(() => trigger.click());
    const area = document.querySelector('textarea')!;
    expect(area.value).toBe(prompt);
    const send = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Send',
    )!;
    const type = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(area, value);
        area.dispatchEvent(new Event('input', { bubbles: true }));
      });
    type('  \n ');
    expect(send.disabled).toBe(true);
    act(() => send.click());
    expect(editor.selectFollowupChip).not.toHaveBeenCalled();
    type('改写\n第二行');
    rerender({ suggestions, unrelated: 1 });
    editor.selectFollowupChip.mockReturnValueOnce(false);
    await act(async () => send.click());
    rerender({ suggestions, disabled: true });
    expect(send.disabled).toBe(true);
    expect(area.readOnly).toBe(true);
    rerender({ suggestions });
    expect(area.isConnected).toBe(true);
    expect(area.value).toBe('改写\n第二行');
    expect(commit).not.toHaveBeenCalled();
    act(() => {
      send.click();
      send.click();
    });
    expect(editor.selectFollowupChip).toHaveBeenCalledTimes(2);
    expect(editor.selectFollowupChip).toHaveBeenLastCalledWith(
      '改写\n第二行',
      commit,
    );
    expect(area.isConnected).toBe(false);
  });

  it('discards an edit on replacement even for identical text or removal', () => {
    const suggestions = ['A', 'B'];
    const rerender = mount({ suggestions });
    for (const next of [
      { suggestions: [...suggestions] },
      { suggestions, hidden: true },
    ]) {
      rerender({ suggestions });
      act(() =>
        container!
          .querySelector<HTMLButtonElement>('[data-web-shell-followup-edit]')!
          .click(),
      );
      expect(document.querySelector('textarea')).not.toBeNull();
      rerender(next);
      expect(document.querySelector('textarea')).toBeNull();
    }
    expect(editor.selectFollowupChip).not.toHaveBeenCalled();
  });

  it('updates tailContent when only leadingTail or only suggestions changes', () => {
    const leadV1 = <div data-lead="v1" />;
    const leadV2 = <div data-lead="v2" />;
    const suggestionsV1 = ['A'];
    const suggestionsV2 = ['B'];
    const rerender = mount({
      leadingTail: leadV1,
      suggestions: suggestionsV1,
    });
    expect(container!.querySelector('[data-lead="v1"]')).not.toBeNull();
    expect(chipText()).toBe('A');

    // Change only suggestions while holding leadingTail reference fixed.
    rerender({ leadingTail: leadV1, suggestions: suggestionsV2 });
    expect(container!.querySelector('[data-lead="v1"]')).not.toBeNull();
    expect(chipText()).toBe('B');

    // Change only leadingTail while holding suggestions reference fixed.
    rerender({ leadingTail: leadV2, suggestions: suggestionsV2 });
    expect(container!.querySelector('[data-lead="v2"]')).not.toBeNull();
    expect(chipText()).toBe('B');
  });

  it('keeps leading-tail tailContent referentially stable when disabled flips without suggestions', () => {
    const lead = <div data-lead="stable" />;
    const rerender = mount({
      leadingTail: lead,
      suggestions: [],
      disabled: false,
    });
    const first = result.tailContent;
    rerender({ leadingTail: lead, suggestions: [], disabled: true });
    expect(result.tailContent).toBe(first);
  });

  it('keeps single-click selection for callers without an editor', () => {
    const onSelect = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <FollowupSuggestions
            suggestions={['PR #1: Fix']}
            onSelect={onSelect}
          />
        </I18nProvider>,
      );
    });
    const chips = container.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toBe('PR #1: Fix');
    expect(
      container.querySelector('[data-web-shell-followup-fill]'),
    ).toBeNull();
    const icon = chips[0]!.querySelector('svg');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(icon?.classList.contains('rtl:-scale-x-100')).toBe(true);
    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    chips[0]!.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);
    act(() => chips[0]!.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('PR #1: Fix');
  });
});
