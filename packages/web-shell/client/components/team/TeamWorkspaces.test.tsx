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
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TeamWorkspaces } from './TeamWorkspaces';

const request = vi.fn<typeof fetch>();
const unauthorized = vi.fn();
const first = {
  workspaceId: 'a',
  displayName: 'Alpha',
  state: 'active',
  canCreateSession: true,
};
const second = {
  ...first,
  workspaceId: 'b',
  displayName: 'Beta',
  canCreateSession: false,
};
const users = ['admin', 'owner', 'bob'].map((username) => ({
  username,
  actorId: `id-${username}`,
  enabled: true,
  role: username === 'admin' ? 'ADMIN' : 'MEMBER',
}));
const owner = { actorId: 'id-owner', role: 'OWNER' };
const reader = { actorId: 'id-bob', role: 'READER' };

function panel(admin = true, token = 'test', language: 'en' | 'zh-CN' = 'en') {
  return (
    <I18nProvider language={language}>
      <TeamWorkspaces
        admin={admin}
        token={token}
        onUnauthorized={unauthorized}
      />
    </I18nProvider>
  );
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function reply(body: object) {
  request.mockResolvedValueOnce(Response.json(body));
}
async function manage() {
  reply({ data: [first, second], hasMore: false });
  reply({ users });
  reply({ members: [owner, reader] });
  const view = render(panel());
  const trigger = await screen.findByRole('button', {
    name: /Manage access: Alpha/,
  });
  trigger.focus();
  fireEvent.click(trigger);
  await screen.findByLabelText('Access: bob');
  return view;
}
beforeEach(() => {
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('paginates authorized workspaces and refreshes without management requests for members', async () => {
  reply({ data: [first], hasMore: true, nextCursor: 'next' });
  render(panel(false, 'test', 'zh-CN'));
  await screen.findByText(/活跃 · 可创建会话/);
  reply({ data: [second], hasMore: false });
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  await screen.findByText(/不可创建会话/);
  expect(screen.getByText('Alpha')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /管理权限/ })).toBeNull();
  expect(screen.getAllByRole('button', { name: '创建空会话' })).toHaveLength(1);
  reply({ data: [], hasMore: false });
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await screen.findByText('暂无授权工作区');
  expect(screen.queryByText('Alpha')).toBeNull();
  expect(request).toHaveBeenCalledTimes(3);
  for (const [i, cursor] of [undefined, 'next', undefined].entries()) {
    expect(request.mock.calls[i][1]).not.toHaveProperty('mode');
    expect(request).toHaveBeenNthCalledWith(
      i + 1,
      '/team/workspaces/query',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: 'Bearer test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ limit: 50, cursor }),
      }),
    );
  }
});

it('opens a fresh session list after creating an empty session', async () => {
  reply({ data: [first] });
  render(panel(false, 'test', 'zh-CN'));
  reply({ data: [] });
  fireEvent.click(
    await screen.findByRole('button', { name: /查看会话: Alpha/ }),
  );
  await screen.findByText('暂无会话');
  reply({ sessionId: 'created' });
  reply({ data: [{ sessionId: 'created', mine: true, title: '新会话' }] });
  fireEvent.click(screen.getByRole('button', { name: '创建空会话' }));
  await screen.findByText('新会话');
  expect(request.mock.calls[2]?.[0]).toBe('/team/workspaces/sessions/create');
  expect(request).toHaveBeenLastCalledWith(
    '/team/workspaces/sessions/query',
    expect.objectContaining({
      body: JSON.stringify({ workspaceId: 'a', limit: 50 }),
    }),
  );
  expect(screen.getByText('我的 · 私有')).toBeTruthy();
});

it('ignores late admin session reads after switching workspaces and clears revoked lists', async () => {
  reply({ data: [first, second] });
  render(panel());
  reply({ data: [{ sessionId: 'old', shared: true }] });
  fireEvent.click(
    await screen.findByRole('button', { name: /View sessions: Alpha/ }),
  );
  const pending = deferred<Response>();
  request.mockReturnValueOnce(pending.promise);
  fireEvent.click(await screen.findByText('Read'));
  reply({ data: [{ sessionId: 'new', shared: true }] });
  fireEvent.click(screen.getByRole('button', { name: /View sessions: Beta/ }));
  await screen.findByText('new');
  expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => pending.resolve(new Response(null, { status: 401 })));
  expect(unauthorized).not.toHaveBeenCalled();
  reply({
    items: [
      {
        itemId: '1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Private message' }],
      },
    ],
    hasMore: true,
    nextCursor: 'older',
  });
  fireEvent.click(screen.getByText('Read'));
  await screen.findByText('Private message');
  request.mockResolvedValueOnce(new Response(null, { status: 403 }));
  reply({ data: [first] });
  fireEvent.click(screen.getByText('Load earlier messages'));
  await screen.findByRole('alert');
  expect(screen.getByText('Alpha')).toBeTruthy();
  expect(screen.queryByText('Beta')).toBeNull();
  expect(screen.queryByText('Private message')).toBeNull();
  expect(screen.queryByText(/new/)).toBeNull();
  expect(screen.queryByText(/old/)).toBeNull();
  expect(screen.queryByText('Back to sessions')).toBeNull();
});

