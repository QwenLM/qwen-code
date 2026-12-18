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
import type { WebShellLanguage } from '../i18n-language';
import {
  FollowupSuggestionList,
  type FollowupSuggestionListEntry,
} from './FollowupSuggestionList';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const originalMatchMedia = window.matchMedia;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mockPointer(coarse: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(pointer: coarse)' ? coarse : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function entries(...texts: string[]): FollowupSuggestionListEntry[] {
  return texts.map((text, index) => ({
    key: `k${index}`,
    text,
    prompt: `${text} prompt`,
    editorSource: `source-${index}`,
  }));
}

interface Props {
  items: readonly FollowupSuggestionListEntry[];
  source?: unknown;
  collapsible?: boolean;
  showSendControls?: boolean;
  disabled?: boolean;
  onSelect?: (label: string, edited?: string) => boolean;
  onParentClick?: () => void;
  language?: WebShellLanguage;
}

function mount(props: Props) {
  const state = {
    items: props.items,
    source: props.source ?? props.items,
    collapsible: props.collapsible ?? true,
    showSendControls: props.showSendControls ?? false,
    disabled: props.disabled ?? false,
    onSelect: props.onSelect ?? vi.fn(() => true),
    onParentClick: props.onParentClick ?? vi.fn(),
    language: props.language ?? 'en',
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const draw = () =>
    act(() => {
      root!.render(
        <I18nProvider language={state.language}>
          <div onClick={state.onParentClick}>
            <FollowupSuggestionList
              items={state.items}
              source={state.source}
              collapsible={state.collapsible}
              showSendControls={state.showSendControls}
              disabled={state.disabled}
              onSelect={state.onSelect}
            />
          </div>
        </I18nProvider>,
      );
    });
  draw();
  return {
    container,
    onSelect: state.onSelect,
    rerender(next: Partial<Props>) {
      if ('source' in next) state.source = next.source;
      if (next.items) state.items = next.items;
      if (next.collapsible !== undefined) state.collapsible = next.collapsible;
      if (next.showSendControls !== undefined)
        state.showSendControls = next.showSendControls;
      if (next.disabled !== undefined) state.disabled = next.disabled;
      if (next.onSelect) state.onSelect = next.onSelect;
      if (next.language) state.language = next.language;
      draw();
    },
  };
}

function chips(el: HTMLElement) {
  return Array.from(
    el.querySelectorAll<HTMLButtonElement>('[data-web-shell-followup-chip]'),
  );
}

function edits(el: HTMLElement) {
  return Array.from(
    el.querySelectorAll<HTMLButtonElement>('[data-web-shell-followup-edit]'),
  );
}

function expandButton(el: HTMLElement) {
  return el.querySelector<HTMLButtonElement>(
    '[data-web-shell-followup-expand]',
  )!;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
});

