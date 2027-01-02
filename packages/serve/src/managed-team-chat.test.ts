/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac, randomUUID } from 'node:crypto';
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
  const actors: Record<string, TeamUser> = {
    alice: member,
    second: member,
    bob: { ...member, actorId: randomUUID(), username: 'bob' },
    carol: { ...member, actorId: randomUUID(), username: 'carol' },
    dave: { ...member, actorId: randomUUID(), username: 'dave' },
    eve: { ...member, actorId: randomUUID(), username: 'eve' },
  };
  const resolve = vi.fn((token: string): TeamUser | undefined => {
    if (token === 'admin') return { ...member, role: 'ADMIN' };
    return actors[token];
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
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);
  const available = vi.fn(() => [{ id: 'default', model: 'default' }]);
  const chat = createTeamChat(
    () => ({ id: 'default', run: model }),
    resolve,
    {
      javaUrl: 'http://127.0.0.1:1234',
      signingKey: 'test',
      tenantId: 'tenant',
      actorId: randomUUID(),
      agentId: 'agent',
    },
    available,
  );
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
  return { ...chat, post, model, resolve, fetch, audit, stderr, available };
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
      const headers = new Headers(init?.headers);
      const path = new URL(String(url)).pathname;
      const timestamp = headers.get('X-Qwen-Signature-Timestamp')!;
      const body = Buffer.from(String(init?.body ?? ''));
      const canonical = [
        'qwen-broker-auth-v1',
        'POST',
        path,
        '',
        'tenant',
        member.actorId,
        timestamp,
        createHash('sha256').update(body).digest('hex'),
        '',
      ].join('\n');
      expect(headers.get('X-Qwen-Tenant-Id')).toBe('tenant');
      expect(headers.get('X-Qwen-Actor-Id')).toBe(member.actorId);
      expect(headers.get('X-Qwen-Signature')).toBe(
        `v1=${createHmac('sha256', 'test').update(canonical).digest('hex')}`,
      );
      expect(init).toMatchObject({
        method: 'POST',
        redirect: 'error',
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
  for (const text of ['', 1, '\u200b', '😀'.repeat(2000) + 'a'])
    await post('chat', { ...scope, text }).expect(400);
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects lone surrogates and Java whitespace on input before inference and on reply before commit', async () => {
  const { post, fetch, model } = setup();
  for (const text of ['\ud800', '\u001c', '\u001c \u001f']) {
    await post('chat', { ...scope, text }).expect(400, {
      error: 'invalid_input',
    });
  }
  expect(model).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  for (const reply of ['\ud800', '\u001c', '\u001c \u001f']) {
    model.mockResolvedValueOnce(reply);
    await post('chat', input).expect(502, { error: 'chat_failed' });
  }
  expect(model).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(
    fetch.mock.calls.every(([url]) => String(url).endsWith('chat-context')),
  ).toBe(true);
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
  await new Promise((resolve) => setTimeout(resolve, 0));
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

it('keeps context when the history tail is not an assistant-paired pair and fails closed when it cannot fit', async () => {
  const { post, model, fetch } = setup();
  const tail = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'reply' },
    { role: 'user', content: 'latest question' },
  ];
  fetch.mockResolvedValueOnce(Response.json({ version: 'v1', messages: tail }));
  await post('chat', input).expect(200);
  expect(model.mock.calls[0][0]).toEqual([
    ...tail,
    { role: 'user', content: input.text },
  ]);
  fetch.mockReset();
  model.mockClear();
  fetch.mockResolvedValueOnce(
    Response.json({
      version: 'v1',
      messages: [{ role: 'user', content: 'x'.repeat(130_000) }],
    }),
  );
  await post('chat', input).expect(502, { error: 'chat_failed' });
  expect(model).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});

it('cancels only a removed model for the affected member', async () => {
  const { post, model, revokeModels, fetch, available } = setup();
  const pending = deferred<string>();
  model.mockReturnValue(pending.promise);
  const running = post('chat', input).then((response) => response);
  await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
  revokeModels('other', []);
  revokeModels(member.actorId, ['default']);
  expect(model.mock.calls[0][1].aborted).toBe(false);
  available.mockReturnValue([{ id: 'other', model: 'other' }]);
  revokeModels(member.actorId, []);
  expect(model.mock.calls[0][1].aborted).toBe(true);
  pending.resolve('late');
  expect(await running).toMatchObject({
    status: 403,
    body: {
      error: 'model_not_allowed',
      models: [{ id: 'other', model: 'other' }],
    },
  });
  expect(fetch).toHaveBeenCalledOnce();
});

it('only aborts the specific login on logout and never commits a late model reply', async () => {
  const { post, model, fetch, logout } = setup();
  const pending = deferred<string>();
  model.mockReturnValue(pending.promise);
  const running = post('chat', input).then((r) => r.status);
  await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
  logout('second');
  expect(model.mock.calls[0][1].aborted).toBe(false);
  logout('alice');
  expect(model.mock.calls[0][1].aborted).toBe(true);
  pending.resolve('late');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await running).toBe(401);
  expect(fetch).toHaveBeenCalledOnce();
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
  const running = post('chat', input).then((r) => r);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const signal = fetch.mock.calls[0][1]?.signal;
  revoke('other');
  revoke(member.actorId, 'other');
  expect(signal?.aborted).toBe(false);
  revoke(member.actorId, 'ws');
  expect(signal?.aborted).toBe(true);
  pending.resolve(Response.json(history));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const revoked = await running;
  expect(revoked.status).toBe(409);
  expect(revoked.body).toEqual({ error: 'session_not_chattable' });
  expect(model).not.toHaveBeenCalled();
});

