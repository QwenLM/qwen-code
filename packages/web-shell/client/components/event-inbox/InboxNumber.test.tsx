/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  InboxNumber,
  InboxRecords,
  inboxNumber,
  linkedInboxQuery,
} from './InboxNumber';

const event = {
  id: 'a',
  version: 'v1',
  kind: 'turn_completed',
  summary: 'Old turn',
  occurredAt: 5,
  eventNumber: 123,
};
function records(client: object, number?: number, allowLink = true) {
  return (
    <I18nProvider language="en">
      <InboxRecords
        client={client as DaemonClient}
        number={number}
        allowLink={allowLink}
      />
    </I18nProvider>
  );
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});
it('reserves only complete safe event numbers, not PR or free text searches', () => {
  expect(inboxNumber(' e123 ')).toBe(123);
  expect(inboxNumber('E9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
  for (const value of [
    '#123',
    '123',
    'PR #123',
    'E0',
    'E01',
    'E-1',
    'E1.5',
    'E1a',
    'E9007199254740992',
  ])
    expect(inboxNumber(value)).toBeUndefined();
  window.history.replaceState(
    null,
    '',
    '/event-inbox?inboxEvent=E123&inboxEvent=E1',
  );
  expect(linkedInboxQuery()).toBe('');
  window.history.replaceState(null, '', '/other?inboxEvent=E123');
  expect(linkedInboxQuery()).toBe('');
  window.history.replaceState(null, '', '/event-inbox?inboxEvent=E123');
  expect(linkedInboxQuery()).toBe('E123');
});
it('loads one snapshot, skips unnumbered and invalid rows and copies only a clean mounted URL', async () => {
  window.history.replaceState(
    null,
    '',
    '/mount/event-inbox?other=private#hidden',
  );
  const writeText = vi.fn();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const requestRest = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      events: [
        event,
        ...[undefined, 0, '123', 1.5].map((eventNumber) => ({
          ...event,
          eventNumber,
          summary: 'Invalid',
        })),
      ],
    }),
  });
  const getInboxEvent = vi.fn();
  const { container } = render(records({ requestRest, getInboxEvent }));
  // Copy as soon as the async row appears, before its passive effects run.
  const observer = new MutationObserver(() => {
    const number = screen.queryByText('E123');
    if (!number) return;
    observer.disconnect();
    fireEvent.click(number);
  });
  observer.observe(container, { childList: true, subtree: true });
  try {
    expect(await screen.findByText('Copied!')).toBeTruthy();
  } finally {
    observer.disconnect();
  }
  expect(writeText).toHaveBeenCalledWith('E123');
  writeText.mockRejectedValueOnce(new Error());
  fireEvent.click(screen.getByText('Copy link'));
  expect(await screen.findByText('Could not copy content')).toBeTruthy();
  expect(writeText).toHaveBeenLastCalledWith(
    `${location.origin}/mount/event-inbox?inboxEvent=E123`,
  );
  expect(requestRest).toHaveBeenCalledTimes(1);
  expect(requestRest).toHaveBeenCalledWith(
    '/daemon/inbox',
    expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
  );
  expect(getInboxEvent).not.toHaveBeenCalled();
  expect(screen.queryByText('Invalid')).toBeNull();
});
it('clears copy feedback after the flash and re-announces in the same live region', async () => {
  vi.useFakeTimers();
  window.history.replaceState(null, '', '/event-inbox');
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  render(
    <I18nProvider language="en">
      <InboxNumber event={event} allowLink />
    </I18nProvider>,
  );
  const button = screen.getByRole('button', { name: 'Copy number E123' });
  const status = screen.getByRole('status');
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Copied!');

  const pending = Promise.withResolvers<void>();
  writeText.mockReturnValueOnce(pending.promise);
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('');
  await act(async () => {
    pending.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Copied!');

  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(status.textContent).toBe('');
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(status.textContent).toBe('Copied!');
});
it('formats numbered record timestamps with the active UI language', async () => {
  window.history.replaceState(null, '', '/event-inbox');
  const occurredAt = Date.UTC(2026, 7, 13, 14, 3);
  const expected = new Intl.DateTimeFormat('ja', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).format(new Date(occurredAt));
  render(
    <I18nProvider language="ja">
      <InboxRecords
        client={
          {
            requestRest: vi.fn().mockResolvedValue({
              ok: true,
              json: async () => ({
                events: [
                  { ...event, occurredAt, summary: 'Japanese numbered turn' },
                ],
              }),
            }),
          } as unknown as DaemonClient
        }
      />
    </I18nProvider>,
  );
  const summary = await screen.findByText('Japanese numbered turn');
  const article = summary.closest('article');
  expect(article?.textContent).toContain(expected);
  expect(screen.queryByText(/No matching record/)).toBeNull();
});
it('keeps a 404 browse lookup quiet and reserves Retry for server failures', async () => {
  const quiet = render(
    records({
      requestRest: vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: vi.fn(async () => ({ events: [event] })),
      }),
    }),
  );
  expect(await screen.findByText(/No matching record/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  quiet.unmount();

  const requestRest = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: vi.fn(async () => ({ events: [event] })),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ events: [event] }),
    });
  render(records({ requestRest }));
  expect(await screen.findByText(/Couldn't load event records/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('E123')).toBeTruthy();
  expect(requestRest).toHaveBeenCalledTimes(2);
});
it('shows a retryable failure for rejected requests and malformed JSON', async () => {
  const rejected = render(
    records({
      requestRest: vi.fn().mockRejectedValue(new TypeError('network')),
    }),
  );
  expect(await screen.findByText(/Couldn't load event records/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  rejected.unmount();

  render(
    records({
      requestRest: vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockRejectedValue(new SyntaxError('bad json')),
      }),
    }),
  );
  expect(await screen.findByText(/Couldn't load event records/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});
it('aborts a superseded lookup when the number changes', async () => {
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const getInboxEvent = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const client = { getInboxEvent };
  const view = render(records(client, 123));
  await waitFor(() => expect(getInboxEvent).toHaveBeenCalledTimes(1));
  const firstSignal = getInboxEvent.mock.calls[0]?.[1] as AbortSignal;
  expect(firstSignal).toBeInstanceOf(AbortSignal);
  expect(firstSignal.aborted).toBe(false);
  view.rerender(records(client, 124));
  await waitFor(() => expect(getInboxEvent).toHaveBeenCalledTimes(2));
  const secondSignal = getInboxEvent.mock.calls[1]?.[1] as AbortSignal;
  expect(firstSignal.aborted).toBe(true);
  expect(secondSignal.aborted).toBe(false);
  await act(async () => first.resolve({ event }));
  await act(async () =>
    second.resolve({
      event: { ...event, eventNumber: 124, summary: 'New turn' },
    }),
  );
  expect(await screen.findByText('New turn')).toBeTruthy();
});
it('hides a loaded record immediately on query changes and discards late responses', async () => {
  const next = Promise.withResolvers<unknown>();
  const client = {
    getInboxEvent: vi
      .fn()
      .mockResolvedValueOnce({ event })
      .mockReturnValueOnce(next.promise),
  };
  const view = render(records(client, 123));
  expect(await screen.findByText('Old turn')).toBeTruthy();
  view.rerender(records(client, 124));
  expect(screen.queryByText('Old turn')).toBeNull();
  await waitFor(() =>
    expect(client.getInboxEvent).toHaveBeenLastCalledWith(
      124,
      expect.any(AbortSignal),
    ),
  );
  await act(async () => next.resolve({ event }));
  expect(await screen.findByText(/No matching record/)).toBeTruthy();
  expect(screen.queryByText('Old turn')).toBeNull();
});
it('ignores a late response from the previous number after switching', async () => {
  const old = Promise.withResolvers<unknown>();
  const client = {
    getInboxEvent: vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({
        event: { ...event, eventNumber: 124, summary: 'New turn' },
      }),
  };
  const view = render(records(client, 123));
  await waitFor(() =>
    expect(client.getInboxEvent).toHaveBeenCalledWith(
      123,
      expect.any(AbortSignal),
    ),
  );
  view.rerender(records(client, 124));
  expect(await screen.findByText('New turn')).toBeTruthy();
  await act(async () => old.resolve({ event }));
  expect(screen.getByText('New turn')).toBeTruthy();
  expect(screen.queryByText('Old turn')).toBeNull();
});
it('offers a retry after a transient lookup failure', async () => {
  const client = {
    getInboxEvent: vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ event }),
  };
  render(records(client, 123));
  expect(await screen.findByText(/Couldn't load event records/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Old turn')).toBeTruthy();
  expect(client.getInboxEvent).toHaveBeenCalledTimes(2);
});
it('falls back to execCommand when the Clipboard API is unavailable', async () => {
  window.history.replaceState(null, '', '/event-inbox');
  vi.stubGlobal('navigator', {});
  const execCommand = vi.fn(() => true);
  const descriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');
  Object.defineProperty(document, 'execCommand', {
    value: execCommand,
    configurable: true,
    writable: true,
  });
  try {
    render(
      records({
        requestRest: vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ events: [event] }),
        }),
      }),
    );
    const number = await screen.findByText('E123');
    await act(async () => {
      fireEvent.click(number);
    });
    expect(screen.getByRole('status').textContent).toBe('Copied!');
    expect(execCommand).toHaveBeenCalledWith('copy');
  } finally {
    if (descriptor) Object.defineProperty(document, 'execCommand', descriptor);
    else Reflect.deleteProperty(document, 'execCommand');
  }
});
it('tolerates old daemon 404s and missing lookup methods while omitting links for daemon overrides', async () => {
  const client = {
    getInboxEvent: vi.fn().mockRejectedValueOnce({ status: 404 }),
  };
  const view = render(records(client, 125));
  expect(await screen.findByText(/No matching record/)).toBeTruthy();
  view.rerender(records({}, 126));
  expect(await screen.findByText(/No matching record/)).toBeTruthy();
  client.getInboxEvent.mockRejectedValueOnce({
    status: 403,
    body: { code: 'inbox_connection_unsupported' },
  });
  view.rerender(records(client, 127));
  expect(await screen.findByText(/No matching record/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  client.getInboxEvent.mockRejectedValueOnce(new Error('Invalid inbox event'));
  view.rerender(records(client, 128));
  expect(await screen.findByText(/No matching record/)).toBeTruthy();
  cleanup();
  window.history.replaceState(
    null,
    '',
    '/event-inbox?daemon=https://remote.example',
  );
  render(
    records({
      requestRest: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ events: [event] }),
      }),
    }),
  );
  expect(await screen.findByText('E123')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Copy link/ })).toBeNull();
});
