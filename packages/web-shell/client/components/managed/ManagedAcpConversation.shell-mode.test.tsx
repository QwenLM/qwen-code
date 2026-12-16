// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { I18nProvider } from '../../i18n';
import { ManagedAcpConversation } from './ManagedAcpConversation';

describe('ManagedAcpConversation shell mode gating', () => {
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
    vi.restoreAllMocks();
  });

  it('keeps bang input literal and renders no shell chip', async () => {
    const encoder = new TextEncoder();
    let control!: ReadableStreamDefaultController<Uint8Array>;
    let sessionStream!: ReadableStreamDefaultController<Uint8Array>;
    const enqueue = (
      stream: ReadableStreamDefaultController<Uint8Array>,
      id: number,
      frame: Record<string, unknown>,
    ) => {
      stream.enqueue(
        encoder.encode(
          `id: ${id}\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n\n`,
        ),
      );
    };
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'DELETE') return new Response(null, { status: 202 });
      if (init?.method === 'GET') {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (headers.has('Acp-Session-Id')) {
                sessionStream = controller;
              } else {
                control = controller;
              }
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
          { headers: { 'Acp-Connection-Id': 'conn-shell' } },
        );
      }
      if (frame['method'] === 'session/load') {
        enqueue(control, 1, { id: frame['id'], result: {} });
      }
      return new Response(null, { status: 202 });
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedAcpConversation
            baseUrl="http://localhost"
            cwd="/workspaces/ws"
            sessionId="s1"
            fetch={request}
          />
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(sessionStream).toBeDefined();
    });
    let content: HTMLElement | null = null;
    await vi.waitFor(() => {
      content = container.querySelector<HTMLElement>('.cm-content');
      expect(content).not.toBeNull();
    });

    const view = EditorView.findFromDOM(content!)!;
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) =>
        handler(
          view,
          0,
          0,
          '!',
          () => view.state.update({ changes: { from: 0, insert: '!' } }),
          view,
        ),
      );
    expect(handled).toBe(false);
    act(() => {
      view.dispatch({ changes: { from: 0, insert: '!' } });
    });
    expect(view.state.doc.toString()).toBe('!');
    expect(
      container.querySelector('[data-web-shell-shell-mode-chip]'),
    ).toBeNull();
  });
});
