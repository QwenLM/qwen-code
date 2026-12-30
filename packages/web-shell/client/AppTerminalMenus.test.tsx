/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { flush, mockConnection, renderApp } from './test/app-fixture';
import { act } from 'react';
import { expect, it, vi } from 'vitest';

it('creates a second terminal from Add panel and renames only that terminal', async () => {
  mockConnection.capabilities.features = ['web_terminal'];
  const { container } = renderApp({ rightPanel: { items: ['terminal'] } });
  await flush();
  const choose = async (label: string) => {
    act(() => {
      container
        .querySelector('button[aria-label="Add panel"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
    });
    await flush();
    const item = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((node) => node.textContent === label);
    expect(item).toBeDefined();
    act(() => item!.click());
    await flush();
  };
  const panel = () =>
    JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state')!,
    )['/tmp/project\0session-1'];
  const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'Backquote',
        ctrlKey: true,
        bubbles: true,
      }),
    );
  });
  const first = panel().activeTabId;
  expect(first).toMatch(/^terminal:/);
  now.mockReturnValue(1700000001000);
  await choose('New terminal');
  const second = panel().activeTabId;
  expect(second).toMatch(/^terminal:/);
  expect(second).not.toBe(first);
  expect(container.querySelectorAll('[data-terminal-id]')).toHaveLength(2);

  await choose('Rename terminal');
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Rename terminal"]',
  )!;
  expect(input.value).toBe('Terminal (2)');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Build');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() =>
    input
      .form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click(),
  );
  expect(panel()).toMatchObject({
    activeTabId: second,
    tabs: [
      { id: first, title: 'Terminal', selectedAt: 1700000000000 },
      { id: second, title: 'Build', selectedAt: 1700000001000 },
    ],
  });
});
