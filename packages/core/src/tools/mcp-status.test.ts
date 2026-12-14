/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getMCPServerLastError,
  isMCPServerTeardownIntent,
  markMCPServerTeardownIntent,
  MCPServerStatus,
  recordMCPConnectionStatus,
  recordMCPServerLastError,
  removeMCPServerStatus,
  subscribeMCPConnectionStatus,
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
});

describe('mcp-status teardown intent (issue #12160)', () => {
  // A deliberate teardown and abort damage both write
  // `CONNECTED -> DISCONNECTED`; the owner records its intent so abort
  // recovery can tell them apart.
  const serverName = 'teardown-intent-server';

  afterEach(() => {
    removeMCPServerStatus(serverName);
  });

  it('reports no intent by default', () => {
    expect(isMCPServerTeardownIntent(serverName)).toBe(false);
  });

  it('reports the intent once the owner records it', () => {
    markMCPServerTeardownIntent(serverName);
    expect(isMCPServerTeardownIntent(serverName)).toBe(true);
  });

  it('survives the DISCONNECTED write the teardown itself performs', () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    markMCPServerTeardownIntent(serverName);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    expect(isMCPServerTeardownIntent(serverName)).toBe(true);
  });

  it('drops the intent when the server reaches CONNECTED again', () => {
    markMCPServerTeardownIntent(serverName);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    expect(isMCPServerTeardownIntent(serverName)).toBe(false);
  });

  it('drops the intent when the server is removed from the registry', () => {
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    markMCPServerTeardownIntent(serverName);
    removeMCPServerStatus(serverName);
    expect(isMCPServerTeardownIntent(serverName)).toBe(false);
  });
});

describe('per-connection status subscriptions', () => {
  it('notifies only the subscribed connection and stops after unsubscribe', () => {
    const first = {};
    const second = {};
    const firstListener = vi.fn();
    const secondListener = vi.fn();
    const unsubscribeFirst = subscribeMCPConnectionStatus(first, firstListener);
    const unsubscribeSecond = subscribeMCPConnectionStatus(
      second,
      secondListener,
    );

    recordMCPConnectionStatus(first, MCPServerStatus.CONNECTED);
    recordMCPConnectionStatus(second, MCPServerStatus.DISCONNECTED);
    unsubscribeFirst();
    unsubscribeFirst();
    recordMCPConnectionStatus(first, MCPServerStatus.DISCONNECTED);
    unsubscribeSecond();

    expect(firstListener).toHaveBeenCalledExactlyOnceWith(
      MCPServerStatus.CONNECTED,
    );
    expect(secondListener).toHaveBeenCalledExactlyOnceWith(
      MCPServerStatus.DISCONNECTED,
    );
  });

  it('uses a listener snapshot when a callback changes subscriptions', () => {
    const connection = {};
    const later = vi.fn();
    const removed = vi.fn();
    let unsubscribeRemoved = () => {};
    const unsubscribeFirst = subscribeMCPConnectionStatus(connection, () => {
      unsubscribeRemoved();
      subscribeMCPConnectionStatus(connection, later);
    });
    unsubscribeRemoved = subscribeMCPConnectionStatus(connection, removed);

    recordMCPConnectionStatus(connection, MCPServerStatus.CONNECTED);
    expect(removed).toHaveBeenCalledOnce();
    expect(later).not.toHaveBeenCalled();

    unsubscribeFirst();
    recordMCPConnectionStatus(connection, MCPServerStatus.DISCONNECTED);
    expect(removed).toHaveBeenCalledOnce();
    expect(later).toHaveBeenCalledExactlyOnceWith(MCPServerStatus.DISCONNECTED);
  });
});
