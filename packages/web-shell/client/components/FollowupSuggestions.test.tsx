/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import type { ReactNode } from 'react';
import { FollowupEditor } from './FollowupEditor';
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
  suggestions: readonly string[] | readonly { label: string; prompt: string }[];
  disabled?: boolean;
  onSelect?: (text: string, edited?: string) => boolean | void;
}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <FollowupSuggestions
          suggestions={props.suggestions}
          disabled={props.disabled}
          onSelect={props.onSelect ?? vi.fn()}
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
  it('renders nothing when the list is empty', () => {
    const el = renderSuggestions({ suggestions: [] });
    expect(el.querySelector('[data-web-shell-followup-chips]')).toBeNull();
  });

  it('renders clickable follow-up options with accessible label and prevents mousedown focus steal', () => {
    const onSelect = vi.fn();
    const el = renderSuggestions({
      suggestions: ['list unpaid policies', 'group by due date'],
      onSelect,
    });
    const group = el.querySelector('[data-web-shell-followup-chips]');
    expect(group?.getAttribute('aria-label')).toBe('You might also ask');

    const chips = el.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    expect(chips).toHaveLength(2);
    expect(chips[0]?.textContent).toBe('list unpaid policies');
    expect(chips[1]?.textContent).toBe('group by due date');

    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    chips[1]!.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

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

  it('disables both the suggestion and edit buttons when disabled is true', () => {
    const onSelect = vi.fn();
    const el = renderSuggestions({
      suggestions: ['list unpaid policies'],
      disabled: true,
      onSelect,
    });
    const chip = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    const edit = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-edit]',
    );
    expect(chip?.disabled).toBe(true);
    expect(edit?.disabled).toBe(true);
    act(() => chip!.click());
    act(() => edit!.click());
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('renders flush-left split rows with an attached edit trigger and semantic font sizing', () => {
    const el = renderSuggestions({
      suggestions: ['Show totals', 'Compare quarterly revenue'],
    });
    const rows = el.querySelectorAll('[data-web-shell-followup-row]');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.classList.contains('w-full')).toBe(true);
      const chip = row.querySelector<HTMLButtonElement>(
        '[data-web-shell-followup-chip]',
      )!;
      const edit = row.querySelector<HTMLButtonElement>(
        '[data-web-shell-followup-edit]',
      )!;
      expect(chip).not.toBeNull();
      expect(edit).not.toBeNull();
      expect(chip.classList.contains('flex-1')).toBe(true);
      expect(chip.classList.contains('text-sm')).toBe(true);
      expect(chip.className).not.toMatch(/text-\[\d+px\]/);
      expect(chip.className).toContain('pointer-coarse:min-h-[44px]');
      expect(edit.className).toContain('pointer-coarse:min-h-[44px]');
      expect(edit.className).toContain('pointer-coarse:w-[44px]');
      expect(edit.classList.contains('rounded-full')).toBe(false);
    }
  });

  it('supports label/prompt objects for direct selection and edited submission', async () => {
    const onSelect = vi.fn(() => true);
    const el = renderSuggestions({
      suggestions: [
        {
          label: 'PR #12: Resolve conflicts',
          prompt: 'Rebase PR #12 onto main and push.',
        },
      ],
      onSelect,
    });
    const chip = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    )!;
    const edit = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-edit]',
    )!;
    expect(chip.textContent).toBe('PR #12: Resolve conflicts');

    act(() => chip.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(
      'PR #12: Resolve conflicts',
    );
    await act(async () => {
      await Promise.resolve();
    });

    act(() => edit.click());
    const area = document.querySelector('textarea')!;
    expect(area.value).toBe('Rebase PR #12 onto main and push.');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(area, 'Rebase PR #12 and run tests.');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Send',
    )!;
    act(() => send.click());
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith(
      'PR #12: Resolve conflicts',
      'Rebase PR #12 and run tests.',
    );
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('keeps standalone FollowupEditor props backward-compatible', () => {
    const onSend = vi.fn(() => true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <FollowupEditor
            label="Show totals"
            prompt="Show totals by region"
            disabled={false}
            source="Show totals by region"
            onSend={onSend}
          />
        </I18nProvider>,
      );
    });
    const edit = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-edit]',
    )!;
    expect(edit.classList.contains('rounded-full')).toBe(true);
    expect(edit.className).toContain('pointer-coarse:size-[44px]');
    act(() => edit.click());
    const area = document.querySelector('textarea')!;
    expect(area.value).toBe('Show totals by region');
    const send = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Send',
    )!;
    act(() => send.click());
    expect(onSend).toHaveBeenCalledExactlyOnceWith('Show totals by region');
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

  it('shows only the suggestion and a trailing arrow that mirrors in RTL', () => {
    const el = renderSuggestions({ suggestions: ['Show totals'] });
    expect(el.textContent).toBe('Show totals');
    const chip = el.querySelector('[data-web-shell-followup-chip]')!;
    expect(chip.querySelectorAll('svg')).toHaveLength(1);
    const arrow = chip.querySelector('svg');
    expect(arrow).toBe(chip.lastElementChild);
    expect(arrow?.getAttribute('aria-hidden')).toBe('true');
    expect(arrow?.classList.contains('rtl:-scale-x-100')).toBe(true);
  });
});

describe('useFollowupTranscriptTail', () => {
  type TailResult = ReturnType<typeof useFollowupTranscriptTail>;
  let result: TailResult;
  const editor = {
    selectFollowupChip: vi.fn(() => true),
    focus: vi.fn(),
  };
  const editorRef = { current: editor as never };
  const commit = vi.fn();

  function Harness(props: {
    leadingTail?: ReactNode;
    suggestions?: readonly string[];
    hidden?: boolean;
    disabled?: boolean;
    unrelated?: number;
  }) {
    result = useFollowupTranscriptTail({
      leadingTail: props.leadingTail,
      leadingTailKey: 'lead',
      suggestions: props.suggestions,
      hidden: props.hidden,
      disabled: props.disabled,
      editorRef,
      onCommitFollowup: commit,
    });
    return <I18nProvider language="en">{result.tailContent}</I18nProvider>;
  }

  function mount(props: Parameters<typeof Harness>[0]) {
    editor.selectFollowupChip.mockClear();
    editor.focus.mockClear();
    commit.mockClear();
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

  it('forwards disabled to rendered follow-up buttons', () => {
    mount({ suggestions: ['A'], disabled: true });
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    )!;
    expect(chip.disabled).toBe(true);
    act(() => chip.click());
    expect(editor.selectFollowupChip).not.toHaveBeenCalled();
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
    editor.selectFollowupChip.mockReturnValueOnce(false);
    mount({ suggestions: ['A'] });
    const chip = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    )!;
    chip.focus();
    act(() => chip.click());
    expect(editor.selectFollowupChip).toHaveBeenCalledWith('A', commit);
    expect(editor.focus).not.toHaveBeenCalled();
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
});
