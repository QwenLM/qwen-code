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
  ' #23104',
  ' S4.6',
])('keeps %s separate without rewriting the label or snippet', (suffix) => {
  const prefix = '修复工作区切换后会话列表丢失的问题';
  const inner = title(prefix + suffix);
  expect(inner.textContent).toBe(prefix + suffix);
  expect(inner.firstElementChild?.textContent).toBe(prefix);
  expect(inner.lastElementChild?.textContent).toBe(suffix);
  const token = inner.querySelector('bdi')!;
  expect(token.textContent).toBe(suffix.replace(/^ (?:· )?/, ''));
  expect(token.dir).toBe(suffix.includes('·') ? 'auto' : 'ltr');
  expect(inner.nextElementSibling?.textContent).toBe('match');
});

it.each([
  '短标题',
  '请检查切换工作区后为什么找不到之前的会话',
  '文档 · 这是一段不能作为标签的自然语言',
  '修复 #23104 后续',
  'CSS4.6',
  'S4.6',
  ' · 桌面端',
  '修复工作区切换后会话列表丢失的问题 · 桌面端\n',
  'Fix #23104\n',
])('leaves %s intact for end truncation', (label) => {
  const inner = title(label);
  expect(inner.textContent).toBe(label);
  expect(inner.childElementCount).toBe(0);
});

it('handles only nonempty selections contained in the split title', () => {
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
    const inner = host.querySelector('[data-desktop-title]')!;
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
    expect(setData).toHaveBeenCalledWith('text/plain', 'list #23104');
    range.setEndAfter(inner.nextElementSibling!);
    expect(copy()).toBe(false);
    range.collapse(true);
    expect(copy()).toBe(false);
    expect(setData).toHaveBeenCalledTimes(1);
  } finally {
    selection.removeAllRanges();
    act(() => root.unmount());
    host.remove();
  }
});

it('keeps non-desktop labels in a single text node', () => {
  const inner = title('标题 · 桌面端', false);
  expect(inner.hasAttribute('data-desktop-title')).toBe(false);
  expect(inner.childElementCount).toBe(0);
});