const privateSession = {
  sessionId: 's1',
  title: 'Notes',
  mine: true,
  shared: false,
  canShare: true,
  canChat: true,
};

async function openReader(
  session: object = privateSession,
  admin = false,
  workspace = first,
) {
  reply({ data: [workspace] });
  reply({ data: [session] });
  reply({ items: [], canChat: true });
  const view = render(panel(admin));
  fireEvent.click(
    await screen.findByRole('button', { name: /View sessions:/ }),
  );
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('No text messages');
  return view;
}

it.each([
  [true, first, {}],
  [false, second, {}],
  [false, first, { shared: true }],
  [false, first, { mine: false, shared: true }],
  [false, first, { canShare: false }],
  [false, first, { canChat: undefined }],
  [false, first, { canChat: false }],
  [false, first, { canChat: 'true' }],
])(
  'keeps the reader read-only without every query grant (%#)',
  async (admin, workspace, overrides) => {
    await openReader({ ...privateSession, ...overrides }, admin, workspace);
    expect(screen.getByText(/Read only/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText(/^(Send|Cancel)$/)).toBeNull();
  },
);

function sendMessage(text = 'Hello') {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(screen.getByText('Send'));
}

it('limits plain text by UTF-16 units and reads the transcript only after saved:true', async () => {
  await openReader();
  expect(screen.getByText(/Text only.*local model/)).toBeTruthy();
  const input = screen.getByRole<HTMLTextAreaElement>('textbox');
  expect(input.maxLength).toBe(4000);
  const text = '😀'.repeat(2000);
  sendMessage('  ');
  sendMessage(text + 'a');
  expect(request).toHaveBeenCalledTimes(3);
  reply({ saved: false, message: 'sensitive' });
  reply({ items: [] });
  sendMessage(text);
  await screen.findByRole('alert');
  expect(screen.queryByText(/sensitive/)).toBeNull();
  expect(input.value).toBe(text);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(5));
  expect(request.mock.calls[4]?.[0]).toBe('/team/workspaces/sessions/read');
  reply({ saved: true });
  reply({
    items: [
      {
        itemId: 'u1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
      {
        itemId: '1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Saved answer' }],
      },
    ],
  });
  fireEvent.click(screen.getByText('Send'));
  await screen.findByText('Saved answer');
  expect(input.value).toBe('');
  const [path, init] = request.mock.calls[5]!;
  expect(path).toBe('/team/workspaces/sessions/chat');
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toEqual({
    workspaceId: 'a',
    sessionId: 's1',
    requestId: expect.stringMatching(/^[\da-f-]{36}$/),
    text,
  });
  expect(request.mock.calls[6]?.[0]).toBe('/team/workspaces/sessions/read');
});

it.each([200, 409, 404])(
  'cancels by the original request ID and handles status %i',
  async (status) => {
    await openReader();
    const chat = deferred<Response>();
    request.mockReturnValueOnce(chat.promise);
    sendMessage();
    const init = request.mock.calls[3]![1]!;
    request.mockResolvedValueOnce(
      Response.json({ cancelled: true, message: 'sensitive' }, { status }),
    );
    fireEvent.click(screen.getByText('Cancel'));
    expect(init.signal?.aborted).toBe(false);
    await waitFor(() => expect(init.signal?.aborted).toBe(true));
    expect(request).toHaveBeenLastCalledWith(
      '/team/workspaces/sessions/cancel',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          workspaceId: 'a',
          sessionId: 's1',
          requestId: JSON.parse(String(init.body)).requestId,
        }),
      }),
    );
    await act(async () => chat.resolve(Response.json({ saved: true })));
    expect(request).toHaveBeenCalledTimes(5);
    expect(screen.queryByText(/sensitive/)).toBeNull();
    if (status !== 200) {
      expect(screen.getByRole('alert').textContent).toMatch(
        /Not cancelled.*Refresh/,
      );
      request.mockResolvedValueOnce(new Response(null, { status: 503 }));
      fireEvent.click(screen.getByText('Refresh session'));
      await screen.findByText('Request failed. Please try again.');
      expect(screen.queryByText('Send')).toBeNull();
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
        'Hello',
      );
      reply({ items: [] });
      fireEvent.click(screen.getByText('Refresh session'));
      await screen.findByText('No text messages');
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Send' })
          .disabled,
      ).toBe(false);
      expect(request.mock.calls.slice(5).map(([path]) => path)).toEqual([
        '/team/workspaces/sessions/read',
        '/team/workspaces/sessions/read',
      ]);
    } else {
      expect(screen.getByText('Cancelled.')).toBeTruthy();
    }
  },
);

