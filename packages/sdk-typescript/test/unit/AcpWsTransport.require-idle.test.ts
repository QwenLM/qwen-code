/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AcpWsTransport } from '../../src/daemon/AcpWsTransport.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

describe('AcpWsTransport conditional close', () => {
  it('maps SDK requireIdle close to 409 busy and 204 success', async () => {
    const originalWebSocket = globalThis.WebSocket;
    const originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    let busy = true;
    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;

      constructor() {
        queueMicrotask(() => this.onopen?.());
      }

      send(payload: string) {
        const request = JSON.parse(payload) as {
          id: number;
          method?: string;
        };
        if (request.method === 'initialize') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: request.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              }),
            }),
          );
          return;
        }
        queueMicrotask(() =>
          this.onmessage?.({
            data: JSON.stringify(
              busy
                ? {
                    jsonrpc: '2.0',
                    id: request.id,
                    error: {
                      code: -32603,
                      message: 'busy',
                      data: {
                        errorKind: 'session_busy',
                        httpStatus: 409,
                      },
                    },
                  }
                : {
                    jsonrpc: '2.0',
                    id: request.id,
                    result: {},
                  },
            ),
          }),
        );
      }

      close() {
        this.onclose?.();
      }
    }
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: FakeWebSocket,
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              v: 1,
              features: [],
              modelServices: [],
              transports: ['acp-ws'],
              sessionCloseRequireIdle: true,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    });
    const transport = new AcpWsTransport('ws://daemon/acp');
    const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
    try {
      await expect(
        client.closeSession('s-1', undefined, { requireIdle: true }),
      ).rejects.toMatchObject({
        status: 409,
        body: {
          data: { errorKind: 'session_busy', httpStatus: 409 },
        },
      });
      busy = false;
      await expect(
        client.closeSession('s-1', undefined, { requireIdle: true }),
      ).resolves.toBeUndefined();
    } finally {
      transport.dispose();
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: originalWebSocket,
      });
      if (originalFetch) {
        Object.defineProperty(globalThis, 'fetch', originalFetch);
      } else {
        Reflect.deleteProperty(globalThis, 'fetch');
      }
    }
  });
});