describe('FollowupSuggestionList touch collapse', () => {
  it('shows only the first row on coarse pointers and expands the rest on demand', () => {
    mockPointer(true);
    const onParentClick = vi.fn();
    const { container: el } = mount({
      items: entries('First', 'Second', 'Third'),
      onParentClick,
    });

    expect(chips(el).map((chip) => chip.textContent)).toEqual(['First']);
    expect(edits(el)).toHaveLength(0);
    const toggle = expandButton(el);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Show 2 more suggestions');
    expect(toggle.getAttribute('title')).toBe('Show 2 more suggestions');
    expect(toggle.className).toContain('pointer-coarse:size-[44px]');

    const mouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    toggle.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    const firstChip = chips(el)[0];
    act(() => toggle.click());
    expect(chips(el).map((chip) => chip.textContent)).toEqual([
      'First',
      'Second',
      'Third',
    ]);
    expect(edits(el)).toHaveLength(0);
    expect(chips(el)[0]).toBe(firstChip);
    expect(expandButton(el).getAttribute('aria-expanded')).toBe('true');
    expect(expandButton(el).getAttribute('aria-label')).toBe(
      'Show fewer suggestions',
    );

    act(() => expandButton(el).click());
    expect(chips(el).map((chip) => chip.textContent)).toEqual(['First']);
    expect(chips(el)[0]).toBe(firstChip);
    expect(expandButton(el).getAttribute('aria-expanded')).toBe('false');
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it('keeps an open details editor mounted when the pointer changes', () => {
    mockPointer(false);
    const view = mount({
      items: entries('First', 'Second'),
      collapsible: false,
      showSendControls: true,
    });
    expect(edits(view.container)).toHaveLength(2);
    act(() => edits(view.container)[1]!.click());
    const area = document.querySelector('textarea')!;
    expect(area.value).toBe('Second prompt');
    mockPointer(true);
    view.rerender({});
    expect(document.querySelector('textarea')).toBe(area);
  });

  it('keeps first-row selection without edit controls while collapsed', () => {
    mockPointer(true);
    const onSelect = vi.fn(() => true);
    const { container: el } = mount({
      items: entries('First', 'Second'),
      onSelect,
    });

    const chip = chips(el)[0]!;
    expect(edits(el)).toHaveLength(0);
    act(() => chip.click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('First');
  });

  it('keeps preview editing in send-control lists', () => {
    mockPointer(false);
    const onSelect = vi.fn(() => true);
    const { container: el } = mount({
      items: entries('First', 'Second'),
      collapsible: false,
      showSendControls: true,
      onSelect,
    });

    act(() => edits(el)[0]!.click());
    const area = document.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(area.value).toBe('First prompt');
    const send = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Send',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(area, 'Edited');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => send.click());
    expect(onSelect).toHaveBeenLastCalledWith('First', 'Edited');
  });

  it('keeps desktop lists fully expanded', () => {
    mockPointer(false);
    const { container: el } = mount({
      items: entries('First', 'Second', 'Third'),
    });
    expect(chips(el)).toHaveLength(3);
    expect(el.querySelector('[data-web-shell-followup-expand]')).toBeNull();
  });

  it('keeps single suggestions expanded on touch', () => {
    mockPointer(true);
    const { container: el } = mount({ items: entries('Only') });
    expect(chips(el)).toHaveLength(1);
    expect(el.querySelector('[data-web-shell-followup-expand]')).toBeNull();
  });

  it('keeps non-model lists expanded on touch', () => {
    mockPointer(true);
    const { container: el } = mount({
      items: entries('First', 'Second', 'Third'),
      collapsible: false,
    });
    expect(chips(el)).toHaveLength(3);
    expect(el.querySelector('[data-web-shell-followup-expand]')).toBeNull();
  });

  it('resets to collapsed when the suggestions source changes', () => {
    mockPointer(true);
    const items = entries('First', 'Second');
    const sourceA = ['source-a'];
    const sourceB = ['source-b'];
    const view = mount({ items, source: sourceA });
    const toggle = () => expandButton(view.container);
    act(() => toggle().click());
    expect(chips(view.container)).toHaveLength(2);

    view.rerender({ source: sourceA, items });
    expect(chips(view.container)).toHaveLength(2);

    view.rerender({ source: sourceB, items });
    expect(chips(view.container)).toHaveLength(1);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('disables expand and chips while the list is disabled', () => {
    mockPointer(true);
    const onSelect = vi.fn(() => true);
    const { container: el } = mount({
      items: entries('First', 'Second'),
      disabled: true,
      onSelect,
    });
    const toggle = expandButton(el);
    expect(toggle.disabled).toBe(true);
    act(() => toggle.click());
    expect(chips(el)).toHaveLength(1);
    expect(chips(el)[0]!.disabled).toBe(true);
    act(() => chips(el)[0]!.click());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('uses the singular English label for one remaining suggestion', () => {
    mockPointer(true);
    const { container: el } = mount({ items: entries('First', 'Second') });
    expect(expandButton(el).getAttribute('aria-label')).toBe(
      'Show 1 more suggestion',
    );
  });

  it.each([
    ['en', 'Show 2 more suggestions', 'Show fewer suggestions'],
    ['zh-CN', '展开其余 2 条建议', '收起建议'],
    ['zh-TW', '展開其餘 2 條建議', '收起建議'],
    ['ru', 'Показать ещё 2', 'Свернуть'],
    ['ar', 'إظهار 2 إضافية', 'إظهار أقل'],
  ] as const)(
    'localizes the expand control in %s',
    (language, expandLabel, collapseLabel) => {
      mockPointer(true);
      const view = mount({ items: entries('A', 'B', 'C'), language });
      const toggle = () => expandButton(view.container);
      expect(toggle().getAttribute('aria-label')).toBe(expandLabel);
      act(() => toggle().click());
      expect(toggle().getAttribute('aria-label')).toBe(collapseLabel);
    },
  );
});
