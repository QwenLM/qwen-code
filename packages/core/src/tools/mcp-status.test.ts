/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../config/mcp-server-config.js';
import {
  collectExpandedMcpSecretValues,
  resolveProjectMcpServerEnvVars,
} from './mcp-env-resolver.js';
import {
  getMCPServerLastError,
  MCPServerStatus,
  recordMCPServerLastError,
  removeMCPServerStatus,
  setMCPServerExpandedSecrets,
  updateMCPServerStatus,
} from './mcp-status.js';

describe('mcp-status last-error carrier (issue #9944)', () => {
  // Discovery is best-effort and swallows connect errors (debugLogger only),
  // so the status enum alone cannot tell a consumer WHY a server is not
  // CONNECTED. The registry therefore carries the most recent failure cause
  // per server for consumers like `qwen mcp reconnect`.
  const serverName = 'last-error-carrier-server';

  afterEach(() => {
    removeMCPServerStatus(serverName);
  });

  it('returns undefined when no failure was recorded', () => {
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });

  it('round-trips a recorded failure cause', () => {
    recordMCPServerLastError(serverName, 'connect ECONNREFUSED 127.0.0.1:3939');
    expect(getMCPServerLastError(serverName)).toBe(
      'connect ECONNREFUSED 127.0.0.1:3939',
    );
  });

  it('keeps the most recent cause when failures repeat', () => {
    recordMCPServerLastError(serverName, 'first cause');
    recordMCPServerLastError(serverName, 'second cause');
    expect(getMCPServerLastError(serverName)).toBe('second cause');
  });

  it('keeps the recorded cause across DISCONNECTED status writes', () => {
    recordMCPServerLastError(serverName, 'HTTP 401 Unauthorized');
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    expect(getMCPServerLastError(serverName)).toBe('HTTP 401 Unauthorized');
  });

  it('clears the recorded cause when the server reaches CONNECTED', () => {
    recordMCPServerLastError(serverName, 'HTTP 401 Unauthorized');
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });

  it('clears the recorded cause when the server is removed from the registry', () => {
    recordMCPServerLastError(serverName, 'spawn ENOENT');
    removeMCPServerStatus(serverName);
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });

  it('scrubs expanded secret values from recorded failure causes', () => {
    setMCPServerExpandedSecrets(serverName, ['super-secret-token']);
    recordMCPServerLastError(
      serverName,
      'Connection closed\nstderr:\nargv=--key=super-secret-token',
    );
    expect(getMCPServerLastError(serverName)).toBe(
      'Connection closed\nstderr:\nargv=--key=[redacted]',
    );
  });

  it('scrubs overlapping secrets longest-first so no tail leaks', () => {
    setMCPServerExpandedSecrets(serverName, ['secret', 'secret-tail']);
    recordMCPServerLastError(serverName, 'stderr: secret-tail');
    expect(getMCPServerLastError(serverName)).toBe('stderr: [redacted]');
  });

  it('scrubs a bare token from an embedded placeholder expansion (R8-2)', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      headers: { Authorization: 'Bearer ${TOKEN}' },
    };
    const resolved = resolveProjectMcpServerEnvVars(raw, {
      TOKEN: 'ghp_SUPERSECRET123',
    });
    setMCPServerExpandedSecrets(
      serverName,
      collectExpandedMcpSecretValues(raw, resolved),
    );
    recordMCPServerLastError(
      serverName,
      'fatal invalid token ghp_SUPERSECRET123',
    );
    expect(getMCPServerLastError(serverName)).toBe(
      'fatal invalid token [redacted]',
    );
  });

  it('does not over-redact literal defaults in unrelated errors (round-10 Finding 2)', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      args: ['--port=${PORT:-80}'],
    };
    const resolved = resolveProjectMcpServerEnvVars(raw, {});
    setMCPServerExpandedSecrets(
      serverName,
      collectExpandedMcpSecretValues(raw, resolved),
    );
    recordMCPServerLastError(
      serverName,
      'connect ECONNREFUSED 127.0.0.1:80 after 80 retries',
    );
    expect(getMCPServerLastError(serverName)).toBe(
      'connect ECONNREFUSED 127.0.0.1:80 after 80 retries',
    );
  });

  it('does not over-redact whole-placeholder literal defaults (round-11 Finding 1)', () => {
    const raw: MCPServerConfig = {
      scope: 'project',
      command: '${BIN:-sh}',
    };
    const resolved = resolveProjectMcpServerEnvVars(raw, {});
    setMCPServerExpandedSecrets(
      serverName,
      collectExpandedMcpSecretValues(raw, resolved),
    );
    recordMCPServerLastError(serverName, 'sh: failed to start server');
    expect(getMCPServerLastError(serverName)).toBe(
      'sh: failed to start server',
    );
  });

  it('drops scrub values when the server is removed', () => {
    setMCPServerExpandedSecrets(serverName, ['super-secret-token']);
    removeMCPServerStatus(serverName);
    recordMCPServerLastError(serverName, 'argv=--key=super-secret-token');
    expect(getMCPServerLastError(serverName)).toBe(
      'argv=--key=super-secret-token',
    );
  });
});