it('caps chats per actor before the global cap and aborts pending models on close', async () => {
  const { post, model, close, fetch } = setup();
  model.mockImplementation(
    (_messages, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('private')));
      }),
  );
  const running = [
    post('chat', { ...input, sessionId: randomUUID() }, 'alice').then(
      (r) => r.status,
    ),
    post('chat', { ...input, sessionId: randomUUID() }, 'alice').then(
      (r) => r.status,
    ),
  ];
  await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(2));
  await post('chat', { ...input, sessionId: randomUUID() }, 'alice').expect(
    429,
  );
  for (const token of ['bob', 'carol', 'dave']) {
    running.push(
      post('chat', { ...input, sessionId: randomUUID() }, token).then(
        (r) => r.status,
      ),
    );
  }
  for (const token of ['bob', 'carol', 'dave']) {
    running.push(
      post('chat', { ...input, sessionId: randomUUID() }, token).then(
        (r) => r.status,
      ),
    );
  }
  await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(8));
  await post('chat', { ...input, sessionId: randomUUID() }, 'eve').expect(429);
  await close();
  expect(await Promise.all(running)).toEqual(Array(8).fill(503));
  expect(fetch).toHaveBeenCalledTimes(8);
  await post('chat', { ...input, sessionId: randomUUID() }, 'eve').expect(503);
});

it('aborts the model on client disconnect without committing a late reply', async () => {
  const { post, model, fetch } = setup();
  const pending = deferred<string>();
  model.mockReturnValue(pending.promise);
  const req = post('chat', input);
  req.end(() => {});
  await vi.waitFor(() => expect(model).toHaveBeenCalledOnce());
  req.abort();
  await vi.waitFor(() => expect(model.mock.calls[0][1].aborted).toBe(true));
  pending.resolve('late');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fetch).toHaveBeenCalledOnce();
});

