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
    expect(
      container.querySelector('[role="alert"]')?.textContent,
    ).not.toContain('ACP connection closed.');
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
});
