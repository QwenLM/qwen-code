// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import { ToolGroup } from './ToolGroup';

const read: ACPToolCall = {
  callId: 'read',
  toolName: 'ReadFile',
  args: { file_path: 'sample.ts' },
  status: 'in_progress',
  startTime: 1_500,
};
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

function render(
  tools: ACPToolCall[],
  thinking = false,
  mode: TranscriptRenderMode = 'interactive',
  language: 'en' | 'zh-CN' = 'en',
) {
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <TranscriptRenderModeProvider value={mode}>
          <ToolGroup
            tools={tools}
            thoughts={
              thinking
                ? [{ id: 't', content: 'Considering', isStreaming: true }]
                : undefined
            }
          />
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    ),
  );
  return container.querySelector('button')!;
}

it('tracks pending, running and completion without timing the wait or hiding the tool', () => {
  const button = render([{ ...read, status: 'pending' }], true);
  expect(button.textContent).toContain('Waiting ReadFile');
  expect(button.querySelector('time')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  render([read], true);
  expect(button.textContent).toContain('Running ReadFile');
  expect(button.textContent).toContain('sample.ts');
  expect(button.querySelector('time')?.dateTime).toBe('PT8S');
  act(() => vi.advanceTimersByTime(2000));
  expect(button.querySelector('time')?.textContent).toBe('10s');
  render([{ ...read, status: 'completed' }], true);
  expect(button.textContent).toContain('Thinking');
  expect(button.querySelector('time')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([undefined, NaN, Infinity, -1, 0, 20_000])(
  'does not invent elapsed for start %s',
  (startTime) => {
    const button = render([{ ...read, startTime }]);
    expect(button.textContent).toContain('Running');
    expect(button.querySelector('time')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  { wasCancelled: true },
  { endTime: 9000 },
  { toolName: 'Shell', args: { run_in_background: true } },
  { executionMode: 'background' },
] as Partial<ACPToolCall>[])(
  'keeps the sole foreground timer beside %o',
  (override) => {
    const button = render(
      [{ ...read, callId: 'other', ...override }, read],
      true,
    );
    expect(button.textContent).toContain('Running ReadFile');
    expect(button.querySelector('time')?.textContent).toBe('8s');
  },
);

it.each(['Shell', 'ask_user_question_async'])(
  'does not claim pending %s is running',
  (toolName) => {
    const button = render([{ ...read, toolName, status: 'pending' }], true);
    expect(button.textContent).toContain('Waiting');
    expect(button.textContent).not.toContain('Running');
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('isolates the same machine path while waiting and running', () => {
  const path = 'src/مجلد/a.ts';
  const tool = {
    ...read,
    toolName: 'read_file',
    titleIsMachine: true,
    args: { file_path: path },
  };
  for (const status of ['in_progress', 'pending'] as const) {
    const button = render([{ ...tool, status }]);
    expect(button.querySelector('bdi[dir="ltr"]')?.textContent).toBe(path);
  }
});

it('distinguishes a queued action alongside a running one', () => {
  const button = render([
    read,
    { ...read, status: 'pending', callId: 'b', args: { file_path: 'b.ts' } },
  ]);
  expect(button.textContent).toContain('Running ReadFile sample.ts');
  expect(button.textContent).toContain('Waiting ReadFile b.ts');
  expect(
    button.querySelector('[class*="chatSummaryTextActive"]'),
  ).not.toBeNull();
  expect(button.querySelector('time')).toBeNull();
});

it('preserves a custom title for pending MCP actions', () => {
  const button = render([
    {
      ...read,
      toolName: 'mcp__jira__search',
      title: 'Find open issues',
      status: 'pending',
    },
  ]);
  expect(button.textContent).toContain('Waiting Find open issues');
});

it('labels an all-pending group without timing it', () => {
  const pending = { ...read, status: 'pending' as const };
  const button = render([
    pending,
    { ...pending, callId: 'b', args: { file_path: 'b.ts' } },
  ]);
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).toContain('sample.ts');
  expect(button.textContent).toContain('b.ts');
  expect(button.querySelector('[class*="chatSummaryTextActive"]')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { wasCancelled: true },
  { endTime: 9000 },
  { executionMode: 'background' },
  { toolName: 'ask_user_question' },
] as Partial<ACPToolCall>[])('does not time %o', (override) => {
  expect(render([{ ...read, ...override }]).querySelector('time')).toBeNull();
});

it.each(['readonly', 'document'] as const)('keeps %s static', (mode) => {
  expect(render([read], false, mode).querySelector('time')).toBeNull();
});

it('keeps parallel actions visible without assigning one elapsed time to both', () => {
  const button = render(
    [read, { ...read, callId: 'other', args: { file_path: 'other.ts' } }],
    true,
  );
  expect(button.textContent).toContain('sample.ts');
  expect(button.textContent).toContain('other.ts');
  expect(button.querySelector('time')).toBeNull();
});

it('distinguishes queued browser destinations without showing query strings', () => {
  const tools = ['a.example', 'b.example'].map((host) => ({
    ...read,
    callId: host,
    status: 'pending' as const,
    toolName: 'mcp__browser__new_page',
    args: { url: `https://${host}/search?q=x` },
  }));
  const button = render(tools, false, 'interactive', 'zh-CN');
  expect(button.textContent).toContain('打开页面 a.example');
  expect(button.textContent).toContain('打开页面 b.example');
  expect(button.textContent).not.toContain('q=x');
});

it('localizes a queued browser action alone and alongside a running call', () => {
  const click = {
    ...read,
    toolName: 'mcp__browser__click',
    callId: 'click',
    status: 'pending' as const,
  };
  for (const tools of [[click], [read, click]]) {
    const button = render(tools, false, 'interactive', 'zh-CN');
    expect(button.textContent).toContain('等待中 点击页面元素');
    expect(button.textContent).not.toContain('browser.click');
    expect(button.querySelector('time')).toBeNull();
  }
});

it('keeps the semantic MCP verb once and stops summary timing on expansion', () => {
  const tool = { ...read, toolName: 'mcp__browser__click' };
  const button = render([{ ...tool, status: 'pending' }]);
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).not.toContain('Clicking');
  expect(button.textContent).toContain('Waiting Click page element');
  expect(button.textContent).not.toContain('mcp__');
  render([{ ...tool, status: 'pending', args: { title: 'Select item' } }]);
  expect(button.textContent).toContain('Select item');
  render([tool]);
  expect(button.textContent).toContain('Clicking page element');
  expect(button.textContent).not.toContain('Running');
  expect(button.querySelector('time')?.textContent).toBe('8s');
  act(() => button.click());
  expect(button.querySelector('time')).toBeNull();
});
