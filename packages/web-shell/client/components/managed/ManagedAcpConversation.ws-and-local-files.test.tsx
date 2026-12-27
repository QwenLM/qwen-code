// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../../i18n';
import { ManagedAcpConversation } from './ManagedAcpConversation';

const pickDirectoryMock = vi.hoisted(() => vi.fn());
const ensurePermissionMock = vi.hoisted(() =>
  vi.fn(async () => ({ state: 'granted' as const, requested: false })),
);
const storeSpies = vi.hoisted(() => ({
  load: vi.fn<() => Promise<FileSystemDirectoryHandle | undefined>>(
    async () => undefined,
  ),
  save: vi.fn<(h: FileSystemDirectoryHandle) => Promise<boolean>>(
    async () => true,
  ),
  clear: vi.fn<() => Promise<void>>(async () => undefined),
}));

vi.mock('../../local-files/capabilities.js', () => ({
  detectLocalFilesCapability: vi.fn(() => ({ available: true, blocker: null })),
}));

vi.mock('../../local-files/directory-handle-store.js', () => ({
  createDirectoryHandleStore: vi.fn(() => storeSpies),
}));

vi.mock('../../local-files/pick-directory.js', () => ({
  pickDirectoryHandle: pickDirectoryMock,
  ensureReadwritePermission: ensurePermissionMock,
}));

