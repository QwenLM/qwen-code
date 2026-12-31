/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { RetainedHistory } from './RetainedHistory';

vi.mock('./MessageList', () => ({
  MessageList: (props: {
    messages: ReadonlyArray<{
      id: string;
      role: string;
      tools?: ReadonlyArray<{ toolName?: string; callId?: string }>;
    }>;
    onLoadOlderHistory?: () => Promise<void>;
  }) => {
    const toolIds = props.messages.flatMap((message) =>
      message.role === 'tool_group'
        ? (message.tools ?? []).map((tool) => tool.callId ?? '')
        : [],
    );
    return (
      <div>
        <span data-testid="message-ids">
          {props.messages.map((message) => message.id).join('|')}
        </span>
        <span data-testid="tool-ids">{toolIds.join('|')}</span>
        <button type="button" onClick={() => void props.onLoadOlderHistory?.()}>
          older
        </button>
      </div>
    );
  },
}));

const fetch = vi.fn<typeof globalThis.fetch>();
const client = new DaemonClient({ baseUrl: 'http://localhost:39463', fetch });
let root: Root;
let container: HTMLDivElement;

const TOTAL_TOOLS = 1_100;
const PAGE_SIZE = 100;

function toolPage(pageIndex: number) {
  const last = TOTAL_TOOLS - 1 - pageIndex * PAGE_SIZE;
  const events = [];
  for (let i = last - PAGE_SIZE + 1; i <= last; i++) {
    events.push({
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call',
        toolCallId: `tool-${i}`,
        title: `tool ${i}`,
        kind: 'other',
        status: 'completed',
        _meta: { 'qwen.session.recordId': `record-${i}` },
      },
    });
  }
  const hasMore = pageIndex < TOTAL_TOOLS / PAGE_SIZE - 1;
  return Response.json({
    v: 1,
    sessionId: 's',
    ...(hasMore
      ? { nextCursor: `c${pageIndex + 1}`, hasMore: true }
      : { hasMore: false }),
    events,
  });
}

beforeEach(() => {
  fetch.mockReset();
  fetch.mockImplementation((url) => {
    const cursor = new URL(String(url)).searchParams.get('cursor');
    const pageIndex = cursor ? Number(cursor.slice(1)) : 0;
    return Promise.resolve(toolPage(pageIndex));
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function messagePage(text: string, nextCursor?: string) {
  return Response.json({
    v: 1,
    sessionId: 's',
    ...(nextCursor ? { nextCursor, hasMore: true } : { hasMore: false }),
    events: [
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          _meta: { 'qwen.session.recordId': text },
        },
      },
    ],
  });
}

it('preserves existing message ids when older pages are prepended', async () => {
  fetch.mockReset();
  fetch
    .mockResolvedValueOnce(messagePage('newer', 'older'))
    .mockResolvedValueOnce(messagePage('older'));
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <RetainedHistory client={client} workspaceCwd="/repo/w" sessionId="s" />
      </I18nProvider>,
    ),
  );
  const ids = () =>
    container
      .querySelector('[data-testid="message-ids"]')!
      .textContent!.split('|');
  const before = ids();
  expect(before).toHaveLength(1);
  await act(async () => {
    container.querySelector('button')!.click();
  });
  const after = ids();
  expect(after).toHaveLength(2);
  expect(new Set(after).size).toBe(2);
  expect(after[1]).toBe(before[0]);
  expect(after[0]).not.toBe(before[0]);
});

it('keeps every loaded page when history exceeds the default transcript window', async () => {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <RetainedHistory client={client} workspaceCwd="/repo/w" sessionId="s" />
      </I18nProvider>,
    ),
  );
  for (let i = 0; i < TOTAL_TOOLS / PAGE_SIZE - 1; i++) {
    await act(async () => {
      const button = Array.from(container.querySelectorAll('button')).find(
        (candidate) => candidate.textContent === 'older',
      );
      button!.click();
    });
  }
  const toolIds = container
    .querySelector('[data-testid="tool-ids"]')!
    .textContent!.split('|');
  expect(fetch).toHaveBeenCalledTimes(TOTAL_TOOLS / PAGE_SIZE);
  expect(toolIds).toHaveLength(TOTAL_TOOLS);
  expect(toolIds[0]).toBe('tool-0');
  expect(toolIds.at(-1)).toBe('tool-1099');
});
