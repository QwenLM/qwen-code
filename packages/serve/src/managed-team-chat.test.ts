/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { createTeamChat } from './managed-team-chat.js';
import type { TeamTextModel } from './managed-team-text-model.js';
import type { TeamUser } from './managed-team-users.js';

const member: TeamUser = {
  actorId: randomUUID(),
  username: 'alice',
  role: 'MEMBER',
  enabled: true,
};
const session = { workspaceId: 'ws', sessionId: randomUUID() };
const scope = { ...session, requestId: randomUUID() };
const input = { ...scope, text: ' hello ' };
const history = {
  version: 'v1',
  messages: [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi', extra: 'private' },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup() {
  const resolve = vi.fn((token: string): TeamUser | undefined => {
    if (token === 'admin') return { ...member, role: 'ADMIN' };
    if (token === 'alice' || token === 'second') return member;
    return undefined;
  });
  const model = vi.fn<TeamTextModel>().mockResolvedValue('answer');
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (url) =>
      Response.json(
        String(url).endsWith('chat-context')
          ? history
          : { saved: true, extra: 'private' },
      ),
    );
  const chat = createTeamChat(() => ({ id: 'default', run: model }), resolve, {
    javaUrl: 'http://127.0.0.1:1234',
    signingKey: 'test',
    tenantId: 'tenant',
    actorId: randomUUID(),
    agentId: 'agent',
  });
  const audit = vi.fn();
  const api = request(
    express()
      .use(express.json())
      .use(
        '/team',
        (_req, res, next) => {
          res.on('finish', () => audit(res.locals));
          next();
        },
        chat.router,
      ),
  );
  const post = (route: string, body: object, token = 'alice') =>
    api
      .post(`/team/workspaces/sessions/${route}`)
      .auth(token, { type: 'bearer' })
      .send(body);
  return { ...chat, post, model, resolve, fetch, audit };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('signs only the two scoped payloads and passes only plain messages to the model', async () => {
  const { post, fetch, model, audit } = setup();
  const text = '😀'.repeat(2000);
  await post('chat', { ...input, text }).expect(200, { saved: true });
  expect(model).toHaveBeenCalledWith(
    [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: text },
    ],
    expect.any(AbortSignal),
  );
  expect(
    fetch.mock.calls.map(([url, init]) => {
      expect(init).toMatchObject({
        method: 'POST',
        redirect: 'error',
        headers: {
          'X-Qwen-Actor-Id': member.actorId,
          'X-Qwen-Tenant-Id': 'tenant',
          'X-Qwen-Signature': expect.stringMatching(/^v1=/),
        },
      });
      return [String(url), JSON.parse(String(init?.body))];
    }),
  ).toEqual([
    [
      'http://127.0.0.1:1234/internal/managed-workspaces/v1/sessions/chat-context',
      session,
    ],
    [
      'http://127.0.0.1:1234/internal/managed-workspaces/v1/sessions/chat-commit',
      { ...session, version: 'v1', input: text, reply: 'answer' },
    ],
  ]);
  expect(audit).toHaveBeenCalledWith({
    teamActorId: member.actorId,
    teamWorkspaceId: 'ws',
  });
});

it('rejects non-members, invalid scopes, extra fields and overlong UTF-16 input', async () => {
  const { post, fetch } = setup();
  for (const route of ['chat', 'cancel']) {
    const body = route === 'chat' ? input : scope;
    await post(route, body, 'missing').expect(401);
    await post(route, body, 'admin').expect(403);
    for (const patch of [
      { workspaceId: ' ' },
      { requestId: 'x' },
      { sessionId: 'x' },
      { actorId: 'x' },
    ]) {
      await post(route, { ...body, ...patch }).expect(400);
    }
  }
  await post('cancel', input).expect(400);
  await post('chat', scope).expect(400);
  for (const text of ['', 1, '😀'.repeat(2000) + 'a'])
    await post('chat', { ...scope, text }).expect(400);
  expect(fetch).not.toHaveBeenCalled();
});

it('locks the session and requires the exact login and scope to cancel even a late model result', async () => {
  const { post, model, fetch } = setup();
  const pending = deferred<string>();
  model.mockReturnValue(pending.promise);
  const running = post('chat', input).then((r) => r.status);
  await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
  await post('chat', {
    ...input,
    sessionId: session.sessionId.toUpperCase(),
    requestId: randomUUID(),
  }).expect(409);
  await post('cancel', scope, 'second').expect(404);
  for (const patch of [
    { workspaceId: 'other' },
    { sessionId: randomUUID() },
    { requestId: randomUUID() },
  ]) {
    await post('cancel', { ...scope, ...patch }).expect(404);
  }
  const signal = model.mock.calls[0][1];
  expect(signal.aborted).toBe(false);
  await post('cancel', scope).expect(200, { cancelled: true });
  expect(signal.aborted).toBe(true);
  pending.resolve('late');
  expect(await running).toBe(409);
  expect(fetch).toHaveBeenCalledOnce();
  await post('chat', input).expect(200);
});

