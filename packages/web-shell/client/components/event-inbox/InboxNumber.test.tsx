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
import { InboxRecords, inboxNumber, linkedInboxQuery } from './InboxNumber';

const event = {
  id: 'a',
  version: 'v1',
  kind: 'turn_completed',
  summary: 'Old turn',
  occurredAt: 5,
  eventNumber: 123,
};
function records(client: object, number?: number) {
  return (
    <I18nProvider language="en">
      <InboxRecords
        key={number}
        client={client as DaemonClient}
        number={number}
      />
    </I18nProvider>
  );
}
afterEach(() => {
  cleanup();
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
  render(records({ requestRest, getInboxEvent }));
  fireEvent.click(await screen.findByText('E123'));
  expect(await screen.findByText('Copied!')).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith('E123');
  writeText.mockRejectedValueOnce(new Error());
  fireEvent.click(screen.getByText('Copy link'));
  expect(await screen.findByText('Could not copy content')).toBeTruthy();
  expect(writeText).toHaveBeenLastCalledWith(
    `${location.origin}/mount/event-inbox?inboxEvent=E123`,
  );
  expect(requestRest).toHaveBeenCalledTimes(1);
  expect(requestRest).toHaveBeenCalledWith('/daemon/inbox');
  expect(getInboxEvent).not.toHaveBeenCalled();
  expect(screen.queryByText('Invalid')).toBeNull();
});
it('discards late responses, rejects mismatches and tolerates old daemon 404s', async () => {
  let finish!: (value: unknown) => void;
  const client = {
    getInboxEvent: vi
      .fn()
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ event }),
  };
  const view = render(records(client, 123));
  await waitFor(() => expect(client.getInboxEvent).toHaveBeenCalledWith(123));
  view.rerender(records(client, 124));
  expect(await screen.findByText(/No matching record/)).toBeTruthy();
  await act(async () => finish({ event }));
  expect(screen.queryByText('Old turn')).toBeNull();
  client.getInboxEvent.mockRejectedValueOnce({ status: 404 });
  view.rerender(records(client, 125));
  expect(await screen.findByText(/No matching record/)).toBeTruthy();
});
