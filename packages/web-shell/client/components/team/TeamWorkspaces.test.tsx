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