it.each([401, 403, 404])(
  'handles chat status %i without exposing details',
  async (status) => {
    await openReader();
    request.mockResolvedValueOnce(new Response('sensitive', { status }));
    if (status !== 401) reply({ data: [first] });
    sendMessage();
    if (status === 401)
      await waitFor(() => expect(unauthorized).toHaveBeenCalledOnce());
    else {
      await screen.findByRole('alert');
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(screen.queryByText(/Notes/)).toBeNull();
    }
    expect(screen.queryByText(/sensitive/)).toBeNull();
  },
);

it('aborts on back and unmount, ignoring late replies and preserving session drafts', async () => {
  const view = await openReader();
  const chat = deferred<Response>();
  request.mockReturnValueOnce(chat.promise);
  sendMessage();
  reply({ data: [privateSession] });
  fireEvent.click(screen.getByText('Back to sessions'));
  expect(request.mock.calls[3]?.[1]?.signal?.aborted).toBe(true);
  reply({ items: [] });
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('No text messages');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Hello');
  await act(async () => chat.resolve(new Response(null, { status: 401 })));
  expect(unauthorized).not.toHaveBeenCalled();
  request.mockReturnValueOnce(deferred<Response>().promise);
  sendMessage();
  view.unmount();
  expect(request.mock.calls[6]?.[1]?.signal?.aborted).toBe(true);
});

it('sends chat with a v4 request id when crypto.randomUUID is unavailable', async () => {
  const getRandomValues = globalThis.crypto.getRandomValues.bind(
    globalThis.crypto,
  );
  vi.stubGlobal('crypto', { getRandomValues });
  await openReader();
  const chat = deferred<Response>();
  request.mockReturnValueOnce(chat.promise);
  sendMessage('Hello');
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4));
  const [path, init] = request.mock.calls[3]!;
  expect(path).toBe('/team/workspaces/sessions/chat');
  expect(JSON.parse(String(init?.body)).requestId).toMatch(
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
  );
  expect(screen.getByText('Cancel')).toBeTruthy();
});

it('creates empty sessions with a fallback v4 key when crypto.randomUUID is unavailable', async () => {
  const getRandomValues = globalThis.crypto.getRandomValues.bind(
    globalThis.crypto,
  );
  vi.stubGlobal('crypto', { getRandomValues });
  reply({ data: [first] });
  render(panel(false));
  reply({ sessionId: 'created' });
  reply({ data: [{ sessionId: 'created', mine: true, title: 'New' }] });
  fireEvent.click(await screen.findByText('Create empty session'));
  await screen.findByText('New');
  expect(
    JSON.parse(String(request.mock.calls[1]?.[1]?.body)).idempotencyKey,
  ).toMatch(
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
  );
});

it('keeps Send mounted and disabled beside Cancel so repeated activation cannot cancel', async () => {
  await openReader();
  const chat = deferred<Response>();
  request.mockReturnValueOnce(chat.promise);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'Hello' } });
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  fireEvent.click(send);
  await screen.findByRole('button', { name: 'Cancel' });
  expect(send.isConnected).toBe(true);
  expect(screen.getByRole('button', { name: 'Send' })).toBe(send);
  expect(send.disabled).toBe(true);
  fireEvent.click(send);
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/team/workspaces/query',
    '/team/workspaces/sessions/query',
    '/team/workspaces/sessions/read',
    '/team/workspaces/sessions/chat',
  ]);
  reply({ items: [] });
  await act(async () => chat.resolve(Response.json({ saved: true })));
});

it('keeps a committed draft refreshable when the post-save read fails', async () => {
  await openReader();
  request.mockResolvedValueOnce(Response.json({ saved: true }));
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  sendMessage('Committed draft');
  await screen.findByRole('alert');
  expect(screen.getByText('Refresh session')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
    'Committed draft',
  );
  reply({
    items: [
      {
        itemId: 'u1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Committed draft' }],
      },
      {
        itemId: 'a1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Stored reply' }],
      },
    ],
  });
  fireEvent.click(screen.getByText('Refresh session'));
  await screen.findByText('Stored reply');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/team/workspaces/query',
    '/team/workspaces/sessions/query',
    '/team/workspaces/sessions/read',
    '/team/workspaces/sessions/chat',
    '/team/workspaces/sessions/read',
    '/team/workspaces/sessions/read',
  ]);
});

it('restores composer focus after the action control changes', async () => {
  await openReader();
  const chat = deferred<Response>();
  request.mockReturnValueOnce(chat.promise);
  const input = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(input, { target: { value: 'Focus me' } });
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
  send.focus();
  expect(document.activeElement).toBe(send);
  fireEvent.click(send);
  await screen.findByRole('button', { name: 'Cancel' });
  reply({
    items: [
      {
        itemId: 'u1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Focus me' }],
      },
      {
        itemId: 'a1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Focused reply' }],
      },
    ],
  });
  await act(async () => chat.resolve(Response.json({ saved: true })));
  await screen.findByText('Focused reply');
  await waitFor(() => expect(document.activeElement).toBe(input));
});

