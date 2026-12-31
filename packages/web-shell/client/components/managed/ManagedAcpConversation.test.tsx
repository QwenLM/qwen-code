// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  applyManagedAcpUpdate,
  ManagedAcpConversation,
} from './ManagedAcpConversation';

describe('applyManagedAcpUpdate', () => {
  it('enriches tool_call and tool_call_update with kind, toolName, title, and text preview content', () => {
    const first = applyManagedAcpUpdate([], {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'Read README',
      kind: 'read',
      status: 'in_progress',
      _meta: { toolName: 'read_file' },
    });
    expect(first).toEqual([
      {
        id: 'call-1',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-1',
            toolName: 'read_file',
            title: 'Read README',
            kind: 'read',
            status: 'in_progress',
          },
        ],
      },
    ]);

    const second = applyManagedAcpUpdate(first, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: '# Hello World' } },
      ],
    });
    expect(second).toEqual([
      {
        id: 'call-1',
        role: 'tool_group',
        tools: [
          {
            callId: 'call-1',
            toolName: 'read_file',
            title: 'Read README',
            kind: 'read',
            status: 'completed',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: '# Hello World' },
              },
            ],
          },
        ],
      },
    ]);
  });

  it('times a reply by its last text and takes the Turn usage from a blank chunk', () => {
    const chunk = (
      text: string,
      meta: Record<string, unknown>,
      sessionUpdate = 'agent_message_chunk',
    ) => ({
      sessionUpdate,
      messageId: 'm-1',
      content: { type: 'text', text },
      _meta: meta,
    });
    const usage = { inputTokens: 300, outputTokens: 30, cachedReadTokens: 140 };
    expect(applyManagedAcpUpdate([], chunk('', { usage }))).toEqual([]);
    const messages = [
      chunk('Question', { timestamp: 1000 }, 'user_message_chunk'),
      chunk('Hel', { timestamp: 2000 }),
      chunk('lo', { timestamp: 7000 }),
      chunk('', { timestamp: 9000, usage }),
    ].reduce(applyManagedAcpUpdate, []);
    expect(messages).toEqual([
      { id: 'user:m-1', role: 'user', content: 'Question', timestamp: 1000 },
      {
        id: 'assistant:m-1',
        role: 'assistant',
        content: 'Hello',
        timestamp: 7000,
        usage: { inputTokens: 300, outputTokens: 30, cachedTokens: 140 },
      },
    ]);
  });

  it('creates and updates plan messages in place from ACP plan updates', () => {
    const initial = applyManagedAcpUpdate([], {
      sessionUpdate: 'plan',
      entries: [
        {
          content: 'Inspect code',
          priority: 'medium',
          status: 'in_progress',
          _meta: { qwenTodo: { id: 't1' } },
        },
      ],
    });
    expect(initial).toEqual([
      {
        id: 'plan:0',
        role: 'plan',
        todos: [
          {
            id: 't1',
            content: 'Inspect code',
            priority: 'medium',
            status: 'in_progress',
          },
        ],
      },
    ]);

    const updated = applyManagedAcpUpdate(initial, {
      sessionUpdate: 'plan',
      entries: [
        {
          content: 'Inspect code',
          priority: 'medium',
          status: 'completed',
          _meta: { qwenTodo: { id: 't1' } },
        },
      ],
    });
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      role: 'plan',
      todos: [{ id: 't1', status: 'completed' }],
    });

    // A plan update after a subsequent user message appends a new plan card
    // for the new turn instead of mutating the previous turn's plan.
    const nextTurn = applyManagedAcpUpdate(
      [...updated, { id: 'u-2', role: 'user', content: 'Next task' }],
      {
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Turn 2 step',
            priority: 'high',
            status: 'pending',
            _meta: { qwenTodo: { id: 't2' } },
          },
        ],
      },
    );
    expect(nextTurn).toHaveLength(3);
    expect(nextTurn[0]).toMatchObject({
      role: 'plan',
      todos: [{ id: 't1', status: 'completed' }],
    });
    expect(nextTurn[2]).toMatchObject({
      role: 'plan',
      todos: [{ id: 't2', content: 'Turn 2 step', status: 'pending' }],
    });
  });
});