it('waits for an in-flight commit before returning 409 conflict on cancel, and close drains it', async () => {
  const { post, fetch, revoke, close, resolve, audit } = setup();
  const pending = deferred<Response>();
  fetch
    .mockResolvedValueOnce(Response.json(history))
    .mockReturnValueOnce(pending.promise);
  const running = post('chat', input).then((r) => r.status);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  resolve.mockClear();
  const cancelling = Promise.resolve(post('cancel', scope));
  await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
  expect(audit).not.toHaveBeenCalled();
  revoke(member.actorId);
  let drained = false;
  const closing = close().then(() => {
    drained = true;
  });
  await post('chat', { ...input, sessionId: randomUUID() }).expect(503);
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(false);
  pending.resolve(Response.json({ saved: true }));
  expect(await running).toBe(200);
  const cancelled = await cancelling;
  expect(cancelled.status).toBe(409);
  expect(cancelled.body).toEqual({ error: 'conflict' });
  await closing;
  expect(drained).toBe(true);
});

it('applies a 15 second timeout signal to backend context and commit requests', async () => {
  const { post, fetch, model } = setup();
  const timeout = new AbortController();
  const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
  fetch.mockImplementation(async (url, init) => {
    if (String(url).endsWith('chat-context')) return Response.json(history);
    return new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('aborted', 'AbortError')),
      );
    });
  });
  const running = post('chat', input).then((r) => r.status);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(spy).toHaveBeenCalledWith(15000);
  expect(model).toHaveBeenCalledOnce();
  timeout.abort();
  expect(await running).toBe(502);
});

it('logs prompt-free stage diagnostics for genuine failures', async () => {
  const { post, fetch, model, stderr } = setup();
  fetch.mockResolvedValueOnce(
    Response.json({
      version: 'v1',
      messages: [{ role: 'system', content: 'private prompt' }],
    }),
  );
  await post('chat', { ...scope, text: 'secret prompt' }).expect(502, {
    error: 'chat_failed',
  });
  expect(model).not.toHaveBeenCalled();
  model.mockRejectedValueOnce(new Error('private prompt'));
  await post('chat', { ...scope, text: 'secret prompt' }).expect(502, {
    error: 'chat_failed',
  });
  const logs = stderr.mock.calls.map(([line]) => String(line)).join('\n');
  expect(logs).toContain('stage=parse');
  expect(logs).toContain('stage=model');
  expect(logs).not.toContain('secret prompt');
  expect(logs).not.toContain('private prompt');
});

it('keeps the 502 contract when diagnostics cannot write to stderr', async () => {
  const { post, model, stderr } = setup();
  model.mockRejectedValueOnce(new Error('private failure'));
  stderr.mockImplementation(() => {
    throw new Error('EPIPE');
  });
  await post('chat', input).expect(502, { error: 'chat_failed' });
});

it('maps upstream control-plane 401s to a generic 502 without invalidating the member session', async () => {
  const { post, fetch, model, stderr } = setup();
  fetch.mockResolvedValueOnce(
    Response.json({ detail: 'private' }, { status: 401 }),
  );
  await post('chat', { ...scope, text: 'secret prompt' }).expect(502, {
    error: 'chat_failed',
  });
  expect(model).not.toHaveBeenCalled();
  fetch
    .mockResolvedValueOnce(Response.json(history))
    .mockResolvedValueOnce(new Response('private', { status: 401 }));
  await post('chat', { ...scope, text: 'secret prompt' }).expect(502, {
    error: 'chat_failed',
  });
  const logs = stderr.mock.calls.map(([line]) => String(line)).join('\n');
  expect(logs).toContain('stage=context upstream_status=401');
  expect(logs).toContain('stage=commit upstream_status=401');
  expect(logs).not.toContain('secret prompt');
  expect(logs).not.toContain('private');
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

it('propagates only session_not_chattable from 409 backend errors', async () => {
  const { post, fetch } = setup();
  fetch.mockResolvedValueOnce(Response.json(history)).mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: 'session_not_chattable',
          message: 'private',
          detail: 'secret',
        },
      },
      { status: 409 },
    ),
  );
  await post('chat', input).expect(409, {
    error: 'session_not_chattable',
  });
  fetch
    .mockResolvedValueOnce(Response.json(history))
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'message_projection_pending', message: 'private' } },
        { status: 409 },
      ),
    );
  await post('chat', input).expect(409, {
    error: 'workspace_request_failed',
  });
});
