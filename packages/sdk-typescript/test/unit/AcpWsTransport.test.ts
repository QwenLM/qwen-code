/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { AcpWsTransport } from '../../src/daemon/AcpWsTransport.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';
import { DaemonTransportClosedError } from '../../src/daemon/DaemonTransport.js';
import {
  matchRoute,
  synthesizeResponse,
  jsonRpcErrorToHttpStatus,
} from '../../src/daemon/acpTransportUtils.js';

// ---------------------------------------------------------------------------
// Since real WebSocket testing is impractical, we test:
// 1. Constructor & static properties
// 2. The route matching + response synthesis used by AcpWsTransport
// 3. Dispose behavior
// 4. acpTransportUtils shared helpers
// ---------------------------------------------------------------------------

describe('AcpWsTransport', () => {
  // ---- Static properties ------------------------------------------------

  describe('static properties', () => {
    it('type is "acp-ws"', () => {
      const transport = new AcpWsTransport('ws://localhost:8080/acp');
      expect(transport.type).toBe('acp-ws');
      transport.dispose();
    });

    it('supportsReplay is false', () => {
      const transport = new AcpWsTransport('ws://localhost:8080/acp');
      expect(transport.supportsReplay).toBe(false);
      transport.dispose();
    });

    it('connected starts as false', () => {
      const transport = new AcpWsTransport('ws://localhost:8080/acp');
      expect(transport.connected).toBe(false);
      transport.dispose();
    });
  });

  // ---- Constructor ------------------------------------------------------

  describe('constructor', () => {
    it('stores wsUrl and optional token', () => {
      const t1 = new AcpWsTransport('ws://host/acp', 'tok-123');
      expect(t1.type).toBe('acp-ws');
      t1.dispose();

      const t2 = new AcpWsTransport('ws://host/acp');
      expect(t2.type).toBe('acp-ws');
      t2.dispose();
    });

    it('uses REST capabilities instead of the ACP initialize envelope', async () => {
      const originalWebSocket = globalThis.WebSocket;
      const originalFetch = Object.getOwnPropertyDescriptor(
        globalThis,
        'fetch',
      );
      class FakeWebSocket {
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;

        constructor() {
          queueMicrotask(() => this.onopen?.());
        }

        send(payload: string) {
          const request = JSON.parse(payload) as { id: number };
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: request.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              }),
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
      const restFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          synthesizeResponse(200, {
            v: 1,
            mode: 'http-bridge',
            features: ['session_id_override'],
            transports: ['acp-ws'],
          }),
        )
        .mockResolvedValueOnce(
          synthesizeResponse(200, {
            v: 1,
            mode: 'http-bridge',
            features: { standbyBind: true, bootstrapAndPromptV1: false },
            transports: ['acp-ws'],
          }),
        );
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        value: restFetch,
      });
      const transport = new AcpWsTransport('ws://daemon/acp');

      try {
        const response = await transport.fetch('http://daemon/capabilities', {
          method: 'GET',
        });
        await expect(response.json()).resolves.toMatchObject({
          features: ['session_id_override'],
        });
        const standbyRes = await transport.fetch('http://daemon/capabilities', {
          method: 'GET',
        });
        await expect(standbyRes.json()).resolves.toMatchObject({
          features: { standbyBind: true, bootstrapAndPromptV1: false },
        });
        expect(restFetch).toHaveBeenCalledTimes(2);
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

    it('constructs when globalThis.fetch is undefined', () => {
      const originalFetch = Object.getOwnPropertyDescriptor(
        globalThis,
        'fetch',
      );
      Reflect.deleteProperty(globalThis, 'fetch');
      try {
        expect(() => new AcpWsTransport('ws://host/acp')).not.toThrow();
      } finally {
        if (originalFetch) {
          Object.defineProperty(globalThis, 'fetch', originalFetch);
        }
      }
    });

    it('falls back for a malformed 200 and preserves REST errors', async () => {
      const originalWebSocket = globalThis.WebSocket;
      const originalFetch = Object.getOwnPropertyDescriptor(
        globalThis,
        'fetch',
      );
      class FakeWebSocket {
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;

        constructor() {
          queueMicrotask(() => this.onopen?.());
        }

        send(payload: string) {
          const request = JSON.parse(payload) as { id: number };
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: request.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              }),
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
      // A reverse proxy / SPA answering 200 with a body that is not the
      // daemon capabilities envelope must not be accepted as one.
      const restFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          synthesizeResponse(200, { index: 'spa fallback, no features' }),
        )
        .mockResolvedValueOnce(
          synthesizeResponse(401, { error: 'unauthorized' }),
        );
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        value: restFetch,
      });
      const transport = new AcpWsTransport('ws://daemon/acp');

      try {
        const response = await transport.fetch('http://daemon/capabilities', {
          method: 'GET',
        });
        await expect(response.json()).resolves.toMatchObject({
          protocolVersion: 1,
          features: [],
        });
        const unauthorized = await transport.fetch(
          'http://daemon/capabilities',
          { method: 'GET' },
        );
        expect(unauthorized.status).toBe(401);
        expect(restFetch).toHaveBeenCalledTimes(2);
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

  describe('connected session transport', () => {
    let original: PropertyDescriptor | undefined;
    let frames: Array<Record<string, unknown>>;
    let emitMessage: ((data: string) => void) | null;
    let transport: AcpWsTransport;

    beforeEach(() => {
      original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
      frames = [];
      emitMessage = null;
      class FakeWebSocket {
        static readonly OPEN = 1;
        readonly readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          emitMessage = (data: string) => this.onmessage?.({ data });
          queueMicrotask(() => this.onopen?.());
        }
        send(payload: string) {
          const frame = JSON.parse(payload) as Record<string, unknown>;
          frames.push(frame);
          if (frame['method'] === 'initialize')
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id: frame['id'],
                  result: { protocolVersion: 1, agentCapabilities: {} },
                }),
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
      transport = new AcpWsTransport('ws://daemon/acp');
    });

    afterEach(() => {
      transport.dispose();
      if (original) Object.defineProperty(globalThis, 'WebSocket', original);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    });

    it.each(['null', '42', 'true', '"text"', '[]'])(
      'ignores %s and delivers the next notification on the same socket',
      async (frame) => {
        let ready!: () => void;
        const streamReady = new Promise<void>((resolve) => {
          ready = resolve;
        });
        const events = transport.subscribeEvents('s-1', {
          onEventStreamReady: ready,
        });
        const next = events.next();
        await streamReady;
        try {
          expect.soft(() => emitMessage!(frame)).not.toThrow();
          emitMessage!(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-1',
                update: { sessionUpdate: 'agent_message_chunk' },
              },
            }),
          );
          await expect(next).resolves.toMatchObject({
            value: { type: 'agent_message_chunk' },
          });
        } finally {
          await events.return(undefined);
        }
      },
    );

    it('unblocks prompt submission on an idle ACP WebSocket subscription', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
      const session = new DaemonSessionClient({
        client,
        session: { sessionId: 'sa-1', workspaceCwd: '', attached: false },
      });
      const controller = new AbortController();
      const read = session.events({ signal: controller.signal }).next();
      try {
        await session.waitForEventStream(AbortSignal.timeout(1000));
      } finally {
        controller.abort();
        await read.catch(() => undefined);
      }
    });

    it('preserves both explicit cancellation reason and header client identity', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
      await client.cancel('s-1', 'client-1', { cancelReason: 'interrupted' });
      expect(
        frames.filter((frame) => frame['method'] === 'session/cancel'),
      ).toEqual([
        expect.objectContaining({
          params: {
            sessionId: 's-1',
            _meta: {
              'qwen.cancelReason': 'interrupted',
              clientId: 'client-1',
            },
          },
        }),
      ]);
    });

    it('synthesizes HTTP 204 for _qwen/session/detach so DaemonClient.detachSession resolves', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
      const rawPromise = transport.fetch(
        'http://daemon/session/s-detach/detach',
        { method: 'POST', headers: { 'x-qwen-client-id': 'client-1' } },
      );
      await vi.waitFor(() =>
        expect(
          frames.some((frame) => frame['method'] === '_qwen/session/detach'),
        ).toBe(true),
      );
      const firstFrame = frames.find(
        (frame) => frame['method'] === '_qwen/session/detach',
      )!;
      emitMessage!(
        JSON.stringify({
          jsonrpc: '2.0',
          id: firstFrame['id'],
          result: { ok: true },
        }),
      );
      const raw = await rawPromise;
      expect(raw.status).toBe(204);
      expect(await raw.text()).toBe('');

      const detachPromise = client.detachSession('s-detach', 'client-1');
      await vi.waitFor(() =>
        expect(
          frames.filter((frame) => frame['method'] === '_qwen/session/detach'),
        ).toHaveLength(2),
      );
      const secondFrame = frames
        .filter((frame) => frame['method'] === '_qwen/session/detach')
        .at(-1)!;
      emitMessage!(
        JSON.stringify({
          jsonrpc: '2.0',
          id: secondFrame['id'],
          result: { ok: true },
        }),
      );
      await expect(detachPromise).resolves.toBeUndefined();
    });

    it.each([
      [undefined, 'interrupted'],
      ['caller stopped', 'interrupted'],
    ] as const)(
      'forwards an abort as %s cancellation',
      async (reason, expected) => {
        const controller = new AbortController();
        const request = transport.fetch('http://daemon/session/s1/prompt', {
          method: 'POST',
          body: '{}',
          signal: controller.signal,
        });
        await vi.waitFor(() =>
          expect(
            frames.some((frame) => frame['method'] === 'session/prompt'),
          ).toBe(true),
        );
        controller.abort(reason);
        await expect(request).rejects.toMatchObject({ name: 'AbortError' });
        expect(frames).toContainEqual(
          expect.objectContaining({
            method: 'session/cancel',
            params: {
              sessionId: 's1',
              _meta: { 'qwen.cancelReason': expected },
            },
          }),
        );
      },
    );

    it.each([
      ['string-id (Managed Agent)', 'permission-act_1', 'act_1'],
      ['numeric-id (Daemon)', 99, 'req_99'],
    ] as const)(
      'maps %s session/request_permission to canonical permission_request event',
      async (_label, rpcId, requestId) => {
        const controller = new AbortController();
        let markReady: (() => void) | undefined;
        const streamReady = new Promise<void>((resolve) => {
          markReady = resolve;
        });
        const iter = transport.subscribeEvents('sa-1', {
          signal: controller.signal,
          onEventStreamReady: () => markReady?.(),
        });
        const nextEvent = iter.next();
        await streamReady;
        emitMessage?.(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            method: 'session/request_permission',
            params: {
              sessionId: 'sa-1',
              _meta: { qwen: { requestId } },
              toolCall: { toolCallId: 'call-1', title: 'run_shell_command' },
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              ],
            },
          }),
        );
        try {
          const { value } = await nextEvent;
          expect(value).toMatchObject({
            v: 1,
            type: 'permission_request',
            data: {
              requestId,
              sessionId: 'sa-1',
              toolCall: { toolCallId: 'call-1', title: 'run_shell_command' },
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              ],
            },
            _meta: { qwen: { requestId } },
          });
          expect(typeof value?.id).toBe('number');
        } finally {
          controller.abort();
          await iter.return?.(undefined);
        }
      },
    );

    it('does not swallow numeric-id server requests as JSON-RPC responses', async () => {
      const controller = new AbortController();
      const pendingPrompt = transport.fetch(
        'http://daemon/session/sa-1/prompt',
        {
          method: 'POST',
          body: JSON.stringify({ prompt: [{ type: 'text', text: 'hi' }] }),
          signal: controller.signal,
        },
      );
      await vi.waitFor(() =>
        expect(
          frames.some((frame) => frame['method'] === 'session/prompt'),
        ).toBe(true),
      );
      const promptFrame = frames.find(
        (frame) => frame['method'] === 'session/prompt',
      )!;
      const promptId = promptFrame['id'] as number;

      // Server sends session/request_permission sharing the same numeric id; must NOT resolve pendingPrompt.
      emitMessage?.(
        JSON.stringify({
          jsonrpc: '2.0',
          id: promptId,
          method: 'session/request_permission',
          params: {
            sessionId: 'sa-1',
            _meta: { qwen: { requestId: 'req-same-id' } },
            toolCall: { toolCallId: 'call-1', title: 'shell' },
            options: [],
          },
        }),
      );

      // Actual JSON-RPC response resolves the prompt.
      emitMessage?.(
        JSON.stringify({
          jsonrpc: '2.0',
          id: promptId,
          result: { stopReason: 'end_turn' },
        }),
      );
      const res = await pendingPrompt;
      await expect(res.json()).resolves.toEqual({ stopReason: 'end_turn' });
    });

    it('negotiates async subprotocols via getProtocols and routes Client-MCP frames', async () => {
      const originalWebSocket = globalThis.WebSocket;
      let capturedProtocols: unknown;
      const sent: string[] = [];
      let socketInstance: {
        onmessage: ((event: { data: string }) => void) | null;
        onclose: ((event: { code: number; reason: string }) => void) | null;
      } | null = null;
      class ProtocolFakeWebSocket {
        static readonly OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;

        constructor(_url: string, protocols?: unknown) {
          capturedProtocols = protocols;
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          socketInstance = this;
          queueMicrotask(() => this.onopen?.());
        }

        send(payload: string) {
          sent.push(payload);
          const frame = JSON.parse(payload) as Record<string, unknown>;
          if (
            frame['method'] === 'initialize' &&
            typeof frame['id'] === 'number'
          ) {
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id: frame['id'],
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: {
                      _meta: { qwen: { clientMcpOverWs: true } },
                    },
                  },
                }),
              }),
            );
          }
        }

        close() {
          this.onclose?.();
        }
      }
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: ProtocolFakeWebSocket,
      });

      const mcpFrames: Record<string, unknown>[] = [];
      let ticketCounter = 0;
      const getProtocols = vi.fn(async () => [
        'qwen-ws',
        `qwen-bearer.ticket-${++ticketCounter}`,
      ]);
      const transport = new AcpWsTransport(
        'ws://managed/acp',
        undefined,
        vi.fn(async () => synthesizeResponse(404, {})),
        {
          getProtocols,
          onMcpFrame: (frame) => mcpFrames.push(frame),
        },
      );
      try {
        expect(
          transport.sendMcpFrame({
            type: 'mcp_register',
            server: 'local-files',
          }),
        ).toBe(false);
        const capRes = await transport.fetch('http://managed/capabilities', {
          method: 'GET',
        });
        expect(capRes.status).toBe(200);
        expect(getProtocols).toHaveBeenCalledOnce();
        expect(capturedProtocols).toEqual(['qwen-ws', 'qwen-bearer.ticket-1']);

        expect(
          transport.sendMcpFrame({
            type: 'mcp_register',
            server: 'local-files',
            sessionId: 'sess-1',
          }),
        ).toBe(true);
        expect(JSON.parse(sent.at(-1)!)).toEqual({
          type: 'mcp_register',
          server: 'local-files',
          sessionId: 'sess-1',
        });

        socketInstance!.onmessage?.({
          data: JSON.stringify({
            type: 'mcp_registered',
            server: 'local-files',
            toolCount: 4,
          }),
        });
        expect(mcpFrames).toEqual([
          { type: 'mcp_registered', server: 'local-files', toolCount: 4 },
        ]);

        // Reconnect must invoke getProtocols again so single-use tickets are never replayed.
        socketInstance!.onclose?.({ code: 1006, reason: 'closed' });
        const capRes2 = await transport.fetch('http://managed/capabilities', {
          method: 'GET',
        });
        expect(capRes2.status).toBe(200);
        expect(getProtocols).toHaveBeenCalledTimes(2);
        expect(capturedProtocols).toEqual(['qwen-ws', 'qwen-bearer.ticket-2']);
      } finally {
        transport.dispose();
        Object.defineProperty(globalThis, 'WebSocket', {
          configurable: true,
          value: originalWebSocket,
        });
      }
    });

    it('passes synchronous subprotocols from getProtocols in browser environments', async () => {
      const originalWebSocket = globalThis.WebSocket;
      const originalWindow = Object.getOwnPropertyDescriptor(
        globalThis,
        'window',
      );
      let capturedProtocols: unknown;
      class BrowserFakeWebSocket {
        static readonly OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;

        constructor(_url: string, protocols?: unknown) {
          capturedProtocols = protocols;
          queueMicrotask(() => this.onopen?.());
        }

        send(payload: string) {
          const frame = JSON.parse(payload) as { id?: number };
          if (typeof frame.id === 'number') {
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id: frame.id,
                  result: { protocolVersion: 1 },
                }),
              }),
            );
          }
        }

        close() {
          this.onclose?.();
        }
      }
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: BrowserFakeWebSocket,
      });
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { document: {} },
      });

      const transport = new AcpWsTransport(
        'ws://daemon/acp',
        undefined,
        vi.fn(async () => synthesizeResponse(404, {})),
        { getProtocols: () => ['qwen-ws', 'qwen-bearer.browser-ticket'] },
      );
      try {
        await transport.fetch('http://daemon/capabilities', { method: 'GET' });
        expect(capturedProtocols).toEqual([
          'qwen-ws',
          'qwen-bearer.browser-ticket',
        ]);
      } finally {
        transport.dispose();
        Object.defineProperty(globalThis, 'WebSocket', {
          configurable: true,
          value: originalWebSocket,
        });
        if (originalWindow) {
          Object.defineProperty(globalThis, 'window', originalWindow);
        } else {
          Reflect.deleteProperty(globalThis, 'window');
        }
      }
    });

    it('rejects connect cleanly with a valid WHATWG close code when initialize returns an error', async () => {
      const originalWebSocket = globalThis.WebSocket;
      const closeCalls: Array<{ code?: number; reason?: string }> = [];
      class StrictCloseFakeWebSocket {
        static readonly OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;

        constructor() {
          queueMicrotask(() => this.onopen?.());
        }

        send(payload: string) {
          const frame = JSON.parse(payload) as { id?: number; method?: string };
          if (frame.method === 'initialize' && typeof frame.id === 'number') {
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id: frame.id,
                  error: { code: -32602, message: 'initialize refused' },
                }),
              }),
            );
          }
        }

        close(code?: number, reason?: string) {
          if (
            code !== undefined &&
            code !== 1000 &&
            (code < 3000 || code > 4999)
          ) {
            throw new DOMException('invalid code', 'InvalidAccessError');
          }
          closeCalls.push({ code, reason });
          // Real WebSocket implementations deliver `close` asynchronously.
        }
      }
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: StrictCloseFakeWebSocket,
      });

      const transport = new AcpWsTransport('ws://managed/acp');
      try {
        await expect(
          transport.fetch('http://managed/capabilities', { method: 'GET' }),
        ).rejects.toThrow(/WebSocket initialize failed: initialize refused/);
        expect(transport.connected).toBe(false);
        expect(closeCalls).toEqual([
          { code: 1000, reason: 'Initialize failed' },
        ]);
      } finally {
        transport.dispose();
        Object.defineProperty(globalThis, 'WebSocket', {
          configurable: true,
          value: originalWebSocket,
        });
      }
    });

    it('times out a stalled getProtocols hook so connect does not hang forever', async () => {
      vi.useFakeTimers();
      const transport = new AcpWsTransport(
        'ws://managed/acp',
        undefined,
        vi.fn(async () => synthesizeResponse(404, {})),
        {
          getProtocols: () => new Promise<readonly string[]>(() => {}),
        },
      );
      try {
        const settled = transport
          .fetch('http://managed/capabilities', { method: 'GET' })
          .then(
            () => null,
            (err: unknown) => err,
          );
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await settled).toBeInstanceOf(DaemonTransportClosedError);
      } finally {
        transport.dispose();
        vi.useRealTimers();
      }
    });

    it('ignores a delayed close event from a failed socket after a retry creates a successor socket', async () => {
      const originalWebSocket = globalThis.WebSocket;
      const instances: InterleavingFakeWebSocket[] = [];
      let staleOnClose:
        | ((event: { code: number; reason: string }) => void)
        | null = null;

      class InterleavingFakeWebSocket {
        static readonly OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: ((event: { code: number; reason: string }) => void) | null =
          null;
        onerror: (() => void) | null = null;
        readonly index: number;

        constructor() {
          this.index = instances.length;
          instances.push(this);
          if (this.index === 0) {
            // Delay capturing the first socket's onclose until connect() attaches it.
            queueMicrotask(() => {
              staleOnClose = this.onclose;
              this.onopen?.();
            });
          }
        }

        send(payload: string) {
          const frame = JSON.parse(payload) as { id?: number; method?: string };
          if (frame.method === 'initialize' && typeof frame.id === 'number') {
            queueMicrotask(() => {
              if (this.index === 0) {
                this.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id: frame.id,
                    error: { code: -32602, message: 'stale ticket' },
                  }),
                });
              } else {
                this.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id: frame.id,
                    result: { protocolVersion: 1 },
                  }),
                });
              }
            });
          } else if (
            frame.method === 'session/list' &&
            typeof frame.id === 'number'
          ) {
            queueMicrotask(() => {
              this.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id: frame.id,
                  result: { sessions: [] },
                }),
              });
            });
          }
        }

        close() {
          this.readyState = 3;
        }
      }

      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: InterleavingFakeWebSocket,
      });

      const transport = new AcpWsTransport('ws://managed/acp');
      try {
        await expect(
          transport.fetch('http://managed/workspace/ws-1/sessions', {
            method: 'GET',
          }),
        ).rejects.toThrow(/WebSocket initialize failed: stale ticket/);
        expect(instances).toHaveLength(1);
        expect(staleOnClose).not.toBeNull();

        // Retry immediately before the dying socket's close event arrives.
        const retryPromise = transport.fetch(
          'http://managed/workspace/ws-1/sessions',
          {
            method: 'GET',
          },
        );
        expect(instances).toHaveLength(2);
        const successor = instances[1]!;

        // Deliver ws1's stale close while ws2 is connecting; it must not clobber ws2.
        staleOnClose!({ code: 1000, reason: 'Initialize failed' });

        // Now ws2 opens and finishes initialize + serves the retried request.
        successor.onopen?.();
        const res = await retryPromise;
        expect(res.status).toBe(200);
        expect(transport.connected).toBe(true);
        expect(
          transport.sendMcpFrame({
            type: 'mcp_register',
            server: 'local-files',
          }),
        ).toBe(true);

        // Subsequent requests continue using ws2 without wedging or opening a third socket.
        const res2 = await transport.fetch(
          'http://managed/workspace/ws-1/sessions',
          {
            method: 'GET',
          },
        );
        expect(res2.status).toBe(200);
        expect(instances).toHaveLength(2);
      } finally {
        transport.dispose();
        Object.defineProperty(globalThis, 'WebSocket', {
          configurable: true,
          value: originalWebSocket,
        });
      }
    });
  });

  // ---- dispose() --------------------------------------------------------

  describe('dispose()', () => {
    it('sets connected to false', () => {
      const transport = new AcpWsTransport('ws://host/acp');
      transport.dispose();
      expect(transport.connected).toBe(false);
    });

    it('is idempotent', () => {
      const transport = new AcpWsTransport('ws://host/acp');
      transport.dispose();
      expect(() => transport.dispose()).not.toThrow();
    });

    it('fetch throws after dispose', async () => {
      const transport = new AcpWsTransport('ws://host/acp');
      transport.dispose();
      await expect(
        transport.fetch('http://h/capabilities', { method: 'GET' }),
      ).rejects.toThrow(DaemonTransportClosedError);
    });

    it('subscribeEvents throws after dispose', async () => {
      const transport = new AcpWsTransport('ws://host/acp');
      transport.dispose();
      const gen = transport.subscribeEvents('s1');
      await expect(gen.next()).rejects.toThrow(DaemonTransportClosedError);
    });
  });
});

