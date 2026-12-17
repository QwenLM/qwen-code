/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tagListener } from '../local-control/listener-identity.js';
import { registerInboxAgentRoutes } from './inbox-agent.js';

const event = {
  id: 'a',
  version: '1',
  kind: 'notice',
  summary: 'one',
  occurredAt: 1,
};
const input = { modelServiceId: 'alpha' };
const answer = { answer: 'Check now', groups: [] };
const servers: Array<ReturnType<express.Application['listen']>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});
async function start(remote = false) {
  const app = express();
  app.use(express.json());
  const events = vi.fn(async () => [event]);
  const models = vi.fn(async () =>
    ['alpha', 'beta'].map((id) => ({ id, label: id })),
  );
  const analyze = vi
    .fn<Parameters<typeof registerInboxAgentRoutes>[1]['analyze']>()
    .mockResolvedValue(answer);
  registerInboxAgentRoutes(app, {
    runtimeToken: 'test',
    strictGate: (_req, _res, next) => next(),
    models,
    events,
    analyze,
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  tagListener(server, { kind: remote ? 'remote-access' : 'primary' });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/daemon/inbox/agent`;
  const request = (body?: unknown, token = 'test', signal?: AbortSignal) =>
    fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
  return { request, events, models, analyze };
}

describe('Inbox Agent HTTP', () => {
  it('requires primary credentials before reading evidence on either method', async () => {
    for (const remote of [false, true]) {
      const { request, events, models, analyze } = await start(remote);
      for (const body of [undefined, input])
        expect((await request(body, remote ? 'test' : 'wrong')).status).toBe(
          403,
        );
      expect(events).not.toHaveBeenCalled();
      expect(models).not.toHaveBeenCalled();
      expect(analyze).not.toHaveBeenCalled();
    }
  });
  it('never infers on read or accepts injected evidence, actions or oversized input', async () => {
    const { request, analyze } = await start();
    const response = await request();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      models: [
        { id: 'alpha', label: 'alpha' },
        { id: 'beta', label: 'beta' },
      ],
      messages: [],
    });
    for (const body of [
      {},
      [],
      { modelServiceId: 'missing' },
      { ...input, events: [] },
      { ...input, action: 'approve' },
      { ...input, question: 1 },
      { ...input, question: 'x'.repeat(2001) },
    ])
      expect((await request(body)).status).toBe(400);
    expect(analyze).not.toHaveBeenCalled();
  });
  it('retains only same-model follow-ups with current evidence', async () => {
    const { request, analyze, events, models } = await start();
    expect(
      await (await request({ ...input, question: 'first' })).json(),
    ).toEqual({ ...answer, events: [event] });
    const messages = [
      { role: 'user', text: 'first' },
      { role: 'assistant', text: answer.answer },
    ];
    expect((await (await request()).json()).messages).toEqual(messages);
    await request({ ...input, question: 'why' });
    expect(analyze.mock.calls[1][0].messages).toEqual(messages);
    await request({ modelServiceId: 'beta' });
    expect(analyze.mock.calls[2][0].messages).toEqual([]);
    models.mockResolvedValue([{ id: 'alpha', label: 'alpha' }]);
    expect((await (await request()).json()).messages).toEqual([]);
    await request(input);
    events.mockResolvedValue([]);
    expect((await (await request()).json()).messages).toEqual([]);
  });
  it('drops in-flight results after authorization changes and sanitizes failures', async () => {
    const { request, analyze, events } = await start();
    analyze.mockImplementationOnce(async () => {
      events.mockResolvedValue([]);
      return answer;
    });
    expect((await request(input)).status).toBe(409);
    events.mockResolvedValue([event]);
    analyze.mockRejectedValueOnce(Error('private'));
    const res = await request(input);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('private');
    expect((await (await request()).json()).messages).toEqual([]);
  });
  it('aborts at the deadline and excludes late answers', async () => {
    const { request, analyze } = await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = new Promise<AbortSignal>((resolve) => {
      analyze.mockImplementationOnce(async ({ signal }) => {
        resolve(signal);
        await once(signal, 'abort');
        return answer;
      });
    });
    const pending = request(input);
    const signal = await started;
    vi.advanceTimersByTime(59999);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    vi.useRealTimers();
    expect((await pending).status).toBe(504);
    expect((await (await request()).json()).messages).toEqual([]);
  });
  it('rejects overlapping requests and aborts on client disconnect', async () => {
    const { request, analyze } = await start();
    const controller = new AbortController();
    analyze.mockImplementationOnce(async ({ signal }) => {
      await once(signal, 'abort');
      return answer;
    });
    const pending = request(input, 'test', controller.signal);
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce());
    const { signal } = analyze.mock.calls[0][0];
    expect((await request(input)).status).toBe(429);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    expect((await (await request()).json()).messages).toEqual([]);
  });
});