it('preserves the transcript when conflict refresh fails and clears the committed draft on success', async () => {
  reply({ data: [first] });
  reply({ data: [privateSession] });
  reply({
    items: [
      {
        itemId: 'old',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Old question' }],
      },
    ],
  });
  render(panel(false));
  fireEvent.click(
    await screen.findByRole('button', { name: /View sessions:/ }),
  );
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('Old question');
  const chat = deferred<Response>();
  request.mockReturnValueOnce(chat.promise);
  sendMessage('Committed later');
  request.mockResolvedValueOnce(
    Response.json({ cancelled: true }, { status: 404 }),
  );
  fireEvent.click(screen.getByText('Cancel'));
  await screen.findByText(/Not cancelled/);
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  fireEvent.click(screen.getByText('Refresh session'));
  await screen.findByRole('alert');
  expect(screen.getByText('Old question')).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
    'Committed later',
  );
  request.mockResolvedValueOnce(
    Response.json({
      items: [
        {
          itemId: 'old',
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Old question' }],
        },
        {
          itemId: 'u2',
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Committed later' }],
        },
        {
          itemId: 'a2',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Stored reply' }],
        },
      ],
    }),
  );
  fireEvent.click(screen.getByText('Refresh session'));
  await screen.findByText('Stored reply');
  expect(screen.getByText('Old question')).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled,
  ).toBe(true);
  await act(async () => chat.resolve(new Response(null, { status: 401 })));
});

it('blocks refresh until cancel returns, then reconciles a commit that completed first', async () => {
  await openReader();
  const chat = deferred<Response>();
  request.mockReturnValueOnce(chat.promise);
  sendMessage('Committed later');
  const cancel = deferred<Response>();
  request.mockReturnValueOnce(cancel.promise);
  fireEvent.click(screen.getByText('Cancel'));
  expect(request).toHaveBeenCalledTimes(5);
  expect(screen.queryByText(/Not cancelled/)).toBeNull();
  await act(async () => chat.resolve(Response.json({ saved: true })));
  expect(screen.queryByText(/Not cancelled/)).toBeNull();
  await act(async () =>
    cancel.resolve(Response.json({ error: 'conflict' }, { status: 409 })),
  );
  await screen.findByText(/Not cancelled/);
  reply({
    items: [
      {
        itemId: 'u2',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Committed later' }],
      },
      {
        itemId: 'a2',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Stored reply' }],
      },
    ],
  });
  fireEvent.click(screen.getByText('Refresh session'));
  await screen.findByText('Stored reply');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/team/workspaces/query',
    '/team/workspaces/sessions/query',
    '/team/workspaces/sessions/read',
    '/team/workspaces/sessions/chat',
    '/team/workspaces/sessions/cancel',
    '/team/workspaces/sessions/read',
  ]);
});

it('refreshes after send without moving focus to the heading or dropping paging controls', async () => {
  reply({ data: [first] });
  reply({ data: [privateSession] });
  reply({
    items: [
      {
        itemId: 'old',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Old question' }],
      },
    ],
    hasMore: true,
    nextCursor: 'older',
  });
  render(panel(false));
  fireEvent.click(
    await screen.findByRole('button', { name: /View sessions:/ }),
  );
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('Old question');
  const input = screen.getByRole<HTMLTextAreaElement>('textbox');
  input.focus();
  reply({ saved: true });
  reply({
    items: [
      {
        itemId: 'old',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Old question' }],
      },
      {
        itemId: 'u1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'New question' }],
      },
      {
        itemId: 'a1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'New answer' }],
      },
    ],
    hasMore: true,
    nextCursor: 'older',
  });
  fireEvent.change(input, { target: { value: 'New question' } });
  fireEvent.click(screen.getByText('Send'));
  await screen.findByText('New answer');
  expect(screen.getByText('Load earlier messages')).toBeTruthy();
  expect(document.activeElement).not.toBe(
    screen.getByRole('heading', { level: 3 }),
  );
});

it('allows typing during inference and preserves per-session drafts across Back', async () => {
  await openReader();
  const chat = deferred<Response>();
  request.mockReturnValueOnce(chat.promise);
  sendMessage('Sent first');
  expect(
    screen.getByRole<HTMLTextAreaElement>('textbox').hasAttribute('readOnly'),
  ).toBe(false);
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'Draft next' },
  });
  expect(screen.getByText('10 / 4000')).toBeTruthy();
  reply({
    items: [
      {
        itemId: 'a',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Reply' }],
      },
    ],
  });
  await act(async () => chat.resolve(Response.json({ saved: true })));
  await screen.findByText('Reply');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
    'Draft next',
  );
  reply({ data: [privateSession] });
  fireEvent.click(screen.getByText('Back to sessions'));
  await screen.findByText('Notes');
  reply({ items: [] });
  fireEvent.click(screen.getByText('Read'));
  await screen.findByText('No text messages');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
    'Draft next',
  );
});

