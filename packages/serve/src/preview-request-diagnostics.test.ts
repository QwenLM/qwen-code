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

function makePort() {
  return {
    postMessage: vi.fn(),
    close: vi.fn(),
    onmessage: undefined as undefined | (() => void),
  };
}

function fixture(options: { baseURI?: string; fetchValue?: unknown } = {}) {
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
    fetch: ('fetchValue' in options
      ? options.fetchValue
      : original) as typeof original,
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
  )(page, page.location, { baseURI: options.baseURI ?? origin }, {}, {});
  const port = makePort();
  const enable = (nonce = 'test', targetPort = port) =>
    handlers.get('message')!({
      source: parent,
      origin: 'http://localhost:3000',
      data: {
        channel: PREVIEW_BRIDGE_CHANNEL,
        nonce,
        type: 'observe-requests',
      },
      ports: [targetPort],
    });
  return { page, port, original, enable, response, handlers };
}

it('normalizes bare Firefox/WebKit error stacks before reporting diagnostics', () => {
  const origin = 'http://localhost:55123';
  const parent = { postMessage: vi.fn() };
  const handlers = new Map<string, (e: unknown) => void>();
  const page = {
    self: {},
    top: {},
    parent,
    location: { origin },
    addEventListener: handlers.set.bind(handlers),
    removeEventListener: handlers.delete.bind(handlers),
  };
  const consoleObj = { error: vi.fn(), warn: vi.fn() };
  new Function(
    'window',
    'location',
    'document',
    'console',
    'history',
    buildPreviewBridgeScript('http://localhost:3000', 'test'),
  )(page, page.location, { baseURI: origin }, consoleObj, {});

  const firefox = new Error('A');
  firefox.stack =
    '@moz-nullprincipal:{uuid}:2:39\n@moz-nullprincipal:{uuid}:3:8';
  const webkit = new Error('B');
  webkit.stack =
    'render@http://localhost:3000/app.js:4:13\n@http://localhost:3000/app.js:5:2';
  const v8 = new Error('C');
  v8.stack = 'Error: C\n    at http://localhost:3000/app.js:6:3';
  const blank = new Error();
  blank.stack = 'Error\n    at http://localhost:3000/app.js:7:3';
  const alpha = new Error('Build failed\nMissing module alpha');
  alpha.stack =
    'Error: Build failed\nMissing module alpha\n    at http://localhost:3000/app.js:8:4';
  const beta = new Error('Build failed\nMissing module beta');
  beta.stack =
    'Error: Build failed\nMissing module beta\n    at http://localhost:3000/app.js:9:5';
  consoleObj.error(firefox);
  consoleObj.error(webkit);
  consoleObj.error(v8);
  consoleObj.error(blank);
  consoleObj.error(alpha);
  consoleObj.error(beta);
  handlers.get('error')!({ error: firefox, message: 'Uncaught Error: A' });
  handlers.get('unhandledrejection')!({ reason: webkit });

  const stale = new Error('old');
  stale.stack = 'Error: old\n    at load (http://localhost:3000/app.js:10:5)';
  stale.message = 'new';
  consoleObj.error(stale);
  const empty = new Error('A');
  empty.stack = '';
  const framed = new Error('B');
  framed.stack = 'Error: B\n    at b (http://localhost:3000/app.js:11:5)';
  consoleObj.error('save failed', empty, framed);

  const events = parent.postMessage.mock.calls
    .map((call) => call[0] as { type: string; payload: unknown })
    .filter((message) => message.type === 'diagnostic-event')
    .map((message) => message.payload as { message: string; stack?: string });
  expect(events).toHaveLength(10);
  expect(events[0]!.message).toContain('Error: A');
  expect(events[0]!.stack).toContain('Error: A\n@moz-nullprincipal');
  expect(events[1]!.message).toContain('Error: B');
  expect(events[1]!.stack).toContain('Error: B\nrender@');
  expect(events[2]!.message).toBe('Error: C');
  expect(events[2]!.stack).toBe(v8.stack);
  expect(events[1]!.message).not.toBe(events[0]!.message);
  expect(events[3]!.message).toBe('Error');
  expect(events[3]!.stack).toBe(blank.stack);
  expect(events[3]!.stack!.match(/^Error\b/gm)).toHaveLength(1);
  expect(events[4]!.message).toBe('Error: Build failed\nMissing module alpha');
  expect(events[5]!.message).toBe('Error: Build failed\nMissing module beta');
  expect(events[4]!.message).not.toBe(events[5]!.message);
  expect(events[4]!.stack).toBe(
    'Error: Build failed\n    at http://localhost:3000/app.js:8:4',
  );
  expect(events[5]!.stack).toBe(
    'Error: Build failed\n    at http://localhost:3000/app.js:9:5',
  );
  expect(events[6]!.stack).toContain('Error: A\n@moz-nullprincipal');
  expect(events[7]!.stack).toContain('Error: B\nrender@');
  expect(events[8]!.message).toBe('Error: new');
  expect(events[8]!.stack).toBe(
    'Error: new\n    at load (http://localhost:3000/app.js:10:5)',
  );
  expect(events[8]!.stack!.match(/^Error\b/gm)).toHaveLength(1);
  expect(events[9]!.message).toContain('Error: A');
  expect(events[9]!.stack).toContain(
    'Error: B\n    at b (http://localhost:3000/app.js:11:5)',
  );
});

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

