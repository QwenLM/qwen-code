/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import request from 'supertest';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CredentialStore, tagListener } from './local-control/index.js';
import { createServeApp } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';

async function setup({
  desktop = true,
  hostname = '127.0.0.1',
  requireAuth = true,
} = {}) {
  const installAuthProvider = vi.fn().mockResolvedValue({ v: 1 });
  const app = createServeApp(
    { hostname, port: 4170, mode: 'http-bridge', requireAuth, token: 'test' },
    undefined,
    {
      daemonEnv: desktop ? { QWEN_CODE_DESKTOP: '1' } : {},
      installAuthProvider,
    },
  );
  const server = createServer(app);
  const lifecycle = getServeAppLifecycle(app);
  lifecycle.bindServer(server);
  onTestFinished(() => lifecycle.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  function save(baseUrl: string, overrides: Record<string, unknown> = {}) {
    return request(server)
      .post('/workspace/auth/provider')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer test')
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'test',
        baseUrl,
        ...overrides,
      });
  }

  return { server, installAuthProvider, save };
}

describe('Desktop custom provider installation', () => {
  it.each([
    ['http://127.0.0.1:1234/v1', { protocol: 'openai' }],
    ['http://localhost:1234/v1', { protocol: 'openai' }],
    ['http://[::1]:1234/v1', { protocol: 'openai' }],
    ['https://localhost:1234/v1', {}],
  ] as const)('saves a local model at %s', async (baseUrl, overrides) => {
    const { save, installAuthProvider } = await setup();
    await save(baseUrl + '/', overrides).expect(200);
    expect(installAuthProvider).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl }),
      expect.any(Function),
    );
  });

  it.each([
    { desktop: false },
    { requireAuth: false },
    { hostname: '0.0.0.0' },
  ])('keeps the default restriction for %j', async (options) => {
    const { save, installAuthProvider } = await setup(options);
    const res = await save('http://localhost:1234/v1').expect(400);
    expect(res.body.code).toBe('invalid_base_url');
    expect(installAuthProvider).not.toHaveBeenCalled();
  });

  it.each(['local-control', 'remote-access'] as const)(
    'rejects a loopback URL even for an authenticated %s client',
    async (kind) => {
      const { server, save, installAuthProvider } = await setup();
      tagListener(server, { kind, authority: '127.0.0.1:4170' });
      const verify = vi
        .spyOn(CredentialStore.prototype, 'verify')
        .mockReturnValue(true);
      onTestFinished(() => verify.mockRestore());
      const res = await save('http://localhost:1234/v1').expect(400);
      expect(res.body.code).toBe('invalid_base_url');
      expect(installAuthProvider).not.toHaveBeenCalled();
    },
  );

  it('keeps other private hosts, unsafe URLs and other provider types blocked', async () => {
    const { save, installAuthProvider } = await setup();
    for (const baseUrl of [
      'http://192.168.1.4/v1',
      'http://169.254.169.254/v1',
      'http://[fd00::1]/v1',
      'http://user:pass@localhost/v1',
      'ftp://localhost/v1',
      'http://api.localhost/v1',
      'http://127.0.0.2/v1',
    ]) {
      expect((await save(baseUrl).expect(400)).body.code).toBe(
        'invalid_base_url',
      );
    }
    const url = 'http://localhost:1234/v1';
    await save(url).unset('Authorization').expect(401);
    for (const overrides of [
      { providerId: 'minimax' },
      { protocol: 'anthropic' },
      { advancedConfig: { purpose: 'voice' } },
      { advancedConfig: { purpose: 'image' } },
      { advancedConfig: { purpose: 'auxiliary' } },
      { advancedConfig: { purpose: 'video' } },
    ]) {
      const res = await save(url, overrides).expect(400);
      expect(res.body.code).toBe('invalid_base_url');
    }
    expect(installAuthProvider).not.toHaveBeenCalled();
  });
});
