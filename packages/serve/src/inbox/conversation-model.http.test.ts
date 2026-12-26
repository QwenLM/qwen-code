/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { createInboxConversation } from './conversation.js';
import {
  completeInboxDecision,
  completeSupervisor,
  inboxRoutes,
  resolveDefaultInboxModelId,
} from './conversation-model.js';

const base = 'http://models.example:8080/team/v1beta';
const other = 'http://models.example:8080/other/v1beta';
const signal = new AbortController().signal;
const model = (baseUrl: string, envKey = 'FIRST') => ({
  id: 'gemini-test',
  name: 'Test',
  baseUrl,
  envKey,
});
const config = (baseUrl = base) => ({
  modelProviders: { gemini: [model(baseUrl)] },
  env: { FIRST: 'one', SECOND: 'two' },
  inboxHttpModelBaseUrls: [baseUrl],
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('requires an exact grant and retains secure and loopback routes', () => {
  for (const grant of [undefined, [], [other], [base.replace('8080', '80')]]) {
    expect(inboxRoutes({ ...config(), inboxHttpModelBaseUrls: grant })).toEqual(
      [],
    );
  }
  for (const url of ['https://models.example', 'http://127.0.0.1:8080']) {
    expect(
      inboxRoutes({ ...config(url), inboxHttpModelBaseUrls: [] }),
    ).toHaveLength(1);
  }
  for (const url of [
    'http://user:pass@models.example',
    'http://@models.example',
    'http://*.example',
    `${base}?`,
    `${base}#`,
    `${base}?key=test`,
    `${base}#fragment`,
  ]) {
    expect(inboxRoutes(config(url))).toEqual([]);
  }
});

it('binds explicit selections to one channel and rejects stale or ambiguous IDs', async () => {
  const live = config();
  live.modelProviders.gemini.push(model(other, 'SECOND'));
  live.inboxHttpModelBaseUrls.push(other);
  const routes = inboxRoutes(live);
  expect(routes).toHaveLength(2);
  const selected = routes.find((route) => route.endpoint.startsWith(other))!;
  expect(selected.id).toMatch(/^inbox-http:/);
  for (const name of [
    selected.id,
    selected.model,
    `gemini:${selected.model}`,
  ]) {
    expect(resolveDefaultInboxModelId(routes, name)).toBeUndefined();
  }
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 307 }));
  vi.stubGlobal('fetch', send);
  const conversation = createInboxConversation({
    getConfig: () => live,
    getContextKey: () => 'synthetic',
  });
  const run = (modelServiceId: string) =>
    conversation.run({ modelServiceId, prompt: 'test', signal });
  await expect(run(selected.model)).rejects.toThrow();
  await expect(
    completeSupervisor(selected, [{ role: 'user', content: 'test' }], signal),
  ).rejects.toThrow();
  const mixed = [...routes, ...inboxRoutes(config('https://models.example'))];
  expect(resolveDefaultInboxModelId(mixed, selected.model)).toBeUndefined();
  expect(
    resolveDefaultInboxModelId(mixed, `gemini:${selected.model}`),
  ).toBeUndefined();
  expect(new Set(routes.map((r) => r.label)).size).toBe(2);
  expect(send).not.toHaveBeenCalled();
  live.modelProviders.gemini.reverse();
  await expect(run(selected.id)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(
    `${other}/models/gemini-test:generateContent`,
    expect.objectContaining({
      redirect: 'error',
      headers: expect.objectContaining({ 'x-goog-api-key': 'two' }),
    }),
  );
  send.mockResolvedValueOnce(
    Response.json({
      candidates: [
        { finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } },
      ],
    }),
  );
  await expect(completeInboxDecision(selected, 'test', signal)).resolves.toBe(
    'ok',
  );
  live.inboxHttpModelBaseUrls.pop();
  expect(conversation.listModels().map((row) => row.id)).not.toContain(
    selected.id,
  );
  await expect(run(selected.id)).rejects.toThrow('Inbox conversation failed');
  live.inboxHttpModelBaseUrls.push(other);
  live.modelProviders.gemini.push(model(other));
  expect(conversation.listModels().map((row) => row.id)).not.toContain(
    selected.id,
  );
  await expect(run(selected.id)).rejects.toThrow('Inbox conversation failed');
  expect(send).toHaveBeenCalledTimes(2);
});
