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
  suggestions: readonly string[];
  disabled?: boolean;
  onSelect?: (text: string) => void;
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
    expect(group?.getAttribute('aria-labelledby')).toBeTruthy();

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

  it('disables all buttons when disabled is true', () => {
    const onSelect = vi.fn();
    const el = renderSuggestions({
      suggestions: ['list unpaid policies'],
      disabled: true,
      onSelect,
    });
    const chip = el.querySelector<HTMLButtonElement>(
      '[data-web-shell-followup-chip]',
    );
    expect(chip?.disabled).toBe(true);
    act(() => chip!.click());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('labels the group by its visible heading without a duplicate aria-label', () => {
    const el = renderSuggestions({ suggestions: ['Show totals'] });
    const group = el.querySelector('[data-web-shell-followup-chips]')!;
    expect(group.getAttribute('aria-label')).toBeNull();
    const headingId = group.getAttribute('aria-labelledby')!;
    expect(el.querySelector(`[id="${headingId}"]`)?.textContent).toBe(
      'You might also ask',
    );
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

  it('keeps directional icons readable in RTL and sized above Button defaults', () => {
    const el = renderSuggestions({ suggestions: ['Show totals'] });
    const chip = el.querySelector('[data-web-shell-followup-chip]')!;
    const icons = chip.querySelectorAll('svg');
    expect(icons).toHaveLength(2);
    for (const icon of icons) {
      expect(icon.getAttribute('class')).toContain('size-3.5');
      expect(icon.getAttribute('class')).toContain('rtl:-scale-x-100');
    }
    expect(chip.getAttribute('class')).toContain('dark:hover:bg-accent/65');
  });
});

describe('useFollowupTranscriptTail', () => {
  type TailResult = ReturnType<typeof useFollowupTranscriptTail>;
  let result: TailResult;
  const editor = {
    selectFollowupChip: vi.fn(),
    focus: vi.fn(),
  };
  const editorRef = { current: editor as never };

  function Harness(props: {
    leadingTail?: ReactNode;
    suggestions?: readonly string[];
    hidden?: boolean;
    unrelated?: number;
  }) {
    result = useFollowupTranscriptTail({
      leadingTail: props.leadingTail,
      leadingTailKey: 'lead',
      suggestions: props.suggestions,
      hidden: props.hidden,
      editorRef,
      onCommitFollowup: commit,
    });
    return <I18nProvider language="en">{result.tailContent}</I18nProvider>;
  }
  const commit = vi.fn();

  function mount(props: Parameters<typeof Harness>[0]) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<Harness {...props} />));
    return (next: Parameters<typeof Harness>[0]) =>
      act(() => root!.render(<Harness {...next} />));
  }

  it('derives tailKey from which tail widgets are mounted', () => {
    const lead = <div data-lead />;
    const rerender = mount({ leadingTail: lead });
    expect(result.tailKey).toBe('lead');
    rerender({ leadingTail: lead, suggestions: ['A'] });
    expect(result.tailKey).toBe('lead:followup-suggestions');
    rerender({ suggestions: ['A'] });
    expect(result.tailKey).toBe('followup-suggestions');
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
});
