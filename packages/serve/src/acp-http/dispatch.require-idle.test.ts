/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { AcpDispatcher } from './dispatch.js';
import { ConnectionRegistry } from './connection-registry.js';

describe('ACP session/close requireIdle validation', () => {
  it('rejects non-boolean requireIdle before revoking ownership or closing', async () => {
    const registry = new ConnectionRegistry();
    const closeSession = vi.fn();
    const bridge = { closeSession } as unknown as HttpAcpBridge;
    const dispatcher = new AcpDispatcher(
      bridge,
      '/workspace',
      () => ({}),
      {} as never,
      {} as never,
      {} as never,
    );
    const conn = registry.create(true)!;
    conn.ownedSessions.add('sess-1');
    const send = vi
      .spyOn(conn, 'sendConn')
      .mockResolvedValue(undefined as never);
    try {
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 22,
        method: 'session/close',
        params: { sessionId: 'sess-1', requireIdle: 'true' },
      });
      expect(closeSession).not.toHaveBeenCalled();
      expect(conn.ownedSessions.has('sess-1')).toBe(true);
      expect(send).toHaveBeenCalled();
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        error: { code: -32602 },
      });
    } finally {
      registry.dispose();
    }
  });
});