it('preserves previously loaded older pages when refreshing after send', async () => {
  reply({ data: [first] });
  reply({ data: [privateSession] });
  reply({
    items: [
      {
        itemId: 'recent',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Recent question' }],
      },
    ],
    hasMore: true,
    nextCursor: 'older',
  });
  render(panel(false));
  fireEvent.click(
    await screen.findByRole('button', { name: /View sessions:/ }),
  );
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('Recent question');
  reply({
    items: [
      {
        itemId: 'older',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Older question' }],
      },
    ],
    hasMore: false,
  });
  fireEvent.click(screen.getByText('Load earlier messages'));
  await screen.findByText('Older question');
  expect(screen.queryByText('Load earlier messages')).toBeNull();
  reply({ saved: true });
  reply({
    items: [
      {
        itemId: 'recent',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Recent question' }],
      },
      {
        itemId: 'new-user',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'New question' }],
      },
      {
        itemId: 'new-ai',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'New answer' }],
      },
    ],
    hasMore: true,
    nextCursor: 'older2',
  });
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'New question' },
  });
  fireEvent.click(screen.getByText('Send'));
  await screen.findByText('New answer');
  expect(screen.getByText('Older question')).toBeTruthy();
  expect(screen.getByText('Recent question')).toBeTruthy();
  expect(screen.queryByText('Load earlier messages')).toBeNull();
});

it('keeps all retained messages when an unpaged window becomes paged after send', async () => {
  const initial = Array.from({ length: 25 }, (_, index) => [
    {
      itemId: `u${index}`,
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: `Q${index}` }],
    },
    {
      itemId: `a${index}`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: `A${index}` }],
    },
  ]).flat();
  reply({ data: [first] });
  reply({ data: [privateSession] });
  reply({ items: initial, hasMore: false });
  render(panel(false));
  fireEvent.click(
    await screen.findByRole('button', { name: /View sessions:/ }),
  );
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('Q0');
  expect(document.querySelectorAll('article')).toHaveLength(50);
  reply({ saved: true });
  reply({
    items: [
      ...initial.slice(2),
      {
        itemId: 'new-user',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Q25' }],
      },
      {
        itemId: 'new-ai',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'A25' }],
      },
    ],
    hasMore: true,
    nextCursor: 'older',
  });
  sendMessage('Q25');
  await screen.findByText('A25');
  expect(document.querySelectorAll('article')).toHaveLength(52);
  expect(screen.getByText('Q0')).toBeTruthy();
  expect(screen.getByText('A0')).toBeTruthy();
  expect(screen.queryByText('Load earlier messages')).toBeNull();
});

it('keeps drafts isolated per session when switching between sessions', async () => {
  const secondSession = {
    ...privateSession,
    sessionId: 's2',
    title: 'Second',
  };
  reply({ data: [first] });
  reply({ data: [privateSession, secondSession] });
  reply({ items: [] });
  render(panel(false));
  fireEvent.click(
    await screen.findByRole('button', { name: /View sessions:/ }),
  );
  fireEvent.click((await screen.findAllByText('Read'))[0]!);
  await screen.findByText('No text messages');
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'Draft one' },
  });
  reply({ data: [privateSession, secondSession] });
  fireEvent.click(screen.getByText('Back to sessions'));
  await screen.findByText('Second');
  reply({ items: [] });
  fireEvent.click(screen.getAllByText('Read')[1]!);
  await screen.findByText('No text messages');
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'Draft two' },
  });
  reply({ data: [privateSession, secondSession] });
  fireEvent.click(screen.getByText('Back to sessions'));
  await screen.findByText('Notes');
  reply({ items: [] });
  fireEvent.click(screen.getAllByText('Read')[0]!);
  await screen.findByText('No text messages');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
    'Draft one',
  );
  reply({ data: [privateSession, secondSession] });
  fireEvent.click(screen.getByText('Back to sessions'));
  await screen.findByText('Second');
  reply({ items: [] });
  fireEvent.click(screen.getAllByText('Read')[1]!);
  await screen.findByText('No text messages');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
    'Draft two',
  );
});

it('associates the text-only hint and counter with the message textarea', async () => {
  await openReader();
  const textarea = screen.getByRole('textbox', { name: 'Message' });
  const hint = screen.getByText(
    'Text only. The local model cannot read files or run tools.',
  );
  const counter = screen.getByText('0 / 4000');
  expect(hint.id).toBeTruthy();
  expect(counter.id).toBeTruthy();
  expect(textarea.getAttribute('aria-describedby')?.split(' ')).toEqual([
    hint.id,
    counter.id,
  ]);
});

