/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { AcpDispatcher } from './dispatch.js';
import { ConnectionRegistry } from './connection-registry.js';

function makeDispatcher(bridge: Partial<HttpAcpBridge>) {
  const registry = new ConnectionRegistry();
  const dispatcher = new AcpDispatcher(
    bridge as unknown as HttpAcpBridge,
    '/workspace',
    () => ({}),
    {} as never,
    {} as never,
    {} as never,
  );
  const conn = registry.create(true)!;
  conn.ownedSessions.add('sess-1');
  const send = vi.spyOn(conn, 'sendConn').mockResolvedValue(undefined as never);
  return { registry, dispatcher, conn, send };
}

describe('ACP HTTP context usage item dispatch', () => {
  it('rejects unknown query/param keys before calling the bridge', async () => {
    const getSessionContextUsageItem = vi.fn();
    const { registry, dispatcher, conn, send } = makeDispatcher({
      getSessionContextUsageItem,
    });
    try {
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 1,
        method: '_qwen/session/context_usage_item',
        params: {
          sessionId: 'sess-1',
          category: 'systemPrompt',
          unexpected: true,
        },
      });
      expect(getSessionContextUsageItem).not.toHaveBeenCalled();
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        error: { code: -32602 },
      });
    } finally {
      registry.dispose();
    }
  });

  it('maps context_usage_item_not_found to -32004 with httpStatus 404 and no raw detail', async () => {
    const getSessionContextUsageItem = vi.fn().mockRejectedValue(
      Object.assign(new Error('private upstream detail'), {
        data: { errorKind: 'context_usage_item_not_found' },
      }),
    );
    const { registry, dispatcher, conn, send } = makeDispatcher({
      getSessionContextUsageItem,
    });
    try {
      await dispatcher.handle(conn, {
        jsonrpc: '2.0',
        id: 2,
        method: '_qwen/session/context_usage_item',
        params: {
          sessionId: 'sess-1',
          category: 'skills',
          itemKey: 'missing',
        },
      });
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        error: {
          code: -32004,
          message: 'Context item not found',
          data: { errorKind: 'context_usage_item_not_found', httpStatus: 404 },
        },
      });
      expect(JSON.stringify(send.mock.calls[0]?.[0])).not.toContain(
        'private upstream detail',
      );
    } finally {
      registry.dispose();
    }
  });
});
