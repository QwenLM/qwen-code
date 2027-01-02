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

vi.mock('../constants/sessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../constants/sessions')>()),
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS: 2,
}));

vi.mock('./MessageList', () => ({
  MessageList: (props: {
    messages: ReadonlyArray<{ id: string; role: string }>;
    hasOlderHistory?: boolean;
    historyCapacityReached?: boolean;
    onLoadOlderHistory?: () => Promise<void>;
  }) => (
    <div>
      <span data-testid="message-ids">
        {props.messages.map((message) => message.id).join('|')}
      </span>
      <span data-testid="capacity">{String(props.historyCapacityReached)}</span>
      <span data-testid="older">{String(props.hasOlderHistory)}</span>
      <button type="button" onClick={() => void props.onLoadOlderHistory?.()}>
        older
      </button>
    </div>
  ),
}));

const fetch = vi.fn<typeof globalThis.fetch>();
const client = new DaemonClient({ baseUrl: 'http://localhost:39463', fetch });
let root: Root;
let container: HTMLDivElement;

function toolEvent(id: string) {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'tool_call',
      toolCallId: id,
      title: id,
      kind: 'other',
      status: 'completed',
      _meta: {
        qwenTranscript: { sourceRecordIds: [`record-${id}`] },
      },
    },
  };
}

beforeEach(() => {
  fetch.mockReset();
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

it('stops paging and keeps accepted blocks when the next page exceeds capacity', async () => {
  fetch
    .mockResolvedValueOnce(
      Response.json({
        v: 1,
        sessionId: 's',
        nextCursor: 'older',
        hasMore: true,
        events: [toolEvent('a'), toolEvent('b')],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        v: 1,
        sessionId: 's',
        hasMore: false,
        events: [toolEvent('c'), toolEvent('d')],
      }),
    );
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <RetainedHistory client={client} workspaceCwd="/repo/w" sessionId="s" />
      </I18nProvider>,
    ),
  );
  expect(container.querySelector('[data-testid="capacity"]')!.textContent).toBe(
    'false',
  );
  expect(container.querySelector('[data-testid="older"]')!.textContent).toBe(
    'true',
  );
  const before = container.querySelector(
    '[data-testid="message-ids"]',
  )!.textContent;
  await act(async () => container.querySelector('button')!.click());
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[data-testid="capacity"]')!.textContent).toBe(
    'true',
  );
  expect(container.querySelector('[data-testid="older"]')!.textContent).toBe(
    'false',
  );
  expect(
    container.querySelector('[data-testid="message-ids"]')!.textContent,
  ).toBe(before);
});

it('bounds an oversized first page and shows the capacity notice', async () => {
  fetch.mockResolvedValueOnce(
    Response.json({
      v: 1,
      sessionId: 's',
      hasMore: false,
      events: [toolEvent('a'), toolEvent('b'), toolEvent('c')],
    }),
  );
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <RetainedHistory client={client} workspaceCwd="/repo/w" sessionId="s" />
      </I18nProvider>,
    ),
  );
  expect(container.textContent).toContain(
    'History display limit reached. Earlier messages remain saved.',
  );
  expect(container.querySelector('button')).toBeNull();
});
