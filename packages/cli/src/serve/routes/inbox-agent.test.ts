/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as model from '../inbox/conversation-model.js';
import { tagListener } from '../local-control/listener-identity.js';
import { registerInboxAgentRoutes } from './inbox-agent.js';

const event = {
  id: 'a',
  version: '1',
  kind: 'notice',
  summary: 'one',
  occurredAt: 1,
};
const input = { modelServiceId: 'alpha(openai)' };
const answer = {
  answer: 'Check now',
  groups: [
    {
      title: 'Review',
      reason: 'Required',
      disposition: 'human',
      eventIds: ['a'],
    },
  ],
};
const servers: Array<ReturnType<express.Application['listen']>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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
  const events = vi.fn(() => [event]);
  const env = { TEST_TOKEN: 'fixture' };
  const config = vi.fn(() => ({
    env,
    modelProviders: {
      openai: ['alpha', 'beta'].map((id) => ({
        id,
        name: id,
        baseUrl: 'https://example.invalid/v1',
        envKey: 'TEST_TOKEN',
      })),
    },
  }));
  const analyze = vi
    .spyOn(model, 'complete')
    .mockResolvedValue(JSON.stringify(answer));
  registerInboxAgentRoutes(app, {
    runtimeToken: 'test',
    strictGate: (_req, _res, next) => next(),
    config,
    events,
    registry: { list: () => [], getByWorkspaceId: () => undefined },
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
  return { request, events, config, env, analyze };
}

describe('Inbox Agent HTTP', () => {
  it('requires primary credentials before reading evidence on either method', async () => {
    for (const remote of [false, true]) {
      const { request, events, config, analyze } = await start(remote);
      for (const body of [undefined, input])
        expect((await request(body, remote ? 'test' : 'wrong')).status).toBe(
          403,
        );
      expect(events).not.toHaveBeenCalled();
      expect(config).not.toHaveBeenCalled();
      expect(analyze).not.toHaveBeenCalled();
    }
  });
  it('never infers on read or accepts injected evidence, actions or oversized input', async () => {
    const { request, analyze } = await start();
    const response = await request();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      models: [
        { id: input.modelServiceId, label: 'alpha' },
        { id: 'beta(openai)', label: 'beta' },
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
  it('retains only same-model follow-ups with current evidence and credential', async () => {
    const { request, analyze, events, env } = await start();
    expect(
      await (await request({ ...input, question: 'first' })).json(),
    ).toEqual({ ...answer, events: [event], reset: true });
    const messages = [
      { role: 'user', text: 'first' },
      { role: 'assistant', text: answer.answer },
    ];
    expect((await (await request()).json()).messages).toEqual(messages);
    const follow = await (await request({ ...input, question: 'why' })).json();
    expect(follow.reset).toBe(false);
    expect(analyze.mock.calls[1][1].slice(0, -1)).toEqual(
      messages.map(({ role, text }) => ({ role, content: text })),
    );
    expect(
      (await (await request({ modelServiceId: 'beta(openai)' })).json()).reset,
    ).toBe(true);
    expect(analyze.mock.calls[2][1]).toHaveLength(1);
    env.TEST_TOKEN = 'new';
    expect((await (await request()).json()).messages).toEqual([]);
    await request(input);
    events.mockReturnValue([]);
    expect((await (await request()).json()).messages).toEqual([]);
  });
  it('drops in-flight results after authorization changes and sanitizes failures', async () => {
    const { request, analyze, events } = await start();
    analyze.mockImplementationOnce(async () => {
      events.mockReturnValue([]);
      return JSON.stringify(answer);
    });
    expect((await request(input)).status).toBe(409);
    events.mockReturnValue([event]);
    analyze.mockRejectedValueOnce(Error('private'));
    const res = await request(input);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.groups[0].disposition).toBe('human');
    expect(JSON.stringify(data)).not.toContain('private');
    expect((await (await request()).json()).messages).toEqual([]);
  });
  it('aborts at the deadline and excludes late answers', async () => {
    const { request, analyze } = await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = new Promise<AbortSignal>((resolve) => {
      analyze.mockImplementationOnce(async (_route, _messages, signal) => {
        resolve(signal);
        await once(signal, 'abort');
        return JSON.stringify(answer);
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
  it('preserves prior conversation history when a follow-up times out', async () => {
    const { request, analyze } = await start();
    await request({ ...input, question: 'first' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = new Promise<AbortSignal>((resolve) => {
      analyze.mockImplementationOnce(async (_route, _messages, signal) => {
        resolve(signal);
        await once(signal, 'abort');
        return JSON.stringify(answer);
      });
    });
    const pending = request({ ...input, question: 'second' });
    const signal = await started;
    vi.advanceTimersByTime(60000);
    expect(signal.aborted).toBe(true);
    vi.useRealTimers();
    expect((await pending).status).toBe(504);
    expect((await (await request()).json()).messages).toEqual([
      { role: 'user', text: 'first' },
      { role: 'assistant', text: answer.answer },
    ]);
  });
  it('keeps prior history when a switched-model follow-up times out', async () => {
    const { request, analyze } = await start();
    await request({ ...input, question: 'first' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = new Promise<AbortSignal>((resolve) => {
      analyze.mockImplementationOnce(async (_route, _messages, signal) => {
        resolve(signal);
        await once(signal, 'abort');
        return JSON.stringify(answer);
      });
    });
    const pending = request({
      ...input,
      modelServiceId: 'beta(openai)',
      question: 'second',
    });
    await started;
    vi.advanceTimersByTime(60000);
    vi.useRealTimers();
    expect((await pending).status).toBe(504);
    expect((await (await request()).json()).messages).toEqual([
      { role: 'user', text: 'first' },
      { role: 'assistant', text: answer.answer },
    ]);
  });
  it('rejects overlapping requests and aborts on client disconnect', async () => {
    const { request, analyze } = await start();
    const controller = new AbortController();
    analyze.mockImplementationOnce(async (_route, _messages, signal) => {
      await once(signal, 'abort');
      return JSON.stringify(answer);
    });
    const pending = request(input, 'test', controller.signal);
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce());
    const signal = analyze.mock.calls[0][2];
    expect((await request(input)).status).toBe(429);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    expect((await (await request()).json()).messages).toEqual([]);
  });
});