it('drops the oldest complete pairs when long replies exceed the wire budget', async () => {
  const { post, model, fetch } = setup();
  const messages = [1, 2, 3].flatMap((n) => [
    { role: 'user', content: String(n) },
    { role: 'assistant', content: '汉'.repeat(16000) },
  ]);
  fetch.mockResolvedValueOnce(Response.json({ version: 'v1', messages }));
  await post('chat', input).expect(200);
  expect(model.mock.calls[0][0]).toEqual([
    ...messages.slice(2),
    { role: 'user', content: input.text },
  ]);
});

it('cancels only a removed model for the affected member', async () => {
  const { post, model, revokeModels, fetch } = setup();
  const pending = deferred<string>();
  model.mockReturnValue(pending.promise);
  const running = post('chat', input).then((r) => r.status);
  await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
  revokeModels('other', []);
  revokeModels(member.actorId, ['default']);
  expect(model.mock.calls[0][1].aborted).toBe(false);
  revokeModels(member.actorId, []);
  expect(model.mock.calls[0][1].aborted).toBe(true);
  pending.resolve('late');
  expect(await running).toBe(409);
  expect(fetch).toHaveBeenCalledOnce();
});

it('only cancels the specific login on logout', async () => {
  const { post, model, logout } = setup();
  const pending = deferred<string>();
  model.mockReturnValue(pending.promise);
  const running = post('chat', input).then((r) => r.status);
  await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
  logout('second');
  expect(model.mock.calls[0][1].aborted).toBe(false);
  logout('alice');
  expect(model.mock.calls[0][1].aborted).toBe(true);
  pending.resolve('late');
  expect(await running).toBe(409);
});

it('rechecks identity before dispatch and again before commit', async () => {
  const { post, resolve, model, fetch } = setup();
  resolve.mockReturnValueOnce(member).mockReturnValueOnce(undefined);
  await post('chat', input).expect(401);
  expect(model).not.toHaveBeenCalled();
  model.mockImplementationOnce(async () => {
    resolve.mockReturnValue({ ...member, actorId: randomUUID() });
    return 'private';
  });
  await post('chat', input).expect(401);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('aborts context reads on matching workspace revocation only', async () => {
  const { post, fetch, model, revoke } = setup();
  const pending = deferred<Response>();
  fetch.mockReturnValueOnce(pending.promise);
  const running = post('chat', input).then((r) => r.status);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const signal = fetch.mock.calls[0][1]?.signal;
  revoke('other');
  revoke(member.actorId, 'other');
  expect(signal?.aborted).toBe(false);
  revoke(member.actorId, 'ws');
  expect(signal?.aborted).toBe(true);
  pending.resolve(Response.json(history));
  expect(await running).toBe(409);
  expect(model).not.toHaveBeenCalled();
});

it('caps all sessions, aborts pending models on close and stops admission', async () => {
  const { post, model, close, fetch } = setup();
  model.mockImplementation(
    (_messages, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('private')));
      }),
  );
  const running = Promise.all(
    Array.from({ length: 8 }, () =>
      post('chat', { ...input, sessionId: randomUUID() }).then((r) => r.status),
    ),
  );
  await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(8));
  await post('chat', input).expect(429);
  close();
  expect(await running).toEqual(Array(8).fill(409));
  await post('chat', input).expect(503);
  expect(fetch).toHaveBeenCalledTimes(8);
});

it('aborts the model on client disconnect', async () => {
  const { post, model, fetch } = setup();
  const pending = deferred<string>();
  model.mockReturnValue(pending.promise);
  const req = post('chat', input);
  req.end(() => {});
  await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
  req.abort();
  await vi.waitFor(() => expect(model.mock.calls[0][1].aborted).toBe(true));
  pending.resolve('late');
  expect(fetch).toHaveBeenCalledOnce();
});

it('does not claim cancellation or interrupt an in-flight commit', async () => {
  const { post, fetch, revoke, close } = setup();
  const pending = deferred<Response>();
  fetch
    .mockResolvedValueOnce(Response.json(history))
    .mockReturnValueOnce(pending.promise);
  const running = post('chat', input).then((r) => r.status);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await post('cancel', scope).expect(409);
  revoke(member.actorId);
  close();
  expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(false);
  pending.resolve(Response.json({ saved: true }));
  expect(await running).toBe(200);
});

it('fails closed on invalid history, backend conflicts, model errors and invalid receipts', async () => {
  const { post, fetch, model } = setup();
  fetch.mockResolvedValueOnce(
    Response.json({
      version: 'v1',
      messages: [{ role: 'system', content: 'private' }],
    }),
  );
  await post('chat', input).expect(502, { error: 'chat_failed' });
  expect(model).not.toHaveBeenCalled();
  model.mockRejectedValueOnce(new Error('private'));
  await post('chat', input).expect(502, { error: 'chat_failed' });
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch
    .mockResolvedValueOnce(Response.json(history))
    .mockResolvedValueOnce(
      Response.json({ detail: 'private' }, { status: 409 }),
    );
  await post('chat', input).expect(409, { error: 'workspace_request_failed' });
  fetch
    .mockResolvedValueOnce(Response.json(history))
    .mockResolvedValueOnce(Response.json({ saved: false }));
  await post('chat', input).expect(502, { error: 'chat_failed' });
});
