/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { SCHEDULED_TASK_RUN_TIME_SUFFIX } from '../components/sidebar/scheduled-task-session-groups';
import { SessionTitle } from './SessionRow';

function title(label: string, desktop = true) {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    <SessionTitle desktop={desktop} label={label} snippet="match" />,
  );
  return host.querySelector('[data-web-shell-session-title]')!
    .firstElementChild!;
}

it.each([
  ' · 桌面端',
  ' · 移动端',
  ' · تجربة',
  ' · 12-30 09:05',
  ' · v2.1',
  ' · feat/sidebar',
  ' · customer-acme',
  ' #23104',
  ' S4.6',
])('keeps %s separate without rewriting the label or snippet', (suffix) => {
  const prefix = '修复工作区切换后会话列表丢失的问题';
  const inner = title(prefix + suffix);
  expect(inner.getAttribute('dir')).toBe('auto');
  expect(inner.hasAttribute('data-title-suffix')).toBe(true);
  expect(inner.textContent).toBe(prefix + suffix);
  expect(inner.firstElementChild?.textContent).toBe(prefix);
  expect(inner.lastElementChild?.textContent).toBe(suffix);
  const token = inner.querySelector('bdi')!;
  expect(token.textContent).toBe(suffix.replace(/^ (?:· )?/, ''));
  expect(token.dir).toBe(suffix.includes('·') ? 'auto' : 'ltr');
  expect(inner.nextElementSibling?.textContent).toBe('match');
});

it('shares the scheduled run timestamp grammar with sidebar grouping', () => {
  const stamp = SCHEDULED_TASK_RUN_TIME_SUFFIX.exec(
    'Nightly dependency audit · 12-30 09:05',
  );
  expect(stamp?.[1]).toBe('12-30 09:05');
  const prefix = 'Nightly dependency audit';
  const inner = title(`${prefix}${stamp![0]}`);
  expect(inner.textContent).toBe(`${prefix}${stamp![0]}`);
  expect(inner.firstElementChild?.textContent).toBe(prefix);
  expect(inner.lastElementChild?.textContent).toBe(stamp![0]);
  expect(inner.querySelector('bdi')?.textContent).toBe(stamp![1]);
});

it.each([
  '短标题',
  '请检查切换工作区后为什么找不到之前的会话',
  '文档 · 这是一段不能作为标签的自然语言',
  '文档 · 短句 仍然完整',
  '修复 #23104 后续',
  'CSS4.6',
  'S4.6',
  ' · 桌面端',
  ' · v2.1',
  'Customer · abcdefghijklmnopqrstuvwxy',
  '修复工作区切换后会话列表丢失的问题 · 桌面端\n',
  'Fix #23104\n',
])('leaves %s intact for end truncation', (label) => {
  const inner = title(label);
  expect(inner.getAttribute('dir')).toBe('auto');
  expect(inner.textContent).toBe(label);
  expect(inner.childElementCount).toBe(0);
});

it('copies split title selections and title-to-snippet selections without flex breaks', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const selection = document.getSelection()!;
  try {
    act(() => {
      root.render(
        <SessionTitle desktop label="Fix list #23104" snippet="match" />,
      );
    });
    const outer = host.querySelector('[data-web-shell-session-title]')!;
    const inner = host.querySelector('[data-desktop-title]')!;
    const snippet = inner.nextElementSibling!;
    const range = document.createRange();
    range.selectNodeContents(inner);
    range.setStart(inner.firstChild!.firstChild!, 4);
    selection.addRange(range);
    const setData = vi.fn();
    const copy = () => {
      const event = new Event('copy', { bubbles: true, cancelable: true });
      Object.assign(event, { clipboardData: { setData } });
      // Browser copy targets the selection-start text element, not the
      // focusable row; let the event bubble from the prefix span.
      inner.querySelector('span')!.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(copy()).toBe(true);
    expect(setData).toHaveBeenLastCalledWith('text/plain', 'list #23104');

    range.setEnd(snippet.firstChild!, snippet.textContent!.length);
    expect(copy()).toBe(true);
    expect(setData).toHaveBeenLastCalledWith(
      'text/plain',
      'list #23104\nmatch',
    );

    const snippetOnly = document.createRange();
    snippetOnly.selectNodeContents(snippet);
    selection.removeAllRanges();
    selection.addRange(snippetOnly);
    expect(copy()).toBe(true);
    expect(setData).toHaveBeenLastCalledWith('text/plain', 'match');

    const titleEnd = inner.querySelector('bdi')!.firstChild!;
    const boundaryFromTitleEnd = document.createRange();
    boundaryFromTitleEnd.setStart(titleEnd, titleEnd.textContent!.length);
    boundaryFromTitleEnd.setEnd(snippet.firstChild!, 3);
    selection.removeAllRanges();
    selection.addRange(boundaryFromTitleEnd);
    expect(copy()).toBe(true);
    expect(setData).toHaveBeenLastCalledWith('text/plain', 'mat');

    const extra = document.createElement('span');
    extra.textContent = 'outside';
    host.append(extra);
    const outsideRange = document.createRange();
    outsideRange.setStart(inner.firstChild!.firstChild!, 4);
    outsideRange.setEnd(extra.firstChild!, 3);
    selection.removeAllRanges();
    selection.addRange(outsideRange);
    expect(copy()).toBe(false);

    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(copy()).toBe(false);

    expect(outer.textContent).toContain('Fix list #23104');
    expect(setData).toHaveBeenCalledTimes(4);
  } finally {
    selection.removeAllRanges();
    act(() => root.unmount());
    host.remove();
  }
});

it('keeps non-desktop labels in a single text node', () => {
  const inner = title('标题 · 桌面端', false);
  expect(inner.hasAttribute('data-desktop-title')).toBe(false);
  expect(inner.hasAttribute('dir')).toBe(false);
  expect(inner.childElementCount).toBe(0);
});

it('reads the shadow-root selection when the document selection is collapsed', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const shadowRoot = host.attachShadow({ mode: 'open' });
  const mount = document.createElement('div');
  shadowRoot.append(mount);
  const root = createRoot(mount);
  const docSelection = vi.spyOn(document, 'getSelection').mockReturnValue({
    rangeCount: 0,
    isCollapsed: true,
  } as unknown as Selection);
  try {
    act(() => {
      root.render(
        <SessionTitle desktop label="Fix list #23104" snippet="match" />,
      );
    });
    const title = shadowRoot.querySelector('[data-desktop-title]')!;
    const range = document.createRange();
    range.selectNodeContents(title);
    Object.defineProperty(shadowRoot, 'getSelection', {
      value: () => ({
        rangeCount: 1,
        isCollapsed: false,
        getRangeAt: () => range,
      }),
      configurable: true,
    });
    const setData = vi.fn();
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.assign(event, { clipboardData: { setData } });
    title.querySelector('span')!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenLastCalledWith('text/plain', 'Fix list #23104');
  } finally {
    docSelection.mockRestore();
    act(() => root.unmount());
    host.remove();
  }
});

it('keeps a screen-reader prefix inline without marking a split suffix', () => {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    <SessionTitle desktop label="08-31 09:30" srPrefix="Nightly · " />,
  );
  const inner = host.querySelector('[data-desktop-title]')!;
  expect(inner.hasAttribute('data-title-suffix')).toBe(false);
  expect(inner.hasAttribute('dir')).toBe(false);
  expect(inner.querySelector('.sr-only')?.textContent).toBe('Nightly · ');
  expect(inner.textContent).toBe('Nightly · 08-31 09:30');
});
