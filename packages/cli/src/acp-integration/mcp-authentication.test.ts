/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPOAuthTokenStorage } from '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js';
import { MCPOAuthProvider } from '@qwen-code/qwen-code-core/mcp/oauth-provider.js';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core/config/config.js';
import {
  checkMcpOAuthChange,
  McpAuthentication,
  mcpEndpointId,
} from './mcp-authentication.js';

const serverName = 'fixture';
const endpoint = 'https://mcp.example.test/mcp';
const endpointId = mcpEndpointId({ httpUrl: endpoint });
assert.ok(endpointId);
const credential = {
  serverName,
  mcpServerUrl: endpoint,
  token: { accessToken: 'fixture-token', tokenType: 'Bearer' },
  updatedAt: 0,
};

describe.each([
  { backend: 'plaintext', encrypted: false, file: 'mcp-oauth-tokens.json' },
  {
    backend: 'encrypted file',
    encrypted: true,
    file: 'mcp-oauth-tokens-v2.json',
  },
])('workspace MCP OAuth with $backend storage', ({ encrypted, file }) => {
  let configDir: string;
  let store: MCPOAuthTokenStorage;

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(tmpdir(), 'qwen-mcp-auth-'));
    vi.stubEnv('QWEN_HOME', configDir);
    vi.stubEnv('QWEN_CODE_FORCE_ENCRYPTED_FILE_STORAGE', String(encrypted));
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
    store = new MCPOAuthTokenStorage();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(configDir, { recursive: true, force: true });
  });

  it('permits disconnect after deleting the last saved login and its file', async () => {
    const canDiscover = checkMcpOAuthChange(serverName, endpointId, 'discover');
    const canDisconnect = checkMcpOAuthChange(
      serverName,
      endpointId,
      'disconnect',
    );
    await store.setCredentials(credential);
    await access(path.join(configDir, file));
    await expect(canDiscover()).resolves.toBe(true);
    await expect(canDisconnect()).resolves.toBe(false);

    await expect(
      store.deleteCredentialsForEndpoint(serverName, endpoint),
    ).resolves.toMatchObject({ mcpServerUrl: endpoint });
    await expect(access(path.join(configDir, file))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(canDiscover()).resolves.toBe(false);
    await expect(canDisconnect()).resolves.toBe(true);
  });

  it('preserves an expired matching login and allows cleanup of another endpoint', async () => {
    const canDisconnect = checkMcpOAuthChange(
      serverName,
      endpointId,
      'disconnect',
    );
    await store.setCredentials({
      ...credential,
      token: { ...credential.token, expiresAt: Date.now() - 60_000 },
    });
    await expect(canDisconnect()).resolves.toBe(false);

    await store.setCredentials({
      ...credential,
      mcpServerUrl: 'https://elsewhere.example.test/mcp',
    });
    await expect(canDisconnect()).resolves.toBe(true);
  });

  it('reports a failed storage read during reconciliation', async () => {
    await writeFile(path.join(configDir, file), '{invalid');
    await expect(
      checkMcpOAuthChange(serverName, endpointId, 'disconnect')(),
    ).rejects.toThrow(/^Token file corrupted$/);
  });
});

describe('a login that does not provide a URL in time', () => {
  const server = { httpUrl: endpoint } as MCPServerConfig;
  type Login = Awaited<ReturnType<MCPOAuthProvider['authenticate']>>;
  let finish: Array<(login: Login) => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    finish = [];
    vi.spyOn(MCPOAuthProvider.prototype, 'authenticate').mockImplementation(
      () => new Promise((resolve) => finish.push(resolve)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function timeOut(logins: McpAuthentication, synchronize = vi.fn()) {
    const attempt = logins.start(serverName, server, synchronize);
    const reason = attempt.started.catch((error: unknown) => error);
    expect(logins.getStatus(serverName, server)).toEqual({
      authenticationState: 'pending',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await reason).toMatchObject({
      message: expect.stringContaining(
        'did not provide a URL within 30 seconds',
      ),
    });
    return attempt;
  }

  it('fails, and lets the user start a new one', async () => {
    const logins = new McpAuthentication();
    const first = await timeOut(logins);
    expect(logins.getStatus(serverName, server)).toMatchObject({
      authenticationState: 'failed',
    });

    const second = logins.start(serverName, server, vi.fn());
    second.started.catch(() => {});
    expect(second.id).not.toBe(first.id);
    expect(logins.getOutcomes([second.id])).toEqual([
      { id: second.id, state: 'pending' },
    ]);
  });

  it('still counts when it is finished later, unless a new one replaced it', async () => {
    const logins = new McpAuthentication();
    const synchronize = vi.fn(async () => {});
    await timeOut(logins, synchronize);
    finish[0]!(credential.token);
    await vi.advanceTimersByTimeAsync(0);
    expect(synchronize).toHaveBeenCalledTimes(1);
    expect(logins.getStatus(serverName, server)).toEqual({
      authenticationState: 'succeeded',
    });

    synchronize.mockClear();
    await timeOut(logins, synchronize);
    logins.start(serverName, server, vi.fn()).started.catch(() => {});
    finish[1]!(credential.token);
    await vi.advanceTimersByTimeAsync(0);
    expect(synchronize).not.toHaveBeenCalled();
    expect(logins.getStatus(serverName, server)).toEqual({
      authenticationState: 'pending',
    });
  });
});
