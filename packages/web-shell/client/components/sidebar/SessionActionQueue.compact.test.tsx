/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  SessionActionQueue,
  type SessionActionQueueRow,
} from './SessionActionQueue';

afterEach(cleanup);

it('keeps every action and PR accessible in the manual filter and selects the original row', async () => {
  const row: SessionActionQueueRow = {
    sessionId: 'one',
    title: '检查构建',
    workspaceLabel: '项目',
    workspaceCwd: '/project',
    state: 'todo',
    primaryPriority: 0,
    reasons: ['manual', 'ci', 'ci'],
    manualReasons: ['permission', 'question', 'needsHuman'],
    pullRequests: ['app#1', 'lib#2'],
  };
  const onSelect = vi.fn();
  render(
    <I18nProvider language="zh-CN">
      <SessionActionQueue
        view={{
          filter: 'manual',
          open: false,
          enabled: true,
          select: vi.fn(),
          setOpen: vi.fn(),
        }}
        coverage="complete"
        rows={[
          row,
          { ...row, sessionId: 'two', title: '未知', manualReasons: undefined },
          {
            ...row,
            sessionId: 'three',
            title: '中断',
            manualReasons: ['continuation', 'needsHuman'],
          },
        ]}
        onSelect={onSelect}
      >
        {null}
      </SessionActionQueue>
    </I18nProvider>,
  );
  const todo = screen.getByRole('button', { name: '待我处理' });
  expect(todo.getAttribute('aria-description')).toBe('3');
  expect(
    screen.getByRole('button', { name: /中断 待继续 · 人工介入 · CI 失败/ }),
  ).toBeTruthy();
  const button = screen.getByRole('button', {
    name: '检查构建 待批准 · 需输入 · 人工介入 · CI 失败 项目 · app#1 · lib#2',
  });
  expect(
    screen.getByRole('button', { name: /未知 人工介入 · CI 失败/ }),
  ).toBeTruthy();
  const [title, reason, detail] = Array.from(button.children);
  expect(title.className).toContain(
    '[@media(any-pointer:coarse)]:whitespace-normal',
  );
  expect(title.className).not.toContain(
    'group-focus-visible:whitespace-normal',
  );
  expect(reason.className).toContain(
    '[@media(any-pointer:coarse)]:whitespace-normal',
  );
  expect(reason.className).not.toContain(
    'group-focus-visible:whitespace-normal',
  );
  expect(detail.className).not.toContain('truncate');
  expect(detail.textContent).toBe('项目 · app#1 · lib#2');
  fireEvent.focus(button);
  await waitFor(() => {
    const content = document.querySelector('[data-slot="tooltip-content"]');
    expect(content?.textContent).toContain('检查构建');
    expect(content?.textContent).toContain(
      '待批准 · 需输入 · 人工介入 · CI 失败',
    );
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      '检查构建 · 待批准 · 需输入 · 人工介入 · CI 失败',
    );
  });
  expect(button.getAttribute('aria-describedby')).toBeNull();
  fireEvent.click(button);
  expect(onSelect.mock.calls[0][0]).toBe(row);
});
