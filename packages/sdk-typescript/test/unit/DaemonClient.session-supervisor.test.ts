/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

const item = {
  workspaceId: 'other workspace',
  sessionId: 's',
  category: 'decision',
  version: 'v1',
  reason: 'review',
};
const request = {
  modelServiceId: 'service',
  registryRouteKey: 'route',
  sessionIds: ['s'],
};

it('requires confirmation, sends only human text and distinguishes stale from unknown delivery', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  const body = { ...item, prompt: '  Human text  ', confirmed: true } as const;
  for (const invalid of [
    { prompt: ' ' },
    { prompt: 'x'.repeat(4001) },
    { confirmed: false },
  ]) {
    await expect(
      client.followUpSession(item.workspaceId, {
        ...body,
        ...invalid,
      } as typeof body),
    ).rejects.toThrow('confirmation');
  }
  expect(fetch).not.toHaveBeenCalled();
  const send = () => client.followUpSession(item.workspaceId, body);
  fetch.mockResolvedValueOnce(Response.json({ status: 'sent' }));
  expect(await send()).toBe('sent');
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe(
    'http://daemon/workspaces/other%20workspace/session-supervisor/follow-up',
  );
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toEqual({
    sessionId: 's',
    version: 'v1',
    prompt: 'Human text',
    confirmed: true,
  });
  for (const status of [200, 409]) {
    fetch.mockResolvedValueOnce(Response.json({ status: 'stale' }, { status }));
    expect(await send()).toBe('stale');
  }
  fetch.mockResolvedValueOnce(Response.json({ status: 'ok' }));
  await expect(send()).rejects.toThrow('delivery');
  fetch.mockResolvedValueOnce(
    Response.json({ status: 'sent' }, { status: 503 }),
  );
  await expect(send()).rejects.toMatchObject({ status: 503 });
  expect(fetch).toHaveBeenCalledTimes(5);
  client.dispose();
});

it('posts only explicit identifiers to the authenticated scoped route', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.json({ items: [item] }));
  const client = new DaemonClient({
    baseUrl: 'http://daemon/prefix',
    token: 'test',
    fetch,
  });
  const sessionIds = ['s', ...Array.from({ length: 23 }, (_, i) => String(i))];
  for (const bad of [[], ['s', 's'], [''], [...sessionIds, '25']]) {
    await expect(
      client.triageSessions(item.workspaceId, { ...request, sessionIds: bad }),
    ).rejects.toThrow('scope');
  }
  for (const registryRouteKey of ['', ' ', undefined]) {
    await expect(
      client.triageSessions(item.workspaceId, {
        ...request,
        registryRouteKey,
      } as typeof request),
    ).rejects.toThrow('scope');
  }
  expect(fetch).not.toHaveBeenCalled();
  const body = { ...request, sessionIds };
  const expected = sessionIds.map((sessionId) => ({ ...item, sessionId }));
  fetch.mockResolvedValue(Response.json({ items: expected }));
  expect(await client.triageSessions(item.workspaceId, body)).toEqual({
    items: expected,
  });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe(
    'http://daemon/prefix/workspaces/other%20workspace/session-supervisor/triage',
  );
  expect(init).toMatchObject({ method: 'POST', body: JSON.stringify(body) });
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
  for (const followUpIntent of ['clarify_blocker', 'check_delivery']) {
    const items = [{ ...item, category: 'followup', followUpIntent }];
    fetch.mockResolvedValueOnce(Response.json({ items }));
    expect(await client.triageSessions(item.workspaceId, request)).toEqual({
      items,
    });
  }
  client.dispose();
});

it('requires a matching round and complete response for batched requests', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  const roundId = crypto.randomUUID();
  const send = (id: string) =>
    client.triageSessions(item.workspaceId, { ...request, roundId: id });
  fetch.mockResolvedValueOnce(Response.json({ roundId, items: [item] }));
  expect((await send('new')).roundId).toBe(roundId);
  for (const response of [
    { items: [item] },
    { roundId, items: [] },
    { roundId: crypto.randomUUID(), items: [item] },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(response));
    await expect(send(roundId)).rejects.toThrow('result');
  }
  expect(
    fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).roundId),
  ).toEqual(['new', roundId, roundId, roundId]);
  client.dispose();
});

it('requires one result per requested session even without a round', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  for (const [sessionIds, response] of [
    [['s'], { items: [] }],
    [['s', 'second'], { items: [item] }],
  ] as const) {
    fetch.mockResolvedValueOnce(Response.json(response));
    await expect(
      client.triageSessions(item.workspaceId, {
        ...request,
        sessionIds: [...sessionIds],
      }),
    ).rejects.toThrow('result');
  }
  client.dispose();
});

it('rejects ambiguous, out-of-scope or malformed evidence', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  const failed = { ...item, category: 'unknown', diagnostic: 'timeout' };
  const partial = { roundId: crypto.randomUUID(), items: [failed] };
  fetch.mockResolvedValueOnce(Response.json(partial));
  expect(await client.triageSessions(item.workspaceId, request)).toEqual(
    partial,
  );
  for (const category of ['waiting', 'completed'] as const) {
    const excerpt = {
      items: [{ ...item, category, excerpted: true }],
    };
    fetch.mockResolvedValueOnce(Response.json(excerpt));
    expect(await client.triageSessions(item.workspaceId, request)).toEqual(
      excerpt,
    );
  }
  for (const items of [
    [{ ...item, excerpted: 'true' }],
    [{ ...item, excerpted: true, category: 'completed', canFollowUp: true }],
    [{ ...item, excerpted: true, category: 'followup', canFollowUp: true }],
    [{ ...failed, diagnostic: 'raw provider error' }],
    [{ ...failed, canFollowUp: true }],
    [{ ...failed, category: 'followup' }],
    [item, item],
    [{ ...item, workspaceId: 'other' }],
    [{ ...item, sessionId: 'other' }],
    [{ ...item, version: '' }],
    [{ ...item, category: 'execute' }],
    [{ ...item, reason: 3 }],
    [{ ...item, canFollowUp: 'true' }],
    [{ ...item, followUpIntent: 'clarify_blocker' }],
    [{ ...item, category: 'followup', followUpIntent: 'publish' }],
    [{ ...item, category: 'followup', followUpIntent: ['check_delivery'] }],
    null,
  ]) {
    fetch.mockResolvedValueOnce(Response.json({ items }));
    await expect(
      client.triageSessions(item.workspaceId, request),
    ).rejects.toThrow('result');
  }
  client.dispose();
});
