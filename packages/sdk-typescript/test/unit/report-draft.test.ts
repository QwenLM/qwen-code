/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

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
    [url, 'DELETE', '{"expectedRevision":0}'],
    [url, 'DELETE', '{"discard":true}'],
  ]);
});
