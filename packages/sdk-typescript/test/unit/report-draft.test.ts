/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

it('allows a 35s publish without extending prepare or ignoring cancellation', async () => {
  vi.useFakeTimers();
  try {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      await new Promise((resolve) => setTimeout(resolve, 35_000));
      init?.signal?.throwIfAborted();
      return Response.json({ status: 'published' });
    });
    const { sessionReport } = new DaemonClient({
      baseUrl: 'http://127.0.0.1:3131',
      token: 'fixture',
      fetch,
    });
    const body = {
      publicationId: 'fixture',
      revision: 1,
      confirmed: true,
    } as const;
    const controller = new AbortController();
    const results = Promise.allSettled([
      sessionReport.publish('id', body),
      sessionReport.prepare('id', 1),
      sessionReport.publish(
        'id',
        { ...body, publicationId: 'cancel' },
        { signal: controller.signal },
      ),
    ]);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    expect(fetch.mock.calls[2][1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await results).toMatchObject([
      { status: 'fulfilled', value: { status: 'published' } },
      { status: 'rejected' },
      { status: 'rejected' },
    ]);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it.each([1_000, 0, Infinity])(
  'honors explicit fetchTimeoutMs=%s for publish',
  async (fetchTimeoutMs) => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
        await vi.advanceTimersByTimeAsync(
          fetchTimeoutMs === 1_000 ? 1_000 : 100_000,
        );
        return Response.json({ aborted: init?.signal?.aborted ?? false });
      });
      const client = new DaemonClient({
        baseUrl: 'http://127.0.0.1:3131',
        token: 'fixture',
        fetch,
        fetchTimeoutMs,
      });
      await expect(
        client.sessionReport.publish('id', {
          publicationId: 'fixture',
          revision: 1,
          confirmed: true,
        }),
      ).resolves.toEqual({ aborted: fetchTimeoutMs === 1_000 });
    } finally {
      vi.useRealTimers();
    }
  },
);

it('only sends explicit session report requests and propagates conflicts', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => Response.json({ revision: 1 }));
  const baseUrl = 'http://127.0.0.1:3131';
  const { sessionReport } = new DaemonClient({
    baseUrl,
    fetch,
    token: 'fixture',
  });
  expect(fetch).not.toHaveBeenCalled();
  const id = 'abc/d';
  const url = baseUrl + '/session/abc%2Fd/report';
  const save = { expectedRevision: 0, document: { title: 'report' } };
  await sessionReport.get(id);
  await sessionReport.put(id, save);
  await sessionReport.preview(id, 1);
  await sessionReport.prepare(id, 1);
  const confirmation = {
    publicationId: 'fixture',
    revision: 1,
    confirmed: true,
  } as const;
  const controller = new AbortController();
  await sessionReport.publish(id, confirmation, { signal: controller.signal });
  controller.abort();
  expect(fetch.mock.calls[4][1]?.signal?.aborted).toBe(true);
  fetch.mockResolvedValueOnce(
    Response.json({ error: 'Conflict' }, { status: 409 }),
  );
  await expect(sessionReport.delete(id, 0)).rejects.toMatchObject({
    status: 409,
  });
  await sessionReport.discard(id);
  expect(
    fetch.mock.calls.map(([path, init]) => [
      String(path),
      init?.method,
      init?.body,
    ]),
  ).toEqual([
    [url, 'GET', undefined],
    [url, 'PUT', JSON.stringify(save)],
    [url + '/preview', 'POST', '{"expectedRevision":1}'],
    [url + '/prepare', 'POST', '{"expectedRevision":1}'],
    [url + '/publish', 'POST', JSON.stringify(confirmation)],
    [url, 'DELETE', '{"expectedRevision":0}'],
    [url, 'DELETE', '{"discard":true}'],
  ]);
});
