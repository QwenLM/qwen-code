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
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TeamSessions } from './TeamSessions';

const request = vi.fn<typeof fetch>();
const unauthorized = vi.fn();
const revoked = vi.fn();
const mine = {
  sessionId: 's1',
  title: 'Notes',
  mine: true,
  shared: false,
  canShare: true,
};
const shared = {
  sessionId: 's2',
  title: 'Review',
  mine: false,
  shared: true,
  canShare: false,
};

function reply(body: object) {
  request.mockResolvedValueOnce(Response.json(body));
}
function open() {
  render(
    <I18nProvider language="en">
      <TeamSessions
        workspaceId="a"
        displayName="Alpha"
        token="test"
        onUnauthorized={unauthorized}
        onRevoked={revoked}
      />
    </I18nProvider>,
  );
}
beforeEach(() => {
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('paginates visible sessions and renders only projected messages, older first', async () => {
  reply({
    data: [mine, { ...shared, shared: false, title: 'Hidden' }],
    hasMore: true,
    nextCursor: 'list',
  });
  open();
  await screen.findByText('Notes');
  expect(screen.queryByText('Hidden')).toBeNull();
  reply({ data: [shared], hasMore: false });
  fireEvent.click(screen.getByText('Load more sessions'));
  await screen.findByText('Review');
  expect(request).toHaveBeenLastCalledWith(
    '/team/workspaces/sessions/query',
    expect.objectContaining({
      body: JSON.stringify({ workspaceId: 'a', cursor: 'list', limit: 50 }),
    }),
  );
  expect(screen.getAllByText('Share with workspace')).toHaveLength(1);
  expect(screen.queryByText('Stop sharing')).toBeNull();
  reply({
    items: [
      {
        itemId: '2',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'Answer' },
          { type: 'reasoning', text: 'Hidden' },
        ],
        attributes: { raw: 'Hidden' },
      },
      { type: 'tool_call', attributes: { arguments: 'Hidden' } },
    ],
    hasMore: true,
    nextCursor: 'older',
  });
  fireEvent.click(screen.getAllByText('Read')[1]!);
  await screen.findByText('Answer');
  expect(screen.queryByText(/Hidden/)).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  reply({
    items: [
      {
        itemId: '1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Question' }],
      },
    ],
    hasMore: false,
  });
  fireEvent.click(screen.getByText('Load earlier messages'));
  await screen.findByText('Question');
  expect(screen.getAllByRole('article').map((a) => a.textContent)).toEqual([
    'UserQuestion',
    'AssistantAnswer',
  ]);
  expect(request).toHaveBeenLastCalledWith(
    '/team/workspaces/sessions/read',
    expect.objectContaining({
      body: JSON.stringify({
        workspaceId: 'a',
        sessionId: 's2',
        cursor: 'older',
        limit: 50,
      }),
    }),
  );
  for (const [, init] of request.mock.calls) {
    expect(init).not.toHaveProperty('mode');
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
      },
    });
  }
  reply({ data: [] });
  fireEvent.click(screen.getByText('Back to sessions'));
  await screen.findByText('No sessions');
  expect(screen.queryByText('Answer')).toBeNull();
});

it('waits for older pages before declaring a transcript empty', async () => {
  reply({ data: [mine] });
  open();
  reply({
    items: Array.from({ length: 50 }, (_, i) => ({
      itemId: String(i),
      type: 'tool_call',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Hidden' }],
    })),
    hasMore: true,
    nextCursor: 'older',
  });
  fireEvent.click(await screen.findByText('Read'));
  const earlier = await screen.findByText('Load earlier messages');
  expect(screen.queryByText('No text messages')).toBeNull();
  expect(screen.queryByRole('article')).toBeNull();
  reply({
    items: [
      {
        itemId: 'old',
        role: 'user',
        content: [{ type: 'input_text', text: 'Earlier question' }],
      },
    ],
    hasMore: false,
  });
  fireEvent.click(earlier);
  await screen.findByText('Earlier question');
  expect(screen.queryByText('Load earlier messages')).toBeNull();
});

it('shows the empty state when the last page has no text', async () => {
  reply({ data: [mine] });
  open();
  reply({ items: [], hasMore: false });
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('No text messages');
});

it('confirms workspace scope in both directions and trusts only the returned state', async () => {
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  vi.stubGlobal('confirm', confirm);
  reply({ data: [mine] });
  open();
  const button = await screen.findByText('Share with workspace');
  fireEvent.click(button);
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining('All authorized members of workspace Alpha (a)'),
  );
  expect(request).toHaveBeenCalledTimes(1);
  reply({ shared: true });
  fireEvent.click(button);
  await screen.findByText('Mine · Workspace shared');
  expect(request).toHaveBeenLastCalledWith(
    '/team/workspaces/sessions/share',
    expect.objectContaining({
      body: JSON.stringify({ workspaceId: 'a', sessionId: 's1', shared: true }),
    }),
  );
  reply({ shared: true });
  fireEvent.click(screen.getByText('Stop sharing'));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(screen.getByText('Mine · Workspace shared')).toBeTruthy();
  expect(confirm).toHaveBeenLastCalledWith(
    expect.stringContaining('will lose read access'),
  );
  reply({ shared: false });
  fireEvent.click(screen.getByText('Stop sharing'));
  await screen.findByText('Mine · Private');
  expect(request).toHaveBeenLastCalledWith(
    '/team/workspaces/sessions/share',
    expect.objectContaining({
      body: JSON.stringify({
        workspaceId: 'a',
        sessionId: 's1',
        shared: false,
      }),
    }),
  );
});

it.each([401, 403, 404])(
  'handles a %i without displaying server details',
  async (status) => {
    request.mockResolvedValueOnce(new Response('sensitive', { status }));
    open();
    await waitFor(() =>
      expect(status === 401 ? unauthorized : revoked).toHaveBeenCalledOnce(),
    );
    expect(screen.queryByText(/sensitive/)).toBeNull();
  },
);
