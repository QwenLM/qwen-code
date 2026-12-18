/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

it('uses authenticated daemon REST for discovery and explicit analysis', async () => {
  const state = { models: [{ id: 'm', label: 'Model' }], messages: [] };
  const reply = { answer: 'Review', groups: [], events: [], reset: true };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(state))
    .mockResolvedValueOnce(Response.json(reply));
  const client = new DaemonClient({
    baseUrl: 'http://daemon/prefix',
    token: 'test',
    fetch,
  });
  const controller = new AbortController();
  expect(await client.getInboxAgent(controller.signal)).toEqual(state);
  const request = { modelServiceId: 'm', question: 'Why?' };
  expect(await client.analyzeInbox(request)).toEqual(reply);
  for (const [url, init] of fetch.mock.calls) {
    expect(url).toBe('http://daemon/prefix/daemon/inbox/agent');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test');
  }
  controller.abort();
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(fetch.mock.calls[1]?.[1]).toMatchObject({
    method: 'POST',
    body: JSON.stringify(request),
  });
  client.dispose();
});

it('rejects malformed history and ambiguous event references', async () => {
  const event = {
    id: 'e',
    version: '1',
    kind: 'error',
    summary: 'Failure',
    occurredAt: 1,
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({
        models: [],
        messages: [{ role: 'assistant', text: {} }],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        answer: 'ok',
        groups: [],
        events: [event, event],
        reset: true,
      }),
    );
  const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
  await expect(client.getInboxAgent()).rejects.toThrow(
    'Invalid inbox agent state',
  );
  await expect(client.analyzeInbox({ modelServiceId: 'm' })).rejects.toThrow(
    'Invalid inbox analysis',
  );
  fetch.mockResolvedValueOnce(
    Response.json({ answer: 'ok', groups: [], events: [], reset: 'yes' }),
  );
  await expect(client.analyzeInbox({ modelServiceId: 'm' })).rejects.toThrow(
    'Invalid inbox analysis',
  );
  client.dispose();
});
