import { describe, expect, it, vi } from 'vitest';
import {
  ManagedAcpClient,
  parseManagedAcpConfigState,
  type ManagedAcpNotify,
  type ManagedAcpPermission,
  type ManagedAcpWebSocketLike,
} from './managed-acp-client';

describe('ManagedAcpClient WebSocket ticket auth, Client-MCP, _qwen/notify, and extensions', () => {
  it('connects over ticket-authenticated WebSocket, handles _qwen/notify, Client-MCP frames, and session RPCs', async () => {
    const sent: Record<string, unknown>[] = [];
    let activeWs!: ManagedAcpWebSocketLike;
    let capturedUrl = '';
    let capturedProtocols: string[] = [];

    const webSocketFactory = vi.fn(
      (url: string, protocols: string[]): ManagedAcpWebSocketLike => {
        capturedUrl = url;
        capturedProtocols = protocols;
        const ws: ManagedAcpWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(data: string) {
            const frame = JSON.parse(data) as Record<string, unknown>;
            sent.push(frame);
            const id = frame['id'];
            const method = frame['method'];
            if (method === 'initialize') {
              queueMicrotask(() =>
                ws.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: {
                        loadSession: true,
                        promptCapabilities: {
                          image: true,
                          embeddedContext: true,
                        },
                        _meta: {
                          qwen: {
                            clientMcpOverWs: true,
                            methods: [
                              '_qwen/session/update_metadata',
                              '_qwen/session/context_usage',
                              '_qwen/sessions/archive',
                            ],
                          },
                        },
                      },
                    },
                  }),
                }),
              );
            } else if (method === 'session/new') {
              queueMicrotask(() =>
                ws.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      sessionId: 'ws-sess-1',
                      configOptions: [
                        {
                          category: 'model',
                          currentValue: 'qwen-max',
                          options: [
                            { value: 'qwen-max', name: 'Qwen Max' },
                            { value: 'qwen-plus', name: 'Qwen Plus' },
                          ],
                        },
                        {
                          category: 'mode',
                          currentValue: 'default',
                          options: [
                            { value: 'default', name: 'Default' },
                            { value: 'plan', name: 'Plan' },
                          ],
                        },
                      ],
                    },
                  }),
                }),
              );
            } else if (
              method === 'session/set_model' ||
              method === 'session/set_mode' ||
              method === '_qwen/session/update_metadata' ||
              method === '_qwen/sessions/archive'
            ) {
              queueMicrotask(() =>
                ws.onmessage?.({
                  data: JSON.stringify({ jsonrpc: '2.0', id, result: {} }),
                }),
              );
            } else if (method === '_qwen/session/context_usage') {
              queueMicrotask(() =>
                ws.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      usage: {
                        modelName: 'qwen-plus',
                        totalTokens: 1200,
                        contextWindowSize: 32000,
                      },
                    },
                  }),
                }),
              );
            } else if (method === 'session/prompt') {
              queueMicrotask(() =>
                ws.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: { stopReason: 'end_turn' },
                  }),
                }),
              );
            }
          },
          close() {
            ws.onclose?.({ code: 1000, reason: 'closed' });
          },
        };
        activeWs = ws;
        queueMicrotask(() => ws.onopen?.({}));
        return ws;
      },
    );

    const ticketCalls: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      ticketCalls.push(`${init?.method} ${String(url)}`);
      return Response.json({
        ticket: 'single-use-ticket-1',
        expiresInSeconds: 30,
      });
    });
    const onCapabilities = vi.fn();
    const onSessionState = vi.fn();
    const onNotify = vi.fn<(n: ManagedAcpNotify) => void>();
    const onMcpFrame = vi.fn();
    const onPermission = vi.fn<(p: ManagedAcpPermission) => void>();

    const client = new ManagedAcpClient({
      baseUrl: 'https://example.test/managed',
      transport: 'ws',
      fetch,
      webSocketFactory,
      onCapabilities,
      onSessionState,
      onUpdate: vi.fn(),
      onPermission,
      onNotify,
      onMcpFrame,
      onDisconnect: vi.fn(),
    });
    try {
      expect(await client.open('/workspaces/ws')).toBe('ws-sess-1');
      expect(ticketCalls).toEqual([
        'POST https://example.test/api/agent/web-shell/v1/acp/ticket',
      ]);
      expect(capturedUrl).toBe('wss://example.test/managed/acp');
      expect(capturedProtocols).toEqual([
        'qwen-ws',
        'qwen-bearer.single-use-ticket-1',
      ]);
      expect(onCapabilities).toHaveBeenCalledWith({
        loadSession: true,
        imagePrompt: true,
        embeddedContextPrompt: true,
        clientMcpOverWs: true,
        qwenMethods: [
          '_qwen/session/update_metadata',
          '_qwen/session/context_usage',
          '_qwen/sessions/archive',
        ],
      });
      expect(onSessionState).toHaveBeenCalledWith({
        sessionId: 'ws-sess-1',
        activeTurn: false,
        models: [
          { modelId: 'qwen-max', label: 'Qwen Max' },
          { modelId: 'qwen-plus', label: 'Qwen Plus' },
        ],
        currentModelId: 'qwen-max',
        modes: ['default', 'plan'],
        modeOptions: [
          { modeId: 'default', label: 'Default' },
          { modeId: 'plan', label: 'Plan' },
        ],
        currentModeId: 'default',
      });

      await client.setModel('qwen-plus');
      await client.setMode('plan');
      await client.renameSession('Renamed');
      await client.sessionLifecycle('archive');
      expect(await client.getContextUsage()).toEqual({
        modelName: 'qwen-plus',
        inputTokens: 1200,
        contextWindowSize: 32000,
      });

      const stop = await client.prompt([
        { type: 'text', text: 'Inspect image' },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ]);
      expect(stop).toBe('end_turn');
      expect(
        sent.find((frame) => frame['method'] === 'session/prompt')?.['params'],
      ).toEqual({
        sessionId: 'ws-sess-1',
        prompt: [
          { type: 'text', text: 'Inspect image' },
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
        ],
      });

      expect(
        client.sendMcpFrame({
          type: 'mcp_register',
          server: 'local-files',
          sessionId: 'ws-sess-1',
        }),
      ).toBe(true);
      activeWs.onmessage?.({
        data: JSON.stringify({
          type: 'mcp_registered',
          server: 'local-files',
          toolCount: 5,
        }),
      });
      expect(onMcpFrame).toHaveBeenCalledWith({
        type: 'mcp_registered',
        server: 'local-files',
        toolCount: 5,
      });

      activeWs.onmessage?.({
        data: JSON.stringify({
          jsonrpc: '2.0',
          id: 'permission-act-q1',
          method: 'session/request_permission',
          params: {
            sessionId: 'ws-sess-1',
            _meta: { qwen: { requestId: 'act-q1' } },
            toolCall: {
              toolCallId: 'call-q1',
              title: 'ask_user_question',
              kind: 'other',
              _meta: {
                toolName: 'ask_user_question',
                qwenInteractionKind: 'user_question',
                qwenQuestions: [
                  {
                    id: 'q1',
                    header: 'Target',
                    question: 'Pick environment',
                    multiSelect: false,
                    options: [
                      { id: 'opt-1', label: 'Staging', description: 'Safe' },
                    ],
                  },
                ],
              },
            },
            options: [
              { optionId: 'proceed_once', name: 'Submit', kind: 'allow_once' },
              { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
            ],
          },
        }),
      });
      expect(onPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'permission-act-q1',
          requestId: 'act-q1',
          interactionKind: 'user_question',
          questions: [
            expect.objectContaining({
              id: 'q1',
              header: 'Target',
              question: 'Pick environment',
            }),
          ],
        }),
      );
      await client.respond('permission-act-q1', 'proceed_once', [
        { questionId: 'q1', optionIds: ['opt-1'] },
      ]);
      expect(sent.at(-1)).toEqual({
        jsonrpc: '2.0',
        id: 'permission-act-q1',
        result: {
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
          answers: [{ questionId: 'q1', optionIds: ['opt-1'] }],
        },
      });

      activeWs.onmessage?.({
        data: JSON.stringify({
          jsonrpc: '2.0',
          method: '_qwen/notify',
          params: {
            kind: 'permission_resolved',
            data: {
              requestId: 'act-q1',
              sessionId: 'ws-sess-1',
              state: 'approved',
            },
          },
        }),
      });
      activeWs.onmessage?.({
        data: JSON.stringify({
          jsonrpc: '2.0',
          method: '_qwen/notify',
          params: {
            kind: 'stream_error',
            sessionId: 'ws-sess-1',
            error: 'Temporary stream issue',
          },
        }),
      });
      expect(onNotify).toHaveBeenNthCalledWith(1, {
        kind: 'permission_resolved',
        sessionId: 'ws-sess-1',
        requestId: 'act-q1',
        state: 'approved',
      });
      expect(onNotify).toHaveBeenNthCalledWith(2, {
        kind: 'stream_error',
        sessionId: 'ws-sess-1',
        error: 'Temporary stream issue',
      });
    } finally {
      client.close();
    }
  });

  it('falls back to HTTP/SSE in auto transport mode when the WS ticket endpoint returns 404', async () => {
    const encoder = new TextEncoder();
    let control!: ReadableStreamDefaultController<Uint8Array>;
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url).endsWith('/api/agent/web-shell/v1/acp/ticket')) {
        return new Response(null, { status: 404 });
      }
      if (init?.method === 'DELETE') return new Response(null, { status: 202 });
      if (init?.method === 'GET') {
        const headers = new Headers(init.headers);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (!headers.has('Acp-Session-Id')) control = controller;
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      const frame = JSON.parse(String(init?.body)) as {
        id?: number;
        method?: string;
      };
      if (frame.method === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: frame.id,
            result: { protocolVersion: 1, agentCapabilities: {} },
          },
          { headers: { 'Acp-Connection-Id': 'conn-fallback' } },
        );
      }
      if (frame.method === 'session/new') {
        control.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              id: frame.id,
              result: { sessionId: 's-http' },
            })}\n\n`,
          ),
        );
      }
      return new Response(null, { status: 202 });
    });

    const client = new ManagedAcpClient({
      baseUrl: 'http://localhost',
      transport: 'auto',
      fetch,
      webSocketFactory: vi.fn(),
      onUpdate: vi.fn(),
      onPermission: vi.fn(),
      onDisconnect: vi.fn(),
    });
    try {
      expect(await client.open('/workspaces/ws')).toBe('s-http');
      expect(
        client.sendMcpFrame({ type: 'mcp_register', server: 'local-files' }),
      ).toBe(false);
    } finally {
      client.close();
    }
  });

  it('falls back to HTTP/SSE in auto mode on 503 ticket capacity, factory error, ticket timeout, and handshake timeout', async () => {
    const encoder = new TextEncoder();
    const makeHttpFallbackFetch = (
      ticketHandler: (
        url: string | URL | Request,
        init?: RequestInit,
      ) => Promise<Response>,
    ) => {
      let control!: ReadableStreamDefaultController<Uint8Array>;
      return vi.fn<typeof globalThis.fetch>(async (url, init) => {
        if (String(url).endsWith('/api/agent/web-shell/v1/acp/ticket')) {
          return ticketHandler(url, init);
        }
        if (init?.method === 'DELETE') {
          return new Response(null, { status: 202 });
        }
        if (init?.method === 'GET') {
          const headers = new Headers(init.headers);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                if (!headers.has('Acp-Session-Id')) control = controller;
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        const frame = JSON.parse(String(init?.body)) as {
          id?: number;
          method?: string;
        };
        if (frame.method === 'initialize') {
          return Response.json(
            {
              jsonrpc: '2.0',
              id: frame.id,
              result: { protocolVersion: 1, agentCapabilities: {} },
            },
            { headers: { 'Acp-Connection-Id': 'conn-http' } },
          );
        }
        if (frame.method === 'session/new') {
          control.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                jsonrpc: '2.0',
                id: frame.id,
                result: { sessionId: 's-http-fallback' },
              })}\n\n`,
            ),
          );
        }
        return new Response(null, { status: 202 });
      });
    };

    // 1. 503 acp_ticket_capacity -> falls back to HTTP/SSE.
    const client503 = new ManagedAcpClient({
      baseUrl: 'http://localhost',
      transport: 'auto',
      fetch: makeHttpFallbackFetch(async () =>
        Response.json(
          { error: { code: 'acp_ticket_capacity', message: 'busy' } },
          { status: 503 },
        ),
      ),
      webSocketFactory: vi.fn(),
      onUpdate: vi.fn(),
      onPermission: vi.fn(),
      onDisconnect: vi.fn(),
    });
    try {
      expect(await client503.open('/workspaces/ws')).toBe('s-http-fallback');
    } finally {
      client503.close();
    }

    // 2. webSocketFactory throws synchronously -> falls back to HTTP/SSE.
    const clientFactoryThrow = new ManagedAcpClient({
      baseUrl: 'http://localhost',
      transport: 'auto',
      fetch: makeHttpFallbackFetch(async () =>
        Response.json({ ticket: 't-throw', expiresInSeconds: 30 }),
      ),
      webSocketFactory: () => {
        throw new Error('blocked by CSP');
      },
      onUpdate: vi.fn(),
      onPermission: vi.fn(),
      onDisconnect: vi.fn(),
    });
    try {
      expect(await clientFactoryThrow.open('/workspaces/ws')).toBe(
        's-http-fallback',
      );
    } finally {
      clientFactoryThrow.close();
    }

    // 3. Stalled ticket POST and stalled WS handshake both time out and fall back.
    vi.useFakeTimers();
    try {
      const clientTicketTimeout = new ManagedAcpClient({
        baseUrl: 'http://localhost',
        transport: 'auto',
        fetch: makeHttpFallbackFetch(() => new Promise<Response>(() => {})),
        webSocketFactory: vi.fn(),
        onUpdate: vi.fn(),
        onPermission: vi.fn(),
        onDisconnect: vi.fn(),
      });
      try {
        const opening = clientTicketTimeout.open('/workspaces/ws');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await opening).toBe('s-http-fallback');
      } finally {
        clientTicketTimeout.close();
      }

      const clientHandshakeTimeout = new ManagedAcpClient({
        baseUrl: 'http://localhost',
        transport: 'auto',
        fetch: makeHttpFallbackFetch(async () =>
          Response.json({ ticket: 't-hang', expiresInSeconds: 30 }),
        ),
        webSocketFactory: () => ({
          readyState: 0,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: vi.fn(),
          close: vi.fn(),
        }),
        onUpdate: vi.fn(),
        onPermission: vi.fn(),
        onDisconnect: vi.fn(),
      });
      try {
        const opening = clientHandshakeTimeout.open('/workspaces/ws');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await opening).toBe('s-http-fallback');
      } finally {
        clientHandshakeTimeout.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('delivers permission requests replayed during session/load, fails refused bulk lifecycle replies, and rejects pending RPCs on WS disconnect', async () => {
    let activeWs!: ManagedAcpWebSocketLike;
    const webSocketFactory = vi.fn((): ManagedAcpWebSocketLike => {
      const ws: ManagedAcpWebSocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send(data: string) {
          const frame = JSON.parse(data) as Record<string, unknown>;
          const id = frame['id'];
          const method = frame['method'];
          if (method === 'initialize') {
            queueMicrotask(() =>
              ws.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true },
                  },
                }),
              }),
            );
          } else if (method === 'session/load') {
            queueMicrotask(() => {
              // Replay a pending permission request BEFORE session/load resolves.
              ws.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 'permission-replayed-1',
                  method: 'session/request_permission',
                  params: {
                    sessionId: 'ws-loaded-1',
                    toolCall: {
                      toolCallId: 'call-replay',
                      title: 'Approve tool',
                    },
                    options: [
                      {
                        optionId: 'allow',
                        name: 'Allow',
                        kind: 'allow_once',
                      },
                    ],
                  },
                }),
              });
              ws.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  result: { _meta: { qwen: { activeTurn: true } } },
                }),
              });
            });
          } else if (method === '_qwen/sessions/delete') {
            queueMicrotask(() =>
              ws.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  result: {
                    removed: [],
                    notFound: [],
                    errors: [
                      {
                        sessionId: 'ws-loaded-1',
                        error: 'Session has an active turn.',
                      },
                    ],
                  },
                }),
              }),
            );
          }
          // Leave session/prompt unsettled so we can test mid-session WS close.
        },
        close() {
          ws.onclose?.({ code: 1000, reason: 'closed' });
        },
      };
      activeWs = ws;
      queueMicrotask(() => ws.onopen?.({}));
      return ws;
    });

    const onPermission = vi.fn<(p: ManagedAcpPermission) => void>();
    const onDisconnect = vi.fn();
    const client = new ManagedAcpClient({
      baseUrl: 'https://example.test/managed',
      transport: 'ws',
      fetch: vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ ticket: 't-1', expiresInSeconds: 30 }),
      ),
      webSocketFactory,
      onUpdate: vi.fn(),
      onPermission,
      onDisconnect,
    });
    try {
      expect(await client.open('/workspaces/ws', 'ws-loaded-1')).toBe(
        'ws-loaded-1',
      );
      expect(onPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'permission-replayed-1',
          sessionId: 'ws-loaded-1',
          toolCallId: 'call-replay',
        }),
      );

      await expect(client.sessionLifecycle('delete')).rejects.toThrow(
        'Session has an active turn.',
      );

      const pendingPrompt = client.prompt('hello');
      activeWs.onclose?.({ code: 1006, reason: 'peer reset' });
      await expect(pendingPrompt).rejects.toThrow(/peer reset/);
      expect(onDisconnect).toHaveBeenCalledWith(
        'ws-loaded-1',
        expect.objectContaining({
          message: expect.stringContaining('peer reset'),
        }),
      );
    } finally {
      client.close();
    }
  });

  it('preserves approval mode display labels in parseManagedAcpConfigState', () => {
    const parsed = parseManagedAcpConfigState({
      configOptions: [
        {
          category: 'mode',
          currentValue: 'auto-edit',
          options: [
            { value: 'plan', name: 'Plan' },
            { value: 'auto-edit', name: 'Auto Edit' },
            { value: 'yolo' },
          ],
        },
      ],
      modes: {
        currentModeId: 'auto-edit',
        availableModes: [
          { id: 'yolo', name: 'YOLO' },
          { id: 'default', label: 'Default' },
        ],
      },
    });
    expect(parsed.modes).toEqual(['plan', 'auto-edit', 'yolo', 'default']);
    expect(parsed.modeOptions).toEqual([
      { modeId: 'plan', label: 'Plan' },
      { modeId: 'auto-edit', label: 'Auto Edit' },
      { modeId: 'yolo', label: 'YOLO' },
      { modeId: 'default', label: 'Default' },
    ]);
    expect(parsed.currentModeId).toBe('auto-edit');
  });

  it('probes capabilities cleanly over HTTP/auto (with DELETE cleanup) and over explicit WS', async () => {
    const httpCalls: Array<{ method?: string; connId: string | null }> = [];
    const httpClient = new ManagedAcpClient({
      baseUrl: 'https://example.test/managed',
      transport: 'auto',
      fetch: vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        const headers = new Headers(init?.headers);
        httpCalls.push({
          method: init?.method,
          connId: headers.get('Acp-Connection-Id'),
        });
        if (init?.method === 'DELETE') {
          return new Response(null, { status: 202 });
        }
        const frame = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json(
          {
            jsonrpc: '2.0',
            id: frame['id'],
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, embeddedContext: true },
                _meta: {
                  qwen: {
                    clientMcpOverWs: true,
                    methods: ['_qwen/health'],
                  },
                },
              },
            },
          },
          { headers: { 'Acp-Connection-Id': 'probe-conn-1' } },
        );
      }),
      onUpdate: vi.fn(),
      onPermission: vi.fn(),
      onDisconnect: vi.fn(),
    });

    const httpCaps = await httpClient.probeCapabilities();
    expect(httpCaps).toEqual({
      loadSession: true,
      imagePrompt: true,
      embeddedContextPrompt: true,
      clientMcpOverWs: true,
      qwenMethods: ['_qwen/health'],
    });
    expect(httpClient.getActiveTransport()).toBeUndefined();
    await vi.waitFor(() =>
      expect(httpCalls).toEqual([
        { method: 'POST', connId: null },
        { method: 'DELETE', connId: 'probe-conn-1' },
      ]),
    );

    // Explicit WS probe mints a ticket, initializes, and closes with 1000 without triggering onDisconnect.
    const wsCloseCalls: Array<{ code?: number; reason?: string }> = [];
    const onDisconnect = vi.fn();
    const wsClient = new ManagedAcpClient({
      baseUrl: 'https://example.test/managed',
      transport: 'ws',
      fetch: vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ ticket: 'probe-ticket', expiresInSeconds: 30 }),
      ),
      webSocketFactory: vi.fn((): ManagedAcpWebSocketLike => {
        const ws: ManagedAcpWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(raw) {
            const frame = JSON.parse(raw) as Record<string, unknown>;
            if (frame['method'] === 'initialize') {
              queueMicrotask(() =>
                ws.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id: frame['id'],
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: {
                        loadSession: true,
                        promptCapabilities: { image: true },
                        _meta: { qwen: { clientMcpOverWs: true } },
                      },
                    },
                  }),
                }),
              );
            }
          },
          close(code, reason) {
            wsCloseCalls.push({ code, reason });
          },
        };
        queueMicrotask(() => ws.onopen?.({}));
        return ws;
      }),
      onUpdate: vi.fn(),
      onPermission: vi.fn(),
      onDisconnect,
    });

    const wsCaps = await wsClient.probeCapabilities();
    expect(wsCaps.imagePrompt).toBe(true);
    expect(wsCaps.clientMcpOverWs).toBe(true);
    expect(wsCloseCalls).toEqual([
      { code: 1000, reason: 'ACP capability probe finished.' },
    ]);
    expect(onDisconnect).not.toHaveBeenCalled();

    // If a WS capability probe socket drops before initialize replies, reject immediately without firing onDisconnect.
    const dropWsClient = new ManagedAcpClient({
      baseUrl: 'https://example.test/managed',
      transport: 'ws',
      fetch: vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ ticket: 'probe-drop', expiresInSeconds: 30 }),
      ),
      webSocketFactory: vi.fn((): ManagedAcpWebSocketLike => {
        const ws: ManagedAcpWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send() {
            queueMicrotask(() =>
              ws.onclose?.({ code: 1011, reason: 'server reset' }),
            );
          },
          close() {},
        };
        queueMicrotask(() => ws.onopen?.({}));
        return ws;
      }),
      onUpdate: vi.fn(),
      onPermission: vi.fn(),
      onDisconnect,
    });
    await expect(dropWsClient.probeCapabilities()).rejects.toThrow(
      /server reset/,
    );
    expect(onDisconnect).not.toHaveBeenCalled();
  });

  it('tracks activeTransport and dispatches mcp_* frames to subscribeMcpFrames listeners', async () => {
    let activeWs!: ManagedAcpWebSocketLike;
    const client = new ManagedAcpClient({
      baseUrl: 'https://example.test/managed',
      transport: 'ws',
      fetch: vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ ticket: 't-sub', expiresInSeconds: 30 }),
      ),
      webSocketFactory: vi.fn((): ManagedAcpWebSocketLike => {
        const ws: ManagedAcpWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(raw) {
            const frame = JSON.parse(raw) as Record<string, unknown>;
            if (frame['method'] === 'initialize') {
              queueMicrotask(() =>
                ws.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id: frame['id'],
                    result: {
                      protocolVersion: 1,
                      agentCapabilities: {
                        loadSession: true,
                        _meta: { qwen: { clientMcpOverWs: true } },
                      },
                    },
                  }),
                }),
              );
            } else if (frame['method'] === 'session/new') {
              queueMicrotask(() =>
                ws.onmessage?.({
                  data: JSON.stringify({
                    jsonrpc: '2.0',
                    id: frame['id'],
                    result: { sessionId: 's-sub' },
                  }),
                }),
              );
            }
          },
          close() {},
        };
        activeWs = ws;
        queueMicrotask(() => ws.onopen?.({}));
        return ws;
      }),
      onUpdate: vi.fn(),
      onPermission: vi.fn(),
      onDisconnect: vi.fn(),
    });

    const received: Record<string, unknown>[] = [];
    const unsubscribe = client.subscribeMcpFrames((frame) =>
      received.push(frame),
    );
    expect(client.getActiveTransport()).toBeUndefined();
    await client.open('/workspaces/ws');
    expect(client.getActiveTransport()).toBe('ws');

    activeWs.onmessage?.({
      data: JSON.stringify({
        type: 'mcp_registered',
        server: 'local-files',
        toolCount: 4,
      }),
    });
    expect(received).toEqual([
      { type: 'mcp_registered', server: 'local-files', toolCount: 4 },
    ]);

    unsubscribe();
    activeWs.onmessage?.({
      data: JSON.stringify({ type: 'mcp_unregistered', server: 'local-files' }),
    });
    expect(received).toHaveLength(1);
    client.close();
    expect(client.getActiveTransport()).toBeUndefined();
  });
});
