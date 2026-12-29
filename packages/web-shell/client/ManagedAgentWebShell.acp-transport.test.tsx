// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EditorView } from '@codemirror/view';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedAgentWebShell } from './ManagedAgentWebShell';

describe('ManagedAgentWebShell default acpTransport="auto"', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('defaults to ticket-authenticated WebSocket when acpTransport is omitted', async () => {
    const wsConnections: Array<{ url: string; protocols: string[] }> = [];

    class FakeWs {
      readyState = 1;
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onclose: ((event: { code?: number; reason?: string }) => void) | null =
        null;

      constructor(url: string, protocols: string | string[] = []) {
        wsConnections.push({
          url,
          protocols: Array.isArray(protocols) ? protocols : [protocols],
        });
        queueMicrotask(() => this.onopen?.({}));
      }

      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        if (frame['method'] === 'initialize') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: frame['id'],
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true },
                },
              }),
            }),
          );
        } else if (frame['method'] === 'session/load') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 's-auto-ws',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    messageId: 'm1',
                    content: { type: 'text', text: 'Hello over default WS' },
                  },
                },
              }),
            });
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: frame['id'],
                result: {},
              }),
            });
          });
        }
      }

      close() {
        this.readyState = 3;
      }
    }

    vi.stubGlobal('WebSocket', FakeWs);
    const request = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/api/agent/web-shell/v1/acp/ticket')) {
        return Response.json({ ticket: 'auto-ticket-1', expiresInSeconds: 30 });
      }
      return new Response(null, { status: 404 });
    });

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="http://localhost"
          acpConversationCwd="/workspaces/ws"
          fetch={request}
          getHeaders={() => ({ 'X-Test-Actor': 'actor' })}
          sessionId="s-auto-ws"
          assetProvider={{
            provider: 'host',
            label: 'Asset catalog',
            managedText: true,
            search: vi.fn(),
          }}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Hello over default WS');
    });
    const view = EditorView.findFromDOM(
      container.querySelector<HTMLElement>('.cm-content')!,
    )!;
    await act(async () => {
      view.focus();
      view.dispatch({
        changes: { from: 0, insert: '@' },
        selection: { anchor: 1 },
      });
    });
    expect(
      document.querySelector('[data-at-mention-panel]')?.textContent ?? '',
    ).not.toContain('Asset catalog');
    expect(wsConnections).toEqual([
      {
        url: 'ws://localhost/acp',
        protocols: ['qwen-ws', 'qwen-bearer.auto-ticket-1'],
      },
    ]);
  });

  it('falls back to HTTP/SSE automatically when the ticket endpoint returns 404', async () => {
    let control!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();

    class UnusedWs {
      constructor() {
        throw new Error('WebSocket should not open after ticket 404');
      }
    }
    vi.stubGlobal('WebSocket', UnusedWs);

    const request = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      if (target.endsWith('/api/agent/web-shell/v1/acp/ticket')) {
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
      const frame = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (frame['method'] === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: frame['id'],
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            },
          },
          { headers: { 'Acp-Connection-Id': 'conn-fallback' } },
        );
      }
      if (frame['method'] === 'session/load') {
        control.enqueue(
          encoder.encode(
            `id: 1\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-auto-http',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'm-fb',
                  content: { type: 'text', text: 'Fallback over HTTP SSE' },
                },
              },
            })}\n\n` +
              `id: 2\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: frame['id'],
                result: {},
              })}\n\n`,
          ),
        );
      }
      return new Response(null, { status: 202 });
    });

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl="http://localhost"
          acpConversationCwd="/workspaces/ws"
          fetch={request}
          sessionId="s-auto-http"
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Fallback over HTTP SSE');
    });
    expect(String(request.mock.calls[0]?.[0])).toContain(
      '/api/agent/web-shell/v1/acp/ticket',
    );
  });
});