// ---------------------------------------------------------------------------
// acpTransportUtils — shared by both AcpWsTransport and AcpHttpTransport
// ---------------------------------------------------------------------------

describe('acpTransportUtils', () => {
  // ---- matchRoute -------------------------------------------------------

  describe('matchRoute', () => {
    it('returns null for unknown path', () => {
      expect(matchRoute('/totally-unknown', 'GET')).toBeNull();
    });
  });

  // ---- synthesizeResponse -----------------------------------------------

  describe('synthesizeResponse', () => {
    it('creates a response with the given status', () => {
      const res = synthesizeResponse(200, { hello: 'world' });
      expect(res.status).toBe(200);
    });

    it('JSON-encodes the body', async () => {
      const res = synthesizeResponse(200, { key: 'value' });
      const body = await res.json();
      expect(body).toEqual({ key: 'value' });
    });

    it('sets content-type to application/json when body is present', () => {
      const res = synthesizeResponse(200, { data: true });
      expect(res.headers.get('content-type')).toBe('application/json');
    });

    it('returns empty body for null', async () => {
      const res = synthesizeResponse(204, null);
      expect(res.status).toBe(204);
      const text = await res.text();
      expect(text).toBe('');
    });

    it('handles nested objects', async () => {
      const res = synthesizeResponse(200, { a: { b: [1, 2, 3] } });
      const body = await res.json();
      expect(body.a.b).toEqual([1, 2, 3]);
    });
  });

  // ---- jsonRpcErrorToHttpStatus -----------------------------------------

  describe('jsonRpcErrorToHttpStatus', () => {
    it('-32600 (invalid request) → 400', () => {
      expect(jsonRpcErrorToHttpStatus(-32600)).toBe(400);
    });

    it('-32601 (method not found) → 404', () => {
      expect(jsonRpcErrorToHttpStatus(-32601)).toBe(404);
    });

    it('-32602 (invalid params) → 400', () => {
      expect(jsonRpcErrorToHttpStatus(-32602)).toBe(400);
    });

    it('-32603 (internal error) → 500', () => {
      expect(jsonRpcErrorToHttpStatus(-32603)).toBe(500);
    });

    it('-32700 (parse error) → 400', () => {
      expect(jsonRpcErrorToHttpStatus(-32700)).toBe(400);
    });

    it('unknown code → 500 (default)', () => {
      expect(jsonRpcErrorToHttpStatus(-1)).toBe(500);
      expect(jsonRpcErrorToHttpStatus(42)).toBe(500);
    });
  });
});