it('caps masked path depth and requires a same-origin document base', async () => {
  const { page, port, original, enable, response } = fixture();
  original.mockImplementation(async (path: string) => ({
    ...response,
    url: new URL(path, page.location.origin).href,
  }));
  enable();
  await page.fetch('/a/b/c/d/e/f/g/h');
  expect(port.postMessage.mock.calls[1]).toEqual([
    {
      status: 503,
      method: 'GET',
      path: '/*'.repeat(6),
      ms: expect.any(Number),
    },
  ]);

  const cross = fixture({ baseURI: 'http://localhost:55124/' });
  cross.enable();
  await cross.page.fetch('/secret/user');
  expect(cross.port.postMessage.mock.calls).toEqual([['ready']]);
});

it('replaces an active observer and closes bridges it cannot install', async () => {
  const { page, port, original, enable } = fixture();
  enable();
  const second = makePort();
  enable('test', second);
  expect(port.close).toHaveBeenCalledTimes(1);
  await page.fetch('/x');
  expect(port.postMessage.mock.calls).toEqual([['ready']]);
  expect(second.postMessage.mock.calls).toEqual([
    ['ready'],
    [{ status: 503, method: 'GET', path: '/*/*', ms: expect.any(Number) }],
  ]);
  second.onmessage!();
  expect(page.fetch).toBe(original);

  const missing = fixture({ fetchValue: undefined });
  missing.enable();
  expect(missing.port.close).toHaveBeenCalledTimes(1);
  expect(missing.port.postMessage).not.toHaveBeenCalled();

  const blocked = fixture();
  Object.defineProperty(blocked.page, 'fetch', {
    value: blocked.original,
    writable: false,
    configurable: true,
  });
  blocked.enable();
  expect(blocked.port.close).toHaveBeenCalledTimes(1);
  expect(blocked.port.postMessage).not.toHaveBeenCalled();
});

it('ignores a late stop from a superseded observer', () => {
  const { page, port, original, enable } = fixture();
  enable();
  const second = makePort();
  enable('test', second);
  port.onmessage!();
  const third = makePort();
  enable('test', third);
  third.onmessage!();
  expect(page.fetch).toBe(original);
});

it('does not overwrite a fetch wrapper installed by the application', () => {
  const { page, response, enable, handlers } = fixture();
  enable();
  const appFetch = vi.fn(async (_url: string, _init?: RequestInit) => response);
  page.fetch = appFetch;
  handlers.get('pagehide')!({});
  expect(page.fetch).toBe(appFetch);
});

it('masks path depth by non-empty segments for trailing slashes and root', async () => {
  const { page, port, original, enable, response } = fixture();
  original.mockImplementation(async (path: string) => ({
    ...response,
    url: new URL(path, page.location.origin).href,
  }));
  enable();
  for (const path of ['/api/users/', '/api/', '/', '/a/b/c/d/e/f/g/h'])
    await page.fetch(path);
  expect(
    port.postMessage.mock.calls.slice(1).map(([line]) => line.path),
  ).toEqual(['/*/*', '/*', '/*', '/*'.repeat(6)]);
});

it('skips inherited method properties instead of coercing them to GET', async () => {
  const { page, port, original, enable } = fixture();
  enable();
  await page.fetch('/x', Object.create({ method: 'POST' }));
  expect(original).toHaveBeenCalledTimes(1);
  expect(port.postMessage.mock.calls).toEqual([['ready']]);
  await page.fetch('/x', { method: undefined });
  expect(port.postMessage.mock.calls).toEqual([
    ['ready'],
    [{ status: 503, method: 'GET', path: '/*/*', ms: expect.any(Number) }],
  ]);
});

it('normalizes standard fetch methods before reporting', async () => {
  const { page, port, enable } = fixture();
  enable();
  await page.fetch('/api/save', { method: 'post' });
  await page.fetch('/api/save', { method: 'PATCH' });
  await page.fetch('/api/save', { method: 'patch' });
  await page.fetch('/api/save', { method: 'propfind' });
  expect(
    port.postMessage.mock.calls.slice(1).map(([line]) => line.method),
  ).toEqual(['POST', 'PATCH']);
});
