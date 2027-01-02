/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import { SilentMcpOAuthClientProvider } from './silent-oauth-client-provider.js';

const ISSUED_AT = Date.parse('2026-01-01T00:00:00.000Z');
const MINUTE_MS = 60_000;
const ENDPOINT = 'https://mcp.example/mcp';

describe('SilentMcpOAuthClientProvider token lifetime', () => {
  let tempQwenHome: string;
  let now: number;
  let refreshCount: number;

  beforeEach(async () => {
    tempQwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-token-lifetime-test-'),
    );
    vi.stubEnv('QWEN_HOME', tempQwenHome);
    now = ISSUED_AT;
    refreshCount = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tempQwenHome, { recursive: true, force: true });
  });

  /**
   * A provider holding `tok-1`, issued at ISSUED_AT by a refresh, from a server
   * whose tokens live for `expiresInSeconds` (undefined: no expiry reported).
   */
  async function providerWithFreshToken(expiresInSeconds?: number) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      refreshCount += 1;
      return new Response(
        JSON.stringify({
          access_token: `tok-${refreshCount}`,
          token_type: 'Bearer',
          expires_in: expiresInSeconds,
          refresh_token: `rt-${refreshCount}`,
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    });
    const storage = new MCPOAuthTokenStorage();
    await storage.saveToken(
      'lifetime-srv',
      {
        accessToken: 'tok-0',
        refreshToken: 'rt-0',
        tokenType: 'Bearer',
        expiresAt: ISSUED_AT - MINUTE_MS,
      },
      'lifetime-client',
      'https://auth.example/token',
      ENDPOINT,
    );
    const provider = new SilentMcpOAuthClientProvider({
      serverName: 'lifetime-srv',
      mcpServerConfig: { httpUrl: ENDPOINT },
      tokenStorage: storage,
    });
    await expect(provider.token()).resolves.toBe('tok-1');
    return provider;
  }

  it('does not refresh a short-lived token in the first half of its lifetime', async () => {
    const provider = await providerWithFreshToken(120);

    await expect(provider.token()).resolves.toBe('tok-1');
    now = ISSUED_AT + MINUTE_MS - 1;
    await expect(provider.token()).resolves.toBe('tok-1');

    expect(refreshCount).toBe(1);
  });

  it('refreshes a short-lived token once in the second half of its lifetime', async () => {
    const provider = await providerWithFreshToken(120);

    now = ISSUED_AT + MINUTE_MS;
    await expect(provider.token()).resolves.toBe('tok-2');
    await expect(provider.token()).resolves.toBe('tok-2');

    expect(refreshCount).toBe(2);
  });

  it('keeps the 5-minute buffer for a long-lived token', async () => {
    const provider = await providerWithFreshToken(3600);

    now = ISSUED_AT + 55 * MINUTE_MS - 1;
    await expect(provider.token()).resolves.toBe('tok-1');
    now = ISSUED_AT + 55 * MINUTE_MS;
    await expect(provider.token()).resolves.toBe('tok-2');

    expect(refreshCount).toBe(2);
  });

  it('never refreshes a token without an expiry', async () => {
    const provider = await providerWithFreshToken();

    now = ISSUED_AT + 365 * 24 * 60 * MINUTE_MS;
    await expect(provider.token()).resolves.toBe('tok-1');

    expect(refreshCount).toBe(1);
  });
});