it('reconciles a timed-out commit failure by refreshing and clearing a landed draft', async () => {
  await openReader();
  request.mockResolvedValueOnce(
    Response.json({ error: 'chat_failed' }, { status: 502 }),
  );
  reply({
    items: [
      {
        itemId: 'u1',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Hello' }],
      },
      {
        itemId: 'a1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Landed reply' }],
      },
    ],
  });
  sendMessage('Hello');
  await screen.findByText('Landed reply');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled,
  ).toBe(true);
});

it('keeps ordinary chat status 409 retryable after refreshing the transcript', async () => {
  await openReader();
  request.mockResolvedValueOnce(
    Response.json({ error: 'workspace_request_failed' }, { status: 409 }),
  );
  reply({ items: [] });
  sendMessage('Not chattable');
  await screen.findByRole('alert');
  await waitFor(() => expect(request).toHaveBeenCalledTimes(5));
  expect(request.mock.calls[4]?.[0]).toBe('/team/workspaces/sessions/read');
  expect(request.mock.calls.slice(3).map(([path]) => path)).not.toContain(
    '/team/workspaces/query',
  );
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
    'Not chattable',
  );
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled,
  ).toBe(false);
});

it('switches the session read-only when chat reports session_not_chattable', async () => {
  await openReader();
  request.mockResolvedValueOnce(
    Response.json({ error: 'session_not_chattable' }, { status: 409 }),
  );
  reply({ items: [] });
  sendMessage('Not chattable');
  await screen.findByText(/Read only/);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(5));
  expect(request.mock.calls[4]?.[0]).toBe('/team/workspaces/sessions/read');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('No text messages')).toBeTruthy();
});

it('drops stale capabilities and pagination before reloading after a denied read', async () => {
  reply({ data: [first], hasMore: true, nextCursor: 'stale' });
  render(panel(false));
  reply({ data: [{ sessionId: 'mine', mine: true }] });
  fireEvent.click(await screen.findByText('View sessions'));
  const refresh = deferred<Response>();
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  request.mockReturnValueOnce(refresh.promise);
  fireEvent.click(await screen.findByText('Read'));
  await waitFor(() => expect(screen.queryByText('Alpha')).toBeNull());
  expect(screen.queryByText('Create empty session')).toBeNull();
  expect(screen.queryByText('Load more')).toBeNull();
  expect(request.mock.calls.at(-1)?.[1]).not.toHaveProperty('mode');
  expect(request).toHaveBeenLastCalledWith(
    '/team/workspaces/query',
    expect.objectContaining({
      redirect: 'error',
      body: JSON.stringify({ limit: 50 }),
      headers: expect.objectContaining({ Authorization: 'Bearer test' }),
    }),
  );
  await act(async () => refresh.resolve(new Response(null, { status: 403 })));
  expect(request).toHaveBeenCalledTimes(4);
  expect(screen.queryByText('Alpha')).toBeNull();
  expect(screen.getByRole('alert')).toBeTruthy();
  reply({ data: [second] });
  fireEvent.click(screen.getByText('Refresh'));
  await screen.findByText('Beta');
  expect(screen.queryByText('Create empty session')).toBeNull();
});

it('refreshes denied creates without applying a late refresh to another account', async () => {
  reply({ data: [first] });
  const view = render(panel(false));
  const refresh = deferred<Response>();
  request.mockResolvedValueOnce(new Response(null, { status: 403 }));
  request.mockReturnValueOnce(refresh.promise);
  fireEvent.click(await screen.findByText('Create empty session'));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  expect(screen.queryByText('Create empty session')).toBeNull();
  reply({ data: [second] });
  view.rerender(panel(false, 'other'));
  await screen.findByText('Beta');
  expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => refresh.resolve(new Response(null, { status: 401 })));
  expect(unauthorized).not.toHaveBeenCalled();
  expect(screen.getByText('Beta')).toBeTruthy();
});

it('protects admins and owners, saving only explicit changes and using returned grants', async () => {
  await manage();
  expect(request).toHaveBeenNthCalledWith(
    2,
    '/team/users',
    expect.objectContaining({
      method: 'GET',
      headers: { Authorization: 'Bearer test' },
    }),
  );
  expect(request).toHaveBeenNthCalledWith(
    3,
    '/team/workspaces/members/query',
    expect.objectContaining({ body: JSON.stringify({ workspaceId: 'a' }) }),
  );
  expect(screen.getByText('Owner')).toBeTruthy();
  expect(screen.getByText('admin')).toBeTruthy();
  expect(
    screen.queryByRole('button', { name: 'Create empty session' }),
  ).toBeNull();
  expect(document.querySelectorAll('ul[role="list"]')).toHaveLength(2);
  expect(screen.getAllByRole('listitem')).toHaveLength(5);
  expect(screen.getAllByRole('combobox')).toHaveLength(1);
  expect(screen.queryByRole('option', { name: 'Owner' })).toBeNull();
  for (const role of ['OPERATOR', 'NONE', 'READER']) {
    fireEvent.change(screen.getByLabelText('Access: bob'), {
      target: { value: role },
    });
    reply({
      members: role === 'NONE' ? [owner] : [owner, { ...reader, role }],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save: bob' }));
    await screen.findByText('Access saved.');
    expect(request).toHaveBeenLastCalledWith(
      '/team/workspaces/members/set',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ workspaceId: 'a', actorId: 'id-bob', role }),
      }),
    );
    expect(screen.getByLabelText<HTMLSelectElement>('Access: bob').value).toBe(
      role,
    );
  }
  const calls = request.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Save: bob' }));
  expect(request).toHaveBeenCalledTimes(calls);
});

