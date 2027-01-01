/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { RetainedHistory } from './RetainedHistory';

const fetch = vi.fn<typeof globalThis.fetch>();
const client = new DaemonClient({ baseUrl: 'http://localhost:39463', fetch });
let root: Root;
let container: HTMLDivElement;

function page(text: string, nextCursor?: string, sessionId = 's') {
  return Response.json({
    v: 1,
    sessionId,
    nextCursor,
    hasMore: !!nextCursor,
    events: text
      ? [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text },
              _meta: {
                'qwen.session.recordId': text,
                qwenTranscript: { sourceRecordIds: [text] },
              },
            },
          },
        ]
      : [],
  });
}

async function show(workspaceCwd = '/repo/w', sessionId = 's') {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <RetainedHistory
          client={client}
          workspaceCwd={workspaceCwd}
          sessionId={sessionId}
        />
      </I18nProvider>,
    ),
  );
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

it('reads only scoped pages, preserves newer rows on failure and retries the same cursor', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
  fetch
    .mockResolvedValueOnce(page('newest', 'prev'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page('earlier'));
  await show();
  expect(container.textContent).toContain('newest');
  expect(container.textContent).toContain('Retry');
  await act(async () =>
    Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent === 'Retry')!
      .click(),
  );
  expect(container.textContent).toMatch(/earlier.*newest/);
  expect(container.textContent?.match(/newest/g)).toHaveLength(1);
  const urls = fetch.mock.calls.map(([url, init]) => {
    expect(init?.method ?? 'GET').toBe('GET');
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe(
      '/workspaces/%2Frepo%2Fw/session/s/transcript',
    );
    return Object.fromEntries(parsed.searchParams);
  });
  expect(urls).toEqual([
    { direction: 'backward', limit: '100' },
    { cursor: 'prev', limit: '100' },
    { cursor: 'prev', limit: '100' },
  ]);
});

it('can page past invisible events and rejects a repeated cursor without appending rows', async () => {
  fetch
    .mockResolvedValueOnce(page('', 'prev'))
    .mockResolvedValueOnce(page('duplicate', 'prev'));
  await show();
  expect(container.textContent).toContain('Load earlier');
  await act(async () => container.querySelector('button')!.click());
  expect(container.textContent).not.toContain('duplicate');
  expect(container.textContent).not.toContain('Retry');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('isolates same-ID workspace switches, session changes and replacement by live history', async () => {
  const late = Promise.withResolvers<Response>();
  const restoring = Promise.withResolvers<Response>();
  fetch
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(page('second'))
    .mockReturnValueOnce(restoring.promise);
  await show();
  await show('other');
  await act(async () => late.resolve(page('foreign')));
  expect(String(fetch.mock.calls[1][0])).toContain(
    '/workspaces/other/session/s/',
  );
  expect(container.textContent).toContain('second');
  expect(container.textContent).not.toContain('foreign');
  await show('other', 'next');
  expect(container.textContent).not.toContain('second');
  expect(String(fetch.mock.calls[2][0])).toContain(
    '/workspaces/other/session/next/',
  );
  await act(async () => root.render(<div>live</div>));
  await act(async () => restoring.resolve(page('live', undefined, 'next')));
  expect(container.textContent).toBe('live');
});

it('rejects wrong identities and partial results as terminal errors', async () => {
  fetch.mockResolvedValueOnce(page('wrong', undefined, 'foreign'));
  await show();
  expect(container.textContent).toContain('Failed to load conversation');
  expect(container.textContent).not.toContain('Retry');
  expect(container.textContent).not.toContain('wrong');
  expect(fetch).toHaveBeenCalledOnce();
});

it('rejects partial pages without retrying them forever', async () => {
  fetch.mockResolvedValueOnce(
    Response.json({ sessionId: 's', partial: true, events: [] }),
  );
  await show();
  expect(container.textContent).toContain('Failed to load conversation');
  expect(container.textContent).not.toContain('Retry');
  expect(fetch).toHaveBeenCalledOnce();
});

it('does not retry terminal HTTP transcript errors', async () => {
  fetch.mockRejectedValueOnce(
    new DaemonHttpError(
      400,
      { code: 'invalid_transcript_cursor', error: 'cursor expired' },
      'transcript',
    ),
  );
  await show();
  expect(container.textContent).toContain('Failed to load conversation');
  expect(container.textContent).not.toContain('Retry');
  expect(fetch).toHaveBeenCalledOnce();
});

it('retries a transient snapshot unavailable 409', async () => {
  fetch
    .mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        { code: 'transcript_snapshot_unavailable', error: 'reading' },
        'transcript',
      ),
    )
    .mockResolvedValueOnce(page('recovered'));
  await show();
  expect(container.textContent).toContain('Retry');
  await act(async () =>
    Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent === 'Retry')!
      .click(),
  );
  expect(container.textContent).toContain('recovered');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('treats oversized pages and non-retryable payload errors as terminal', async () => {
  fetch.mockRejectedValueOnce(
    new DaemonHttpError(
      413,
      { code: 'transcript_page_too_large' },
      'transcript',
    ),
  );
  await show();
  expect(container.textContent).toContain('Failed to load conversation');
  expect(container.textContent).not.toContain('Retry');
  expect(fetch).toHaveBeenCalledOnce();
});

it('treats a non-retryable transcript_too_large error as terminal', async () => {
  fetch.mockRejectedValueOnce(
    new DaemonHttpError(
      413,
      { code: 'transcript_too_large', retryable: false },
      'transcript',
    ),
  );
  await show();
  expect(container.textContent).toContain('Failed to load conversation');
  expect(container.textContent).not.toContain('Retry');
  expect(fetch).toHaveBeenCalledOnce();
});

it('retries a retryable transcript_too_large error', async () => {
  fetch
    .mockRejectedValueOnce(
      new DaemonHttpError(
        413,
        { code: 'transcript_too_large', retryable: true },
        'transcript',
      ),
    )
    .mockResolvedValueOnce(page('recovered'));
  await show();
  expect(container.textContent).toContain('Retry');
  await act(async () =>
    Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent === 'Retry')!
      .click(),
  );
  expect(container.textContent).toContain('recovered');
});

it('treats a malformed page response as terminal', async () => {
  fetch.mockResolvedValueOnce(
    Response.json({ v: 1, sessionId: 's', events: null }),
  );
  await show();
  expect(container.textContent).toContain('Failed to load conversation');
  expect(container.textContent).not.toContain('Retry');
  expect(fetch).toHaveBeenCalledOnce();
});

it('stops an empty terminal page without offering earlier history', async () => {
  fetch.mockResolvedValueOnce(page(''));
  await show();
  expect(container.textContent).toContain('No output in history');
  expect(container.querySelector('button')).toBeNull();
});
