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
function open(allowChat?: boolean, language: 'en' | 'zh-CN' = 'en') {
  render(
    <I18nProvider language={language}>
      <TeamSessions
        workspaceId="a"
        displayName="Alpha"
        allowChat={allowChat}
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

const models = [
  { id: 'a', model: 'Fast' },
  { id: 'b', model: 'Large' },
];

it.each([true, false, undefined])(
  'uses the current chat capability after stopping sharing (%s)',
  async (canChat) => {
    vi.stubGlobal('confirm', () => true);
    reply({ data: [{ ...mine, shared: true, canChat: false }] });
    open(true);
    reply({
      shared: false,
      canChat,
      ...(canChat ? { models } : {}),
    });
    fireEvent.click(await screen.findByText('Stop sharing'));
    await screen.findByText('Mine · Private');
    reply({ items: [] });
    fireEvent.click(screen.getByText('Read'));
    await screen.findByText('No text messages');
    expect(!!screen.queryByRole('textbox')).toBe(canChat === true);
    expect(!!screen.queryByLabelText('Model')).toBe(canChat === true);
  },
);

it('renders localized text chat controls only when private session chat is allowed', async () => {
  reply({ data: [{ ...mine, canChat: true }] });
  open(true, 'zh-CN');
  reply({ items: [] });
  fireEvent.click(await screen.findByText('阅读'));
  await screen.findByText('暂无文本消息');
  expect(screen.queryByText(/只读/)).toBeNull();
  expect(
    screen.getByText('仅文本，本机模型，无法读取文件或执行工具'),
  ).toBeTruthy();
  expect(screen.getByLabelText('消息')).toBeTruthy();
  expect(screen.getByRole('button', { name: '发送' })).toBeTruthy();
});

async function openChat(catalog?: typeof models) {
  reply({ data: [{ ...mine, canChat: true, models: catalog }] });
  open(true);
  reply({ items: [] });
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('No text messages');
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'Hello' },
  });
}

it('defaults to the first model, sends the chosen id and refreshes usage even after a failed save', async () => {
  await openChat(models);
  const usage = vi.fn();
  window.addEventListener('qwen-team-usage', usage, { once: true });
  const select = screen.getByLabelText<HTMLSelectElement>('Model');
  expect(select.value).toBe('a');
  reply({ saved: false });
  reply({ items: [] });
  fireEvent.click(screen.getByText('Send'));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(4));
  await screen.findByRole('alert');
  expect(JSON.parse(String(request.mock.calls[2]![1]?.body)).modelId).toBe('a');
  expect(usage).toHaveBeenCalledOnce();
  usage.mockClear();
  window.addEventListener('qwen-team-usage', usage, { once: true });
  fireEvent.change(select, { target: { value: 'b' } });
  reply({ saved: true });
  reply({ items: [] });
  fireEvent.click(screen.getByText('Send'));
  await screen.findByText('No text messages');
  expect(request.mock.calls[4]![0]).toBe('/team/workspaces/sessions/chat');
  expect(JSON.parse(String(request.mock.calls[4]![1]?.body))).toEqual({
    workspaceId: 'a',
    sessionId: 's1',
    requestId: expect.any(String),
    text: 'Hello',
    modelId: 'b',
  });
  expect(select.value).toBe('b');
  expect(usage).toHaveBeenCalledOnce();
});

it('keeps focus in the composer when Send swaps to Cancel', async () => {
  await openChat(models);
  request.mockImplementationOnce(() => new Promise(() => {}));
  const input = screen.getByLabelText<HTMLTextAreaElement>('Message');
  fireEvent.change(input, { target: { value: 'Hello' } });
  const send = screen.getByRole('button', { name: 'Send' });
  send.focus();
  fireEvent.click(send);
  await screen.findByRole('button', { name: 'Cancel' });
  expect(document.activeElement).toBe(input);
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  cancel.focus();
  reply({ cancelled: true });
  fireEvent.click(cancel);
  await screen.findByText('Cancelled.');
  expect(document.activeElement).toBe(input);
});

it('omits modelId on cancellation even for a model-specific chat', async () => {
  await openChat(models);
  request.mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.click(screen.getByText('Send'));
  const { requestId } = JSON.parse(String(request.mock.calls[2]![1]?.body));
  reply({ cancelled: true });
  fireEvent.click(screen.getByText('Cancel'));
  await screen.findByText('Cancelled.');
  expect(request).toHaveBeenLastCalledWith(
    '/team/workspaces/sessions/cancel',
    expect.objectContaining({
      body: JSON.stringify({ workspaceId: 'a', sessionId: 's1', requestId }),
    }),
  );
});