// ---------------------------------------------------------------------------
// Event queue cap & session filter behavior
// These are tested via the exported MAX_GENERATOR_QUEUE_SIZE constant
// behavior description; we verify the constant indirectly via route table
// since the queue is internal.
// ---------------------------------------------------------------------------

describe('AcpWsTransport – route mapping used by fetch()', () => {
  // These tests verify that the URL→method mapping the transport would
  // use at runtime is correct. In a real scenario, `fetch()` calls
  // `matchRoute()` internally.

  it('POST /session/:id/load extracts sessionId', () => {
    const result = matchRoute('/session/my-session/load', 'POST');
    expect(result).not.toBeNull();
    const params = result!.mapping.extractParams(
      result!.segments,
      { checkpoint: 5 },
      'POST',
    );
    expect(params).toEqual({ sessionId: 'my-session', checkpoint: 5 });
  });

  it('GET /workspace/path/to/file extracts path', () => {
    const result = matchRoute('/workspace/path/to/file', 'GET');
    expect(result).not.toBeNull();
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params.path).toBe('path/to/file');
  });

  it('PATCH /session/:id/metadata extracts sessionId', () => {
    const result = matchRoute('/session/s5/metadata', 'PATCH');
    expect(result).not.toBeNull();
    const params = result!.mapping.extractParams(
      result!.segments,
      { title: 'new' },
      'PATCH',
    );
    expect(params.sessionId).toBe('s5');
    expect(params.title).toBe('new');
  });
});