describe('ManagedAcpConversation', () => {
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

  it('renders model/mode selectors, usage_update, user_question submission, and _qwen/notify updates', async () => {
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
    let connCount = 0;

    const enqueue = (
      stream: ReadableStreamDefaultController<Uint8Array> | undefined,
      id: number | undefined,
      frame: Record<string, unknown>,
    ) => {
      if (!stream) throw new Error('Missing SSE stream');
      const prefix = id !== undefined ? `id: ${id}\n` : '';
      stream.enqueue(
        encoder.encode(
          `${prefix}data: ${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n\n`,
        ),
      );
    };

    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      const connId = headers.get('Acp-Connection-Id') ?? '';
      if (init?.method === 'DELETE') return new Response(null, { status: 202 });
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
                promptCapabilities: { image: true, embeddedContext: true },
                _meta: {
                  qwen: {
                    methods: [
                      '_qwen/session/context_usage',
                      '_qwen/session/update_metadata',
                    ],
                  },
                },
              },
            },
          },
          { headers: { 'Acp-Connection-Id': `conn-${connCount}` } },
        );
      }
      if (frame['method'] === 'session/load') {
        enqueue(controls.get(connId), 1, {
          id: frame['id'],
          result: {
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
        });
      } else if (
        frame['method'] === 'session/set_model' ||
        frame['method'] === 'session/set_mode'
      ) {
        enqueue(sessions.get(connId), 5, { id: frame['id'], result: {} });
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
      expect(
        container.querySelector<HTMLSelectElement>(
          'select[aria-label="Model"]',
        ),
      ).not.toBeNull();
    });

    const modelSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Model"]',
    )!;
    const modeSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Approval mode"]',
    )!;
    expect(modelSelect.value).toBe('qwen-max');
    expect(modeSelect.value).toBe('default');

    await act(async () => {
      modelSelect.value = 'qwen-plus';
      modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(
        posted.some(
          (frame) =>
            frame['method'] === 'session/set_model' &&
            (frame['params'] as Record<string, unknown>)['modelId'] ===
              'qwen-plus',
        ),
      ).toBe(true);
    });

    await act(async () => {
      modeSelect.value = 'plan';
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(
        posted.some(
          (frame) =>
            frame['method'] === 'session/set_mode' &&
            (frame['params'] as Record<string, unknown>)['modeId'] === 'plan',
        ),
      ).toBe(true);
    });

    // usage_update surfaces live token usage.
    await act(async () => {
      enqueue(sessions.get('conn-1'), 10, {
        method: 'session/update',
        params: {
          sessionId: 's1',
          update: { sessionUpdate: 'usage_update', used: 2048, size: 64000 },
        },
      });
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="managed-acp-usage"]')
          ?.textContent,
      ).toContain('2048 / 64000');
    });

    // user_question renders AskUserQuestion and clears when permission_resolved arrives.
    await act(async () => {
      enqueue(sessions.get('conn-1'), 11, {
        method: 'session/request_permission',
        id: 'permission-act-q1',
        params: {
          sessionId: 's1',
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
                  header: 'Deploy',
                  question: 'Choose target?',
                  multiSelect: false,
                  options: [
                    { id: 'opt-1', label: 'Canary', description: 'Gradual' },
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
      });
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="question-overlay"]'),
      ).not.toBeNull();
    });

    await act(async () => {
      enqueue(sessions.get('conn-1'), 12, {
        method: '_qwen/notify',
        params: {
          kind: 'permission_resolved',
          data: { requestId: 'act-q1', sessionId: 's1', state: 'approved' },
        },
      });
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="question-overlay"]'),
      ).toBeNull();
    });

    // state_resync_required reloads the session cleanly on a new connection.
    await act(async () => {
      enqueue(sessions.get('conn-1'), undefined, {
        method: '_qwen/notify',
        params: {
          kind: 'state_resync_required',
          data: { sessionId: 's1', reason: 'stream_reconciled' },
        },
      });
    });
    await vi.waitFor(() => {
      expect(connCount).toBe(2);
    });

    // stream_error surfaces safe alert text; session_closed blocks further submits.
    await act(async () => {
      enqueue(sessions.get('conn-2'), undefined, {
        method: '_qwen/notify',
        params: {
          kind: 'stream_error',
          sessionId: 's1',
          error: 'Transient backend failure.',
        },
      });
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Transient backend failure.',
      );
    });

    await act(async () => {
      enqueue(sessions.get('conn-2'), 20, {
        method: '_qwen/notify',
        params: {
          kind: 'session_closed',
          data: { sessionId: 's1', reason: 'archived' },
        },
      });
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector<HTMLSelectElement>('select[aria-label="Model"]')
          ?.disabled,
      ).toBe(true);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Session archived.',
    );
  });

  it('submits structured user_question answers from AskUserQuestion over ACP', async () => {
    const encoder = new TextEncoder();
    let control!: ReadableStreamDefaultController<Uint8Array>;
    let sessionStream!: ReadableStreamDefaultController<Uint8Array>;
    const posted: Record<string, unknown>[] = [];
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
      posted.push(frame);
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
          { headers: { 'Acp-Connection-Id': 'conn-q-submit' } },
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

    await act(async () => {
      enqueue(sessionStream, 2, {
        method: 'session/request_permission',
        id: 'permission-act-submit',
        params: {
          sessionId: 's1',
          _meta: { qwen: { requestId: 'act-submit' } },
          toolCall: {
            toolCallId: 'call-q2',
            title: 'ask_user_question',
            kind: 'other',
            _meta: {
              toolName: 'ask_user_question',
              qwenInteractionKind: 'user_question',
              qwenQuestions: [
                {
                  id: 'env',
                  header: 'Env',
                  question: 'Which environment?',
                  multiSelect: false,
                  options: [
                    { id: 'staging', label: 'Staging', description: 'Safe' },
                    { id: 'prod', label: 'Prod', description: 'Live' },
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
      });
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="question-overlay"]'),
      ).not.toBeNull();
    });

    const submitBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="question-overlay"] button',
      ),
    ).find((btn) => /submit/i.test(btn.textContent ?? ''));
    expect(submitBtn).toBeDefined();

    await act(async () => {
      submitBtn!.click();
    });

    await vi.waitFor(() => {
      expect(
        posted.some((frame) => frame['id'] === 'permission-act-submit'),
      ).toBe(true);
    });
    expect(
      posted.find((frame) => frame['id'] === 'permission-act-submit'),
    ).toEqual({
      jsonrpc: '2.0',
      id: 'permission-act-submit',
      result: {
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: [{ questionId: 'env', optionIds: ['staging'] }],
      },
    });
    expect(
      container.querySelector('[data-testid="question-overlay"]'),
    ).toBeNull();
  });

  it('reads composer-attached text files into ACP resource blocks and surfaces an alert for binary files', async () => {
    const encoder = new TextEncoder();
    let control!: ReadableStreamDefaultController<Uint8Array>;
    let sessionStream!: ReadableStreamDefaultController<Uint8Array>;
    const posted: Record<string, unknown>[] = [];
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
      posted.push(frame);
      if (frame['method'] === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: frame['id'],
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, embeddedContext: true },
              },
            },
          },
          { headers: { 'Acp-Connection-Id': 'conn-files' } },
        );
      }
      if (frame['method'] === 'session/load') {
        enqueue(control, 1, { id: frame['id'], result: {} });
      } else if (frame['method'] === 'session/prompt') {
        enqueue(sessionStream, 2, {
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'reply',
              content: { type: 'text', text: 'Read it' },
              _meta: {
                timestamp: Date.now() + 41_500,
                usage: { inputTokens: 300, outputTokens: 30 },
              },
            },
          },
        });
        enqueue(sessionStream, 3, {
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
            sessionId="s1"
            fetch={request}
          />
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(sessionStream).toBeDefined();
      expect(
        container.querySelector('[data-web-shell-composer-editor]'),
      ).not.toBeNull();
    });

    const attachFileAndSend = async (file: File) => {
      const editor = container.querySelector<HTMLElement>(
        '[data-web-shell-composer-editor]',
      )!;
      const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(dropEvent, 'dataTransfer', {
        configurable: true,
        value: {
          types: ['Files'],
          files: [file],
          items: [
            {
              kind: 'file',
              type: file.type,
              getAsFile: () => file,
            },
          ],
        },
      });
      await act(async () => {
        editor.dispatchEvent(dropEvent);
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain(file.name);
      });
      const sendButton = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => /send/i.test(button.getAttribute('aria-label') ?? ''));
      expect(sendButton).toBeDefined();
      await act(async () => {
        sendButton!.click();
      });
    };

    await attachFileAndSend(
      new File(['hello from file\n'], 'notes.txt', { type: 'text/plain' }),
    );
    await vi.waitFor(() => {
      expect(posted.some((frame) => frame['method'] === 'session/prompt')).toBe(
        true,
      );
    });
    const promptFrame = posted.find(
      (frame) => frame['method'] === 'session/prompt',
    );
    expect(promptFrame?.['params']).toEqual({
      sessionId: 's1',
      prompt: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///notes.txt',
            mimeType: 'text/plain',
            text: 'hello from file\n',
          },
        },
      ],
    });
    // Attachment-only send still renders the attached filename in the transcript.
    expect(container.textContent).toContain('notes.txt');
    // The Turn is timed from the moment it was sent.
    await vi.waitFor(() => {
      expect(container.textContent).toMatch(/4[2-9]s/);
    });

    // Binary files cannot be sent as UTF-8 resource text and must show a visible alert.
    const promptCountBefore = posted.filter(
      (frame) => frame['method'] === 'session/prompt',
    ).length;
    await attachFileAndSend(
      new File([new Uint8Array([0, 1, 2, 255])], 'binary.bin', {
        type: 'application/octet-stream',
      }),
    );
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'binary.bin',
      );
    });
    expect(
      posted.filter((frame) => frame['method'] === 'session/prompt'),
    ).toHaveLength(promptCountBefore);
  });

  it('bounds WebSocket disconnect reconnects with backoff and stops after the retry ceiling', async () => {
    vi.useFakeTimers();
    const originalWebSocket = globalThis.WebSocket;
    let ticketMints = 0;
    const sockets: Array<{
      onclose: ((event: { code?: number; reason?: string }) => void) | null;
    }> = [];

    class ReconnectFakeWebSocket {
      static readonly OPEN = 1;
      readyState = 1;
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      onclose: ((event: { code?: number; reason?: string }) => void) | null =
        null;

      constructor() {
        sockets.push(this);
        queueMicrotask(() => this.onopen?.({}));
      }

      send(data: string) {
        const frame = JSON.parse(data) as { id?: number; method?: string };
        if (frame.method === 'initialize') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: frame.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true },
                },
              }),
            }),
          );
        } else if (frame.method === 'session/load') {
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: frame.id,
                result: {},
              }),
            }),
          );
        }
      }

      close() {
        this.readyState = 3;
      }
    }

    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: ReconnectFakeWebSocket,
    });
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/api/agent/web-shell/v1/acp/ticket')) {
        ticketMints += 1;
        return Response.json({
          ticket: `t-${ticketMints}`,
          expiresInSeconds: 30,
        });
      }
      return new Response(null, { status: 404 });
    });

    try {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedAcpConversation
              baseUrl="http://localhost"
              cwd="/workspaces/ws"
              sessionId="s-ws"
              transport="ws"
              fetch={fetchMock}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(ticketMints).toBe(1);
      expect(sockets).toHaveLength(1);

      // 1st unexpected close -> must wait 200ms before minting a second ticket.
      await act(async () => {
        sockets[0]!.onclose?.({ code: 1006, reason: 'draining' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(199);
      });
      expect(ticketMints).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(ticketMints).toBe(2);

      // 2nd close -> waits 600ms.
      await act(async () => {
        sockets[1]!.onclose?.({ code: 1006, reason: 'draining' });
        await vi.advanceTimersByTimeAsync(599);
      });
      expect(ticketMints).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(ticketMints).toBe(3);

      // 3rd close -> waits 1500ms.
      await act(async () => {
        sockets[2]!.onclose?.({ code: 1006, reason: 'draining' });
        await vi.advanceTimersByTimeAsync(1499);
      });
      expect(ticketMints).toBe(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(ticketMints).toBe(4);

      // 4th close exceeds the retry ceiling -> surfaces alert and stops retrying.
      await act(async () => {
        sockets[3]!.onclose?.({ code: 1006, reason: 'draining' });
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(ticketMints).toBe(4);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'draining',
      );
    } finally {
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: originalWebSocket,
      });
      vi.useRealTimers();
    }
  });
});
