/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import {
  setRequestOAuthSession,
  setVerifiedSameOrigin,
} from '../remote-oauth/csrf.js';
import { tagListener } from '../local-control/listener-identity.js';
import { isLocalProjectOperator } from './local-project-operator.js';

function request(
  headers = {},
  remoteAddress = '127.0.0.1',
  server = createServer(),
): Request {
  return {
    headers: { host: '127.0.0.1:4170', ...headers },
    socket: { remoteAddress, localPort: 4170, server },
  } as unknown as Request;
}

describe('local project admission', () => {
  it('accepts loopback SDK calls and local browser origins stripped by middleware', () => {
    expect(isLocalProjectOperator(request({}, '::ffff:127.0.0.1'))).toBe(true);
    const browser = request();
    setVerifiedSameOrigin(browser, 'http://localhost:4170');
    expect(isLocalProjectOperator(browser)).toBe(true);
  });

  it.each([
    { origin: 'https://qwen.example.com' },
    { origin: 'http://127.0.0.1:8888' },
    { origin: 'null' },
    { referer: 'https://qwen.example.com/' },
    { forwarded: 'for=192.0.2.1' },
    { 'x-forwarded-host': 'qwen.example.com' },
    { 'x-real-ip': '192.0.2.1' },
    { host: 'qwen.example.com' },
  ])('rejects forwarded or externally originated requests %j', (headers) => {
    expect(isLocalProjectOperator(request(headers))).toBe(false);
  });

  it('rejects stripped external origins, OAuth sessions, remote peers and pairing listeners', () => {
    const oauth = request();
    setRequestOAuthSession(
      oauth,
      {} as Parameters<typeof setRequestOAuthSession>[1],
    );
    expect(isLocalProjectOperator(oauth)).toBe(false);
    const external = request();
    setVerifiedSameOrigin(external, 'https://qwen.example.com');
    expect(isLocalProjectOperator(external)).toBe(false);
    expect(isLocalProjectOperator(request({}, '192.0.2.1'))).toBe(false);
    const pairedListener = createServer();
    tagListener(pairedListener, { kind: 'local-control' });
    expect(
      isLocalProjectOperator(request({}, '127.0.0.1', pairedListener)),
    ).toBe(false);
  });
});