it('keeps focus on save after a role update', async () => {
  await manage();
  fireEvent.change(screen.getByLabelText('Access: bob'), {
    target: { value: 'OPERATOR' },
  });
  reply({ members: [owner, { ...reader, role: 'OPERATOR' }] });
  const save = screen.getByRole('button', { name: 'Save: bob' });
  save.focus();
  fireEvent.click(save);
  await screen.findByText('Access saved.');
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Save: bob' }),
    ),
  );
});

it('leaves focus in another field when a delayed save completes', async () => {
  await manage();
  render(<input aria-label="New member" />);
  const input = screen.getByRole('textbox', { name: 'New member' });
  fireEvent.change(screen.getByLabelText('Access: bob'), {
    target: { value: 'OPERATOR' },
  });
  const pending = deferred<Response>();
  request.mockReturnValueOnce(pending.promise);
  const save = screen.getByRole('button', { name: 'Save: bob' });
  save.focus();
  fireEvent.click(save);
  input.focus();
  await act(async () =>
    pending.resolve(
      Response.json({ members: [{ ...reader, role: 'OPERATOR' }] }),
    ),
  );
  await screen.findByText('Access saved.');
  expect(document.activeElement).toBe(input);
});

it('scopes member details to the selected workspace', async () => {
  reply({ data: [first, second], hasMore: false });
  render(panel());
  reply({ users });
  reply({ members: [owner, reader] });
  fireEvent.click(
    await screen.findByRole('button', { name: /Manage access: Alpha/ }),
  );
  await screen.findByLabelText('Access: bob');
  fireEvent.change(screen.getByLabelText('Access: bob'), {
    target: { value: 'OPERATOR' },
  });
  reply({ users });
  reply({ members: [owner] });
  fireEvent.click(screen.getByRole('button', { name: /Manage access: Beta/ }));
  await screen.findByRole('heading', { name: /Manage access: Beta/ });
  await waitFor(() =>
    expect(screen.getByLabelText<HTMLSelectElement>('Access: bob').value).toBe(
      'NONE',
    ),
  );
});

it('mints create keys without crypto.randomUUID', async () => {
  const cryptoBefore = globalThis.crypto;
  vi.stubGlobal(
    'crypto',
    cryptoBefore?.getRandomValues
      ? { getRandomValues: cryptoBefore.getRandomValues.bind(cryptoBefore) }
      : undefined,
  );
  reply({ data: [first] });
  render(panel(false));
  reply({ sessionId: 'created' });
  reply({ data: [] });
  fireEvent.click(
    await screen.findByRole('button', { name: 'Create empty session' }),
  );
  await screen.findByText('Empty session created: created');
  const create = request.mock.calls.find(
    ([path]) => path === '/team/workspaces/sessions/create',
  );
  const body = JSON.parse(String(create?.[1]?.body));
  expect(body.idempotencyKey).toEqual(expect.any(String));
  expect(body.idempotencyKey.length).toBeGreaterThan(0);
});

it('focuses the selected heading and retains confirmed access after a failed save', async () => {
  await manage();
  expect(document.activeElement).toBe(
    screen.getByRole('heading', { name: /Manage access: Alpha/ }),
  );
  fireEvent.change(screen.getByLabelText('Access: bob'), {
    target: { value: 'NONE' },
  });
  request.mockResolvedValueOnce(new Response(null, { status: 403 }));
  fireEvent.click(screen.getByRole('button', { name: 'Save: bob' }));
  await screen.findByRole('alert');
  expect(screen.getByText('Reader', { selector: 'div' })).toBeTruthy();
  reply({ members: [owner] });
  fireEvent.click(screen.getByRole('button', { name: 'Save: bob' }));
  await screen.findByText('Access saved.');
  expect(screen.queryByText('Reader', { selector: 'div' })).toBeNull();
  expect(unauthorized).not.toHaveBeenCalled();
});

