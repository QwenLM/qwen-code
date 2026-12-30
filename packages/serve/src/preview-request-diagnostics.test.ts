/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import {
  buildPreviewBridgeScript,
  PREVIEW_BRIDGE_CHANNEL,
} from './preview-bridge.js';

function fixture() {
  const origin = 'http://localhost:55123';
  const parent = { postMessage: vi.fn() };
  const handlers = new Map<string, (e: unknown) => void>();
  const response = {
    status: 503,
    type: 'basic',
    redirected: false,
    url: origin + '/secret/user?token=abc',
  };
  const original = vi.fn(async (_url: string, _init?: RequestInit) => response);
  const page = {
    self: {},
    top: {},
    parent,
    location: { origin },
    fetch: original,
    addEventListener: handlers.set.bind(handlers),
    removeEventListener: handlers.delete.bind(handlers),
  };
  new Function(
    'window',
    'location',
    'document',
    'console',
    'history',
    buildPreviewBridgeScript('http://localhost:3000', 'test'),
  )(page, page.location, { baseURI: origin }, {}, {});
  const port = {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: undefined as undefined | (() => void),
  };
  const enable = (nonce = 'test') =>
    handlers.get('message')!({
      source: parent,
      origin: 'http://localhost:3000',
      data: {
        channel: PREVIEW_BRIDGE_CHANNEL,
        nonce,
        type: 'observe-requests',
      },
      ports: [port],
    });
  return { page, port, original, enable, response, handlers };
}

it('requires host opt-in and reports only masked direct HTTP failures', async () => {
  const { page, port, original, enable, response } = fixture();
  enable('wrong');
  expect(page.fetch).toBe(original);
  enable();
  expect(original).not.toHaveBeenCalled();
  const init = {
    method: 'POST',
    body: 'secret',
    headers: { Authorization: 'private' },
  };
  expect(await page.fetch('/secret/user?token=abc', init)).toBe(response);
  expect(original).toHaveBeenCalledTimes(1);
  expect(original).toHaveBeenCalledWith('/secret/user?token=abc', init);
  for (const path of [
    '//other/path',
    '/\\other/path',
    '/\t/other',
    'https://other/',
  ])
    await page.fetch(path);
  await page.fetch('/x', { method: 'CUSTOM' });
  const getter = vi.fn(() => 'POST');
  await page.fetch('/x', Object.defineProperty({}, 'method', { get: getter }));
  expect(getter).not.toHaveBeenCalled();
  for (const change of [
    { status: 200 },
    { redirected: true },
    { url: 'http://localhost:55124/x' },
    { type: 'opaque' },
  ]) {
    original.mockResolvedValueOnce({ ...response, ...change });
    await page.fetch('/x');
  }
  original.mockRejectedValueOnce(new Error('offline'));
  await expect(page.fetch('/x')).rejects.toThrow('offline');
  expect(port.postMessage.mock.calls).toEqual([
    ['ready'],
    [{ status: 503, method: 'POST', path: '/*/*', ms: expect.any(Number) }],
  ]);
});

it('restores fetch and discards late results even on re-enable', async () => {
  const { page, port, original, enable, handlers } = fixture();
  enable();
  const late = page.fetch('/pending');
  port.onmessage!();
  expect(page.fetch).toBe(original);
  enable();
  await late;
  expect(port.postMessage.mock.calls).toEqual([['ready'], ['ready']]);
  handlers.get('pagehide')!({});
  expect(page.fetch).toBe(original);
  expect(port.close).toHaveBeenCalledTimes(2);
});

it('limits concurrent results to 50 and stops', async () => {
  const { page, port, original, enable } = fixture();
  enable();
  await Promise.all(Array.from({ length: 55 }, () => page.fetch('/x')));
  expect(port.postMessage).toHaveBeenCalledTimes(51);
  expect(page.fetch).toBe(original);
});