function makeFakeDirectoryHandle(name: string): FileSystemDirectoryHandle {
  const helloBytes = new TextEncoder().encode('hello from browser');
  const entries = new Map<string, FileSystemFileHandle>([
    [
      'hello.txt',
      {
        kind: 'file',
        name: 'hello.txt',
        getFile: async () => ({
          size: helloBytes.byteLength,
          arrayBuffer: async () =>
            helloBytes.buffer.slice(
              helloBytes.byteOffset,
              helloBytes.byteOffset + helloBytes.byteLength,
            ),
          slice(start?: number, end?: number) {
            const sub = helloBytes.slice(start, end);
            return {
              arrayBuffer: async () =>
                sub.buffer.slice(
                  sub.byteOffset,
                  sub.byteOffset + sub.byteLength,
                ),
            };
          },
        }),
      } as unknown as FileSystemFileHandle,
    ],
  ]);
  const handle = {
    kind: 'directory' as const,
    name,
    isSameEntry: vi.fn(async (other: FileSystemHandle) => other === handle),
    async *entries(): AsyncIterableIterator<[string, FileSystemHandle]> {
      for (const pair of entries.entries()) {
        yield pair;
      }
    },
    async getFileHandle(entryName: string) {
      const found = entries.get(entryName);
      if (!found) {
        const err = new Error('NotFoundError');
        err.name = 'NotFoundError';
        throw err;
      }
      return found;
    },
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

describe('ManagedAcpConversation (fresh-session probe, mode labels, i18n, and Client-MCP over WS)', () => {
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
    vi.clearAllMocks();
    storeSpies.load.mockResolvedValue(undefined);
    storeSpies.save.mockResolvedValue(true);
  });

  async function openFreshSession(embeddedContext: boolean) {
    const encoder = new TextEncoder();
    const controls = new Map<
      string,
      ReadableStreamDefaultController<Uint8Array>
    >();
    const sessions = new Map<
      string,
      ReadableStreamDefaultController<Uint8Array>
    >();
    const posted: Record<string, unknown>[] = [];
    const deleted: string[] = [];
    let connCount = 0;

    const enqueue = (
      stream: ReadableStreamDefaultController<Uint8Array> | undefined,
      id: number,
      frame: Record<string, unknown>,
    ) => {
      if (!stream) throw new Error('Missing SSE stream');
      stream.enqueue(
        encoder.encode(
          `id: ${id}\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n\n`,
        ),
      );
    };

    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      const connId = headers.get('Acp-Connection-Id') ?? '';
      if (init?.method === 'DELETE') {
        deleted.push(connId);
        return new Response(null, { status: 202 });
      }
      if (init?.method === 'GET') {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (headers.has('Acp-Session-Id')) {
                sessions.set(connId, controller);
              } else {
                controls.set(connId, controller);
              }
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      const frame = JSON.parse(String(init?.body)) as Record<string, unknown>;
      posted.push(frame);
      if (frame['method'] === 'initialize') {
        connCount += 1;
        return Response.json(
          {
            jsonrpc: '2.0',
            id: frame['id'],
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, embeddedContext },
              },
            },
          },
          { headers: { 'Acp-Connection-Id': `conn-fresh-${connCount}` } },
        );
      }
      if (frame['method'] === 'session/new') {
        enqueue(controls.get(connId), 1, {
          id: frame['id'],
          result: { sessionId: 's-new-1' },
        });
      } else if (frame['method'] === 'session/prompt') {
        enqueue(sessions.get(connId), 2, {
          id: frame['id'],
          result: { stopReason: 'end_turn' },
        });
      }
      return new Response(null, { status: 202 });
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedAcpConversation
            baseUrl="http://localhost"
            cwd="/workspaces/ws"
            fetch={request}
          />
        </I18nProvider>,
      );
    });

    // Fresh session probed capabilities on mount and immediately cleaned up the probe connection.
    await vi.waitFor(() => {
      expect(deleted).toContain('conn-fresh-1');
      expect(
        container.querySelector('[data-web-shell-composer-editor]'),
      ).not.toBeNull();
    });

    return posted;
  }

  it.each([false, true])(
    'gates TSV paste on embedded context rather than image support (%s)',
    async (embeddedContext) => {
      const posted = await openFreshSession(embeddedContext);
      const editor = container.querySelector<HTMLElement>('.cm-content')!;
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', {
        value: {
          types: ['text/plain'],
          files: [],
          items: [],
          getData: (type: string) =>
            type === 'text/plain' ? 'Id\tCity\n01\tOslo' : '',
        },
      });
      act(() => {
        editor.focus();
        editor.dispatchEvent(paste);
      });
      expect(
        Boolean(document.querySelector('[data-web-shell-table-paste]')),
      ).toBe(embeddedContext);
      expect(posted.some((frame) => frame['method'] === 'session/prompt')).toBe(
        false,
      );
    },
  );

  it.each(['drop', 'paste'])(
    'keeps the image but skips unsupported files on %s',
    async (type) => {
      const posted = await openFreshSession(false);
      const editor = container.querySelector<HTMLElement>('.cm-content')!;
      const files = [
        new File(['PK\0'], 'sales.xlsx'),
        new File(['png'], 'photo.png', { type: 'image/png' }),
      ];
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(
        event,
        type === 'drop' ? 'dataTransfer' : 'clipboardData',
        {
          value: { types: ['Files'], files, items: [], getData: () => '' },
        },
      );
      await act(async () => {
        editor.dispatchEvent(event);
      });
      const send = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!;
      await vi.waitFor(() => expect(send.disabled).toBe(false));
      expect(event.defaultPrevented).toBe(true);
      expect(container.textContent).not.toMatch(/sales\.xlsx|Excel/);
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        getTranslator('en')('managed.acp.attachments.fileUnsupported'),
      );
      expect(posted.some((frame) => frame['method'] === 'session/prompt')).toBe(
        false,
      );
      await act(async () => send.click());
      await vi.waitFor(() =>
        expect(
          posted.find((frame) => frame['method'] === 'session/prompt')?.[
            'params'
          ],
        ).toMatchObject({
          prompt: [{ type: 'image', mimeType: 'image/png', data: 'cG5n' }],
        }),
      );
    },
  );

  it('probes capabilities on a fresh session before the first message so attachments work on submit', async () => {
    const posted = await openFreshSession(true);
    // Drop a text file onto the composer before any session exists and submit as the first message.
    const editor = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-editor]',
    )!;
    const noteFile = new File(['fresh file content'], 'fresh.txt', {
      type: 'text/plain',
    });
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      configurable: true,
      value: {
        types: ['Files'],
        files: [noteFile],
        items: [
          {
            kind: 'file',
            type: noteFile.type,
            getAsFile: () => noteFile,
          },
        ],
      },
    });
    await act(async () => {
      editor.dispatchEvent(dropEvent);
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('fresh.txt');
    });
    const sendBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => /send/i.test(button.getAttribute('aria-label') ?? ''));
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn!.click();
    });

    await vi.waitFor(() => {
      expect(posted.some((frame) => frame['method'] === 'session/prompt')).toBe(
        true,
      );
    });
    const promptFrame = posted.find(
      (frame) => frame['method'] === 'session/prompt',
    )!;
    expect(
      (promptFrame['params'] as Record<string, unknown>)['prompt'],
    ).toEqual([
      {
        type: 'resource',
        resource: {
          uri: 'file:///fresh.txt',
          mimeType: 'text/plain',
          text: 'fresh file content',
        },
      },
    ]);
  });

  it('renders human-readable approval mode labels and localizes attachment rejections in zh-CN and all 5 locales', async () => {
    // Verify all 5 locales carry non-fallback translations for the 3 attachment error keys.
    const keys = [
      'managed.acp.attachments.imageUnsupported',
      'managed.acp.attachments.fileUnsupported',
      'managed.acp.attachments.fileNotUtf8',
    ] as const;
    const locales: readonly WebShellLanguage[] = [
      'en',
      'zh-CN',
      'zh-TW',
      'ru',
      'ar',
      'ja',
    ];
    const enT = getTranslator('en');
    for (const locale of locales) {
      const t = getTranslator(locale);
      for (const key of keys) {
        const value = t(key, { name: 'demo.bin' });
        expect(value).not.toBe(key);
        if (locale !== 'en') {
          expect(value).not.toBe(enT(key, { name: 'demo.bin' }));
        }
      }
    }

    const encoder = new TextEncoder();
    let control!: ReadableStreamDefaultController<Uint8Array>;
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'DELETE') return new Response(null, { status: 202 });
      if (init?.method === 'GET') {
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
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: false, embeddedContext: true },
              },
            },
          },
          { headers: { 'Acp-Connection-Id': 'conn-zh' } },
        );
      }
      if (frame['method'] === 'session/load') {
        control.enqueue(
          encoder.encode(
            `id: 1\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: frame['id'],
              result: {
                configOptions: [
                  {
                    category: 'mode',
                    currentValue: 'auto-edit',
                    options: [
                      { value: 'plan', name: 'Plan' },
                      { value: 'auto-edit', name: 'Auto Edit' },
                      { value: 'default', name: 'Default' },
                    ],
                  },
                ],
              },
            })}\n\n`,
          ),
        );
      }
      return new Response(null, { status: 202 });
    });

    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <ManagedAcpConversation
            baseUrl="http://localhost"
            cwd="/workspaces/ws"
            sessionId="s-zh"
            fetch={request}
          />
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      const select = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Approval mode"]',
      );
      expect(select).not.toBeNull();
      expect(Array.from(select!.options).map((o) => [o.value, o.text])).toEqual(
        [
          ['plan', 'Plan'],
          ['auto-edit', 'Auto Edit'],
          ['default', 'Default'],
        ],
      );
    });

    // Drop a binary file (contains NUL) and submit -> localized zh-CN error appears.
    const editor = container.querySelector<HTMLElement>(
      '[data-web-shell-composer-editor]',
    )!;
    const binaryFile = new File([new Uint8Array([0, 1, 2])], 'bad.bin', {
      type: 'application/octet-stream',
    });
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      configurable: true,
      value: {
        types: ['Files'],
        files: [binaryFile],
        items: [
          {
            kind: 'file',
            type: binaryFile.type,
            getAsFile: () => binaryFile,
          },
        ],
      },
    });
    await act(async () => {
      editor.dispatchEvent(dropEvent);
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('bad.bin');
    });
    const sendBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) =>
      /发送|send/i.test(button.getAttribute('aria-label') ?? ''),
    );
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn!.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        '文件附件“bad.bin”无法作为 UTF-8 文本发送。',
      );
    });
  });

  it('mounts local-files Client-MCP over /acp WS, serves discovery + tools/call, and tears down on WS disconnect', async () => {
    const dirHandle = makeFakeDirectoryHandle('my-local-folder');
    pickDirectoryMock.mockResolvedValue({ kind: 'granted', handle: dirHandle });

    const sentFrames: Record<string, unknown>[] = [];
    const createdSockets: Array<{
      readyState: number;
      onopen: ((e: unknown) => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
      onerror: ((e: unknown) => void) | null;
      onclose: ((e: { code?: number; reason?: string }) => void) | null;
      send(raw: string): void;
      close(): void;
    }> = [];

    class FakeWs {
      readyState = 1;
      onopen: ((e: unknown) => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onclose: ((e: { code?: number; reason?: string }) => void) | null = null;

      constructor(_url: string, _protocols?: string | string[]) {
        createdSockets.push(this);
        queueMicrotask(() => this.onopen?.({}));
      }

      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        sentFrames.push(frame);
        if (frame['method'] === 'initialize') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: frame['id'],
                result: {
                  protocolVersion: 1,
                  agentCapabilities: {
                    loadSession: true,
                    _meta: {
                      qwen: {
                        clientMcpOverWs: true,
                        methods: ['_qwen/health'],
                      },
                    },
                  },
                },
              }),
            }),
          );
        } else if (frame['method'] === 'session/load') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: frame['id'],
                result: {},
              }),
            }),
          );
        } else if (frame['type'] === 'mcp_register') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'mcp_message',
                id: 'disc-1',
                server: 'local-files',
                payload: {
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'initialize',
                  params: { protocolVersion: '2024-11-05' },
                },
              }),
            });
          });
        } else if (
          frame['type'] === 'mcp_message' &&
          frame['id'] === 'disc-1'
        ) {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'mcp_registered',
                server: 'local-files',
                toolCount: 4,
              }),
            });
          });
        } else if (frame['type'] === 'mcp_unregister') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: 'mcp_unregistered',
                server: 'local-files',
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

    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/api/agent/web-shell/v1/acp/ticket')) {
        return Response.json({ ticket: 'ws-mcp-ticket', expiresInSeconds: 30 });
      }
      return new Response(null, { status: 404 });
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedAcpConversation
            baseUrl="http://localhost"
            cwd="/workspaces/ws"
            sessionId="s-mcp"
            transport="ws"
            fetch={fetchMock}
          />
        </I18nProvider>,
      );
    });

    // Local-files trigger appears once WS session opens with clientMcpOverWs: true.
    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-testid="managed-acp-local-files-trigger"]',
        ),
      ).not.toBeNull();
    });

    // Open popover and click Connect.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="managed-acp-local-files-trigger"]',
        )!
        .click();
    });
    const connectButton = await vi.waitFor(() => {
      const panel = document.body.querySelector(
        '[data-web-shell-local-files-panel]',
      );
      expect(panel).not.toBeNull();
      const button = Array.from(panel!.querySelectorAll('button')).find((b) =>
        /connect/i.test(b.textContent ?? ''),
      );
      expect(button).toBeDefined();
      return button!;
    });
    await act(async () => {
      connectButton.click();
    });

    await vi.waitFor(() => {
      expect(
        sentFrames.some(
          (f) => f['type'] === 'mcp_register' && f['sessionId'] === 's-mcp',
        ),
      ).toBe(true);
      expect(
        sentFrames.some(
          (f) => f['type'] === 'mcp_message' && f['id'] === 'disc-1',
        ),
      ).toBe(true);
      expect(
        document.body.querySelector('[data-web-shell-local-files-panel]')
          ?.textContent,
      ).toContain('my-local-folder');
    });

    // Drive a steady-state read_file tool call over /acp WS and verify real LocalFilesMcpServer response.
    const currentSocket = createdSockets.at(-1)!;
    await act(async () => {
      currentSocket.onmessage?.({
        data: JSON.stringify({
          type: 'mcp_message',
          id: 'call-read',
          server: 'local-files',
          payload: {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'read_file', arguments: { path: 'hello.txt' } },
          },
        }),
      });
    });
    await vi.waitFor(() => {
      const reply = sentFrames.find(
        (f) => f['type'] === 'mcp_message' && f['id'] === 'call-read',
      );
      expect(reply).toBeDefined();
      expect(JSON.stringify(reply)).toContain('hello from browser');
    });

    // Dropping the /acp WS immediately tears down the local-files control instead of showing a stale connected badge.
    await act(async () => {
      currentSocket.onclose?.({ code: 1006, reason: 'socket dropped' });
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-testid="managed-acp-local-files-trigger"]',
        ),
      ).toBeNull();
    });
  });
});