it('ignores late grant JSON after switching workspaces', async () => {
  reply({ data: [first, second] });
  reply({ users });
  const pending = deferred<{ members: object[] }>();
  const response = Response.json({});
  const json = vi.spyOn(response, 'json').mockReturnValue(pending.promise);
  request.mockResolvedValueOnce(response);
  render(panel());
  fireEvent.click(
    await screen.findByRole('button', { name: /Manage access: Alpha/ }),
  );
  await waitFor(() => expect(json).toHaveBeenCalled());
  reply({ users });
  reply({ members: [owner] });
  fireEvent.click(screen.getByRole('button', { name: /Manage access: Beta/ }));
  await screen.findByLabelText('Access: bob');
  await act(async () => pending.resolve({ members: [reader] }));
  expect(screen.getByLabelText<HTMLSelectElement>('Access: bob').value).toBe(
    'NONE',
  );
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows failures without exposing server messages and allows retry', async () => {
  request.mockResolvedValueOnce(new Response('private', { status: 500 }));
  render(panel());
  expect((await screen.findByRole('alert')).textContent).toMatch(
    /^Request failed/,
  );
  reply({ data: [first] });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText('Alpha');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(unauthorized).not.toHaveBeenCalled();
});

it('clears controls on demotion and ignores stale unauthorized responses', async () => {
  const view = await manage();
  const pending = deferred<Response>();
  request.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole('button', { name: /Manage access: Beta/ }));
  reply({ data: [first] });
  view.rerender(panel(false, 'new'));
  await screen.findByText('Alpha');
  await act(async () => pending.resolve(new Response(null, { status: 401 })));
  expect(unauthorized).not.toHaveBeenCalled();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: /Manage access/ })).toBeNull();
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(unauthorized).toHaveBeenCalledTimes(1));
});

it('only offers revocation for a disabled member with access', async () => {
  reply({ data: [first] });
  reply({ users: [{ ...users[2], enabled: false }] });
  reply({ members: [reader] });
  render(panel());
  const manageAccess = await screen.findByRole('button', {
    name: /Manage access/,
  });
  fireEvent.click(manageAccess);
  const revoke = await screen.findByRole('button', { name: 'Revoke: bob' });
  expect(screen.queryByRole('combobox')).toBeNull();
  reply({ members: [] });
  revoke.focus();
  fireEvent.click(revoke);
  await screen.findByText('Access saved.');
  expect(request).toHaveBeenLastCalledWith(
    '/team/workspaces/members/set',
    expect.objectContaining({
      body: JSON.stringify({
        workspaceId: 'a',
        actorId: 'id-bob',
        role: 'NONE',
      }),
    }),
  );
  expect(screen.queryByRole('button', { name: 'Revoke: bob' })).toBeNull();
  expect(document.activeElement).toBe(manageAccess);
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('reuses uncertain creates per workspace until success or explicit rejection', async () => {
  reply({ data: [first, { ...second, canCreateSession: true }] });
  const view = render(panel(false));
  const success = Response.json({ sessionId: 'created' });
  async function create(index: number, result?: Response) {
    const buttons = await screen.findAllByRole('button', {
      name: 'Create empty session',
    });
    if (result) request.mockResolvedValueOnce(result);
    else request.mockRejectedValueOnce(new TypeError('network'));
    const callIndex = request.mock.calls.length;
    fireEvent.click(buttons[index]);
    if (result === success)
      await screen.findByText('Empty session created: created');
    else await screen.findByRole('alert');
    const call = request.mock.calls[callIndex];
    expect(call?.[0]).toBe('/team/workspaces/sessions/create');
    const body = JSON.parse(String(call?.[1]?.body));
    expect(body.workspaceId).toBe(index ? 'b' : 'a');
    expect(body.idempotencyKey).toEqual(expect.any(String));
    return body.idempotencyKey as string;
  }
  const a = await create(0);
  const b = await create(1);
  expect(b).not.toBe(a);
  expect(await create(0, new Response(null, { status: 503 }))).toBe(a);
  expect(await create(0, new Response(null, { status: 408 }))).toBe(a);
  expect(await create(0, new Response('{'))).toBe(a);
  request.mockImplementation(async () => Response.json({ data: [] }));
  expect(await create(0, success)).toBe(a);
  await screen.findByText('No sessions');
  const beforeConflict = request.mock.calls.length;
  expect(await create(1, new Response(null, { status: 409 }))).toBe(b);
  expect(request).toHaveBeenCalledTimes(beforeConflict + 1);
  const retry = await create(1);
  expect(retry).not.toBe(b);
  request.mockImplementation(async () =>
    Response.json({ data: [first, { ...second, canCreateSession: true }] }),
  );
  expect(await create(1, new Response(null, { status: 403 }))).toBe(retry);
  expect(await create(1)).not.toBe(retry);
  const next = await create(0);
  expect(next).not.toBe(a);
  reply({ data: [first] });
  view.rerender(panel(false, 'other'));
  expect(await create(0)).not.toBe(next);
});