it('keeps the private session and draft when a model is revoked', async () => {
  await openChat(models);
  request.mockResolvedValueOnce(
    Response.json(
      { error: 'model_not_allowed', models: [models[1]] },
      { status: 403 },
    ),
  );
  fireEvent.click(screen.getByText('Send'));
  await screen.findByRole('alert');
  expect(unauthorized).not.toHaveBeenCalled();
  expect(revoked).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(3);
  expect(screen.getByLabelText<HTMLSelectElement>('Model').value).toBe('b');
  expect(screen.getByLabelText<HTMLTextAreaElement>('Message').value).toBe(
    'Hello',
  );
  reply({ saved: true });
  reply({
    items: [
      {
        itemId: 'u',
        role: 'user',
        content: [{ type: 'input_text', text: 'Hello' }],
      },
      {
        itemId: 'a',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Saved reply' }],
      },
    ],
  });
  fireEvent.click(screen.getByText('Send'));
  await screen.findByText('Saved reply');
  expect(screen.getByLabelText<HTMLTextAreaElement>('Message').value).toBe('');
  expect(JSON.parse(String(request.mock.calls[3]?.[1]?.body))).toMatchObject({
    modelId: 'b',
    text: 'Hello',
  });
});

it('preserves the legacy chat body when models are absent', async () => {
  await openChat();
  expect(screen.queryByRole('combobox')).toBeNull();
  reply({ saved: true });
  reply({ items: [] });
  fireEvent.click(screen.getByText('Send'));
  await screen.findByText('No text messages');
  expect(
    JSON.parse(String(request.mock.calls[2]![1]?.body)),
  ).not.toHaveProperty('modelId');
});

it('does not enable chat for shared sessions with models', async () => {
  reply({ data: [{ ...mine, shared: true, canChat: true, models }] });
  open(true);
  reply({ items: [] });
  fireEvent.click(await screen.findByText('Read'));
  await screen.findByText('No text messages');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it.each([
  { action: 'chat', reopen: false, edit: false },
  { action: 'cancel', reopen: false, edit: false },
  { action: 'chat', reopen: true, edit: false },
  { action: 'cancel', reopen: true, edit: true },
])(
  'requires a successful read after losing the $action response (reopen=$reopen, edit=$edit)',
  async ({ action, reopen, edit }) => {
    const list = { data: [{ ...mine, canChat: true }] };
    reply(list);
    reply({ items: [] });
    open(true);
    fireEvent.click(await screen.findByText('Read'));
    await screen.findByText('No text messages');
    const input = screen.getByRole<HTMLTextAreaElement>('textbox');
    fireEvent.change(input, { target: { value: 'Hello' } });
    if (action === 'cancel') reply({ saved: true });
    request.mockRejectedValueOnce(new TypeError('offline'));
    request.mockResolvedValueOnce(new Response(null, { status: 503 }));
    fireEvent.click(screen.getByText('Send'));
    if (action === 'cancel') {
      fireEvent.click(screen.getByText('Cancel'));
      fireEvent.click(await screen.findByText('Refresh session'));
    }
    await screen.findByText('Request failed. Please try again.');
    expect(input.value).toBe('Hello');
    expect(screen.queryByText('Send')).toBeNull();
    if (edit) fireEvent.change(input, { target: { value: 'Next draft' } });
    if (reopen) {
      reply(list);
      fireEvent.click(screen.getByText('Back to sessions'));
      request.mockResolvedValueOnce(new Response(null, { status: 503 }));
      fireEvent.click(await screen.findByText('Read'));
      await screen.findByText('Request failed. Please try again.');
      expect(screen.queryByText('Send')).toBeNull();
    }
    reply({
      items: [
        {
          itemId: 'u',
          role: 'user',
          content: [{ type: 'input_text', text: 'Hello' }],
        },
        {
          itemId: 'a',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Saved reply' }],
        },
      ],
    });
    fireEvent.click(screen.getByText('Refresh session'));
    await screen.findByText('Saved reply');
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe(
      edit ? 'Next draft' : '',
    );
    expect(
      request.mock.calls.filter(([url]) => String(url).endsWith('/chat')),
    ).toHaveLength(1);
    expect(request.mock.calls.slice(-2).map(([url]) => url)).toEqual([
      '/team/workspaces/sessions/read',
      '/team/workspaces/sessions/read',
    ]);
  },
);

it('ignores a superseded chat error response while its body resolves', async () => {
  await openChat(models);
  let resolveBody!: (body: unknown) => void;
  const body = new Promise<unknown>((resolve) => {
    resolveBody = resolve;
  });
  request.mockResolvedValueOnce({
    status: 403,
    ok: false,
    json: () => body,
  } as unknown as Response);
  fireEvent.click(screen.getByText('Send'));
  await screen.findByRole('button', { name: 'Cancel' });
  reply({ cancelled: true });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await screen.findByText('Cancelled.');
  resolveBody({ error: 'forbidden' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(revoked).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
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
