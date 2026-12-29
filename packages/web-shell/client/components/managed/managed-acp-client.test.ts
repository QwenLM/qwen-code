import { describe, expect, it, vi } from 'vitest';
import {
  ManagedAcpClient,
  type ManagedAcpPermission,
} from './managed-acp-client';

type Frame = {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
};

function fixture(promptAdmission?: Promise<void>) {
  const encoder = new TextEncoder();
  const control = new Map<
    string,
    ReadableStreamDefaultController<Uint8Array>
  >();
  const conversation = new Map<
    string,
    ReadableStreamDefaultController<Uint8Array>
  >();
  const posted: Frame[] = [];
  let count = 0;
  let activePrompt: Frame | undefined;

  const emit = (
    stream: ReadableStreamDefaultController<Uint8Array> | undefined,
    frame: Frame,
  ) => {
    if (!stream) throw new Error('The expected SSE stream is missing.');
    const data = `data: ${JSON.stringify({ jsonrpc: '2.0', ...frame })}\r\n\r\n`;
    stream.enqueue(encoder.encode(data.slice(0, 21)));
    stream.enqueue(encoder.encode(data.slice(21)));
  };

  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const headers = new Headers(init?.headers);
    const connectionId = headers.get('Acp-Connection-Id') ?? '';
    const sessionId = headers.get('Acp-Session-Id');
    if (init?.method === 'GET') {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            (sessionId ? conversation : control).set(connectionId, controller);
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 202 });
    const frame = JSON.parse(String(init?.body)) as Frame;
    posted.push(frame);
    if (frame.method === 'initialize') {
      count += 1;
      return Response.json(
        {
          jsonrpc: '2.0',
          id: frame.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          },
        },
        {
          headers: { 'Acp-Connection-Id': `connection-${count}` },
        },
      );
    }
    const events = conversation.get(connectionId);
    if (frame.method === 'session/load') {
      expect(sessionId).toBeNull();
      expect(frame.params).toEqual({
        cwd: '/workspaces/ws',
        mcpServers: [],
        sessionId: 's1',
      });
      emit(control.get(connectionId), {
        method: 'session/update',
        params: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'History' },
          },
        },
      });
      emit(control.get(connectionId), { id: frame.id, result: {} });
    } else if (frame.method === 'session/new') {
      emit(control.get(connectionId), {
        id: frame.id,
        result: { sessionId: 's1' },
      });
    } else if (frame.method === 'session/prompt') {
      expect(sessionId).toBe('s1');
      if (promptAdmission) await promptAdmission;
      activePrompt = frame;
      emit(events, {
        method: 'session/request_permission',
        id: 'p1',
        params: {
          sessionId: 's1',
          toolCall: { toolCallId: 'tool-1', title: 'Example tool' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      });
    } else if (frame.method === 'session/cancel' && activePrompt) {
      emit(events, {
        id: activePrompt.id,
        result: { stopReason: 'cancelled' },
      });
    } else if (!frame.method && frame.id === 'p1') {
      expect(sessionId).toBe('s1');
      emit(events, {
        id: activePrompt?.id,
        result: { stopReason: 'end_turn' },
      });
    }
    return new Response(null, { status: 202 });
  });
  const options = {
    baseUrl: 'http://localhost',
    fetch,
    onUpdate: vi.fn(),
    onPermission: vi.fn<(value: ManagedAcpPermission) => void>(),
    onDisconnect: vi.fn(),
  };
  return {
    client: new ManagedAcpClient(options),
    options,
    posted,
    conversation,
  };
}

describe('Managed ACP conversation transport', () => {
  it('replays connection-stream history before opening the Session stream and correlates standard approval replies', async () => {
    const { client, options, posted } = fixture();
    try {
      expect(await client.open('/workspaces/ws', 's1')).toBe('s1');
      expect(options.onUpdate).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          content: { type: 'text', text: 'History' },
        }),
      );
      const prompt = client.prompt('Do the work');
      await vi.waitFor(() =>
        expect(options.onPermission).toHaveBeenCalledTimes(1),
      );
      const permission = options.onPermission.mock.calls[0][0];
      expect(permission).toMatchObject({
        id: 'p1',
        toolCallId: 'tool-1',
        title: 'Example tool',
      });
      await client.respond(permission.id, 'allow');
      expect(await prompt).toBe('end_turn');
      expect(posted.at(-1)).toEqual({
        jsonrpc: '2.0',
        id: 'p1',
        result: { outcome: { outcome: 'selected', optionId: 'allow' } },
      });
    } finally {
      client.close();
    }
  });

  it('rejects pending RPCs after a stream gap and loads history without resubmitting the prompt', async () => {
    const { client, options, conversation, posted } = fixture();
    try {
      expect(await client.open('/workspaces/ws')).toBe('s1');
      const interrupted = client
        .prompt('Run once')
        .catch((error: unknown) => error);
      await vi.waitFor(() =>
        expect(options.onPermission).toHaveBeenCalledTimes(1),
      );
      conversation.get('connection-1')?.close();
      expect(await interrupted).toEqual(
        expect.objectContaining({
          message: expect.stringContaining('stream ended'),
        }),
      );
      expect(options.onDisconnect).toHaveBeenCalledWith(
        's1',
        expect.any(Error),
      );
      await client.open('/workspaces/ws', 's1');
      expect(
        posted.filter(({ method }) => method === 'session/prompt'),
      ).toHaveLength(1);
      expect(options.onUpdate).toHaveBeenCalledTimes(1);
    } finally {
      client.close();
    }
  });

  it('sends cancel only after the Prompt POST is accepted', async () => {
    let acceptPrompt!: () => void;
    const admission = new Promise<void>((resolve) => {
      acceptPrompt = resolve;
    });
    const { client, posted } = fixture(admission);
    await client.open('/workspaces/ws');
    const completed = Promise.all([client.prompt('Run once'), client.cancel()]);
    try {
      await vi.waitFor(() =>
        expect(posted.at(-1)?.method).toBe('session/prompt'),
      );
      expect(posted.some(({ method }) => method === 'session/cancel')).toBe(
        false,
      );
      acceptPrompt();
      await expect(completed).resolves.toEqual(['cancelled', undefined]);
      expect(posted.at(-1)?.method).toBe('session/cancel');
    } finally {
      acceptPrompt();
      client.close();
      await completed.catch(() => undefined);
    }
  });

  it('resumes a detached session stream in place with Last-Event-ID without rejecting the active prompt', async () => {
    const encoder = new TextEncoder();
    const control = new Map<
      string,
      ReadableStreamDefaultController<Uint8Array>
    >();
    const conversation = new Map<
      string,
      ReadableStreamDefaultController<Uint8Array>
    >();
    const resumeHeaders: (string | null)[] = [];
    const resumeConnectionIds: string[] = [];
    let promptId: number | undefined;
    let sessionStreamOpens = 0;

    const emitWithId = (
      stream: ReadableStreamDefaultController<Uint8Array> | undefined,
      eventId: number,
      frame: Frame,
    ) => {
      if (!stream) throw new Error('Missing SSE stream');
      stream.enqueue(
        encoder.encode(
          `id: ${eventId}\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n\n`,
        ),
      );
    };

    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      const connectionId = headers.get('Acp-Connection-Id') ?? '';
      const sessionId = headers.get('Acp-Session-Id');
      if (init?.method === 'DELETE') return new Response(null, { status: 202 });
      if (init?.method === 'GET') {
        if (connectionId !== 'conn-1') {
          return new Response(null, { status: 404 });
        }
        if (sessionId) {
          sessionStreamOpens += 1;
          const lastId = headers.get('Last-Event-ID');
          resumeHeaders.push(lastId);
          resumeConnectionIds.push(connectionId);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                conversation.set(connectionId, controller);
                if (lastId === '1') {
                  emitWithId(controller, 2, {
                    method: 'session/request_permission',
                    id: 'p-resume',
                    params: {
                      sessionId: 's1',
                      toolCall: { toolCallId: 'tool-1', title: 'Shell' },
                      options: [
                        {
                          optionId: 'allow',
                          name: 'Allow',
                          kind: 'allow_once',
                        },
                      ],
                    },
                  });
                }
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              control.set(connectionId, controller);
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      const frame = JSON.parse(String(init?.body)) as Frame;
      if (frame.method === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: frame.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            },
          },
          { headers: { 'Acp-Connection-Id': 'conn-1' } },
        );
      }
      if (frame.method === 'session/new') {
        emitWithId(control.get(connectionId), 1, {
          id: frame.id,
          result: { sessionId: 's1' },
        });
      } else if (frame.method === 'session/prompt') {
        promptId = frame.id as number;
        emitWithId(conversation.get(connectionId), 1, {
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'm1',
              content: { type: 'text', text: 'Before drop' },
            },
          },
        });
      } else if (!frame.method && frame.id === 'p-resume') {
        emitWithId(conversation.get(connectionId), 3, {
          id: promptId,
          result: { stopReason: 'end_turn' },
        });
      }
      return new Response(null, { status: 202 });
    });

    const onUpdate = vi.fn();
    const onPermission = vi.fn<(value: ManagedAcpPermission) => void>();
    const onDisconnect = vi.fn();
    const client = new ManagedAcpClient({
      baseUrl: 'http://localhost',
      fetch,
      reconnectDelaysMs: [0],
      onUpdate,
      onPermission,
      onDisconnect,
    });
    try {
      await client.open('/workspaces/ws');
      const prompt = client.prompt('Run command');
      await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
      // Drop the first session SSE; client must reconnect with Last-Event-ID: 1.
      conversation.get('conn-1')?.close();
      await vi.waitFor(() => expect(onPermission).toHaveBeenCalledTimes(1));
      expect(sessionStreamOpens).toBe(2);
      expect(resumeHeaders).toEqual([null, '1']);
      expect(resumeConnectionIds).toEqual(['conn-1', 'conn-1']);
      expect(onDisconnect).not.toHaveBeenCalled();
      await client.respond('p-resume', 'allow');
      expect(await prompt).toBe('end_turn');
    } finally {
      client.close();
    }
  });

  it.each([409, 410])(
    'treats HTTP %i on resume GET as terminal without retry spin',
    async (terminalStatus) => {
      const encoder = new TextEncoder();
      let control!: ReadableStreamDefaultController<Uint8Array>;
      let sessionStream!: ReadableStreamDefaultController<Uint8Array>;
      let resumeGets = 0;

      const emit = (
        stream: ReadableStreamDefaultController<Uint8Array>,
        eventId: number,
        frame: Frame,
      ) => {
        stream.enqueue(
          encoder.encode(
            `id: ${eventId}\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n\n`,
          ),
        );
      };

      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        const headers = new Headers(init?.headers);
        const sessionId = headers.get('Acp-Session-Id');
        if (init?.method === 'DELETE')
          return new Response(null, { status: 202 });
        if (init?.method === 'GET') {
          if (sessionId) {
            if (headers.get('Last-Event-ID') !== null) {
              resumeGets += 1;
              return Response.json(
                { error: { code: 'acp_terminal', message: 'Terminal status' } },
                { status: terminalStatus },
              );
            }
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  sessionStream = controller;
                },
              }),
              { headers: { 'Content-Type': 'text/event-stream' } },
            );
          }
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                control = controller;
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        const frame = JSON.parse(String(init?.body)) as Frame;
        if (frame.method === 'initialize') {
          return Response.json(
            {
              jsonrpc: '2.0',
              id: frame.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true },
              },
            },
            { headers: { 'Acp-Connection-Id': 'conn-1' } },
          );
        }
        if (frame.method === 'session/new') {
          emit(control, 1, { id: frame.id, result: { sessionId: 's1' } });
        } else if (frame.method === 'session/prompt') {
          emit(sessionStream, 1, {
            method: 'session/update',
            params: {
              sessionId: 's1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm1',
                content: { type: 'text', text: 'Before terminal drop' },
              },
            },
          });
        }
        return new Response(null, { status: 202 });
      });

      const onUpdate = vi.fn();
      const onDisconnect = vi.fn();
      const client = new ManagedAcpClient({
        baseUrl: 'http://localhost',
        fetch,
        reconnectDelaysMs: [0, 0, 0],
        onUpdate,
        onPermission: vi.fn(),
        onDisconnect,
      });
      try {
        await client.open('/workspaces/ws');
        const prompt = client.prompt('Run command');
        await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
        sessionStream.close();
        await expect(prompt).rejects.toThrow('Terminal status');
        expect(resumeGets).toBe(1);
        expect(onDisconnect).toHaveBeenCalledTimes(1);
      } finally {
        client.close();
      }
    },
  );

  it('adopts an active Turn on session/load, supports permission replies and cancel, and settles on notice', async () => {
    const encoder = new TextEncoder();
    let control!: ReadableStreamDefaultController<Uint8Array>;
    let sessionStream!: ReadableStreamDefaultController<Uint8Array>;
    const posted: Frame[] = [];

    const emit = (
      stream: ReadableStreamDefaultController<Uint8Array>,
      eventId: number,
      frame: Frame,
    ) => {
      stream.enqueue(
        encoder.encode(
          `id: ${eventId}\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n\n`,
        ),
      );
    };

    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      const sessionId = headers.get('Acp-Session-Id');
      if (init?.method === 'DELETE') return new Response(null, { status: 202 });
      if (init?.method === 'GET') {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (sessionId) {
                sessionStream = controller;
                emit(controller, 1, {
                  method: 'session/request_permission',
                  id: 'permission-a1',
                  params: {
                    sessionId: 's1',
                    toolCall: { toolCallId: 'tool-1', title: 'Shell' },
                    options: [
                      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                    ],
                  },
                });
              } else {
                control = controller;
              }
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      const frame = JSON.parse(String(init?.body)) as Frame;
      posted.push(frame);
      if (frame.method === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: frame.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            },
          },
          { headers: { 'Acp-Connection-Id': 'conn-adopt' } },
        );
      }
      if (frame.method === 'session/load') {
        emit(control, 1, {
          id: frame.id,
          result: { _meta: { qwen: { activeTurn: true } } },
        });
      } else if (frame.method === 'session/cancel') {
        emit(sessionStream, 2, {
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: {
              sessionUpdate: 'notice',
              _meta: {
                qwen: {
                  adoptedTurnSettled: {
                    status: 'cancelled',
                    stopReason: 'cancelled',
                  },
                },
              },
            },
          },
        });
      }
      return new Response(null, { status: 202 });
    });

    const onUpdate = vi.fn();
    const onPermission = vi.fn<(value: ManagedAcpPermission) => void>();
    const onTurnState = vi.fn();
    const client = new ManagedAcpClient({
      baseUrl: 'http://localhost',
      fetch,
      reconnectDelaysMs: [0],
      onUpdate,
      onPermission,
      onTurnState,
      onDisconnect: vi.fn(),
    });
    try {
      expect(await client.open('/workspaces/ws', 's1')).toBe('s1');
      expect(onTurnState).toHaveBeenCalledWith('s1', 'running');
      await vi.waitFor(() => expect(onPermission).toHaveBeenCalledTimes(1));
      await client.cancel();
      await vi.waitFor(() =>
        expect(onTurnState).toHaveBeenCalledWith('s1', 'idle'),
      );
      expect(posted.at(-1)).toEqual({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: 's1' },
      });
      // Internal settlement notice must not leak into chat transcript updates.
      expect(onUpdate).not.toHaveBeenCalled();
    } finally {
      client.close();
    }
  });

  it('does not publish running turn state when opening the adopted session stream fails', async () => {
    const encoder = new TextEncoder();
    let control!: ReadableStreamDefaultController<Uint8Array>;
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'DELETE') return new Response(null, { status: 202 });
      if (init?.method === 'GET') {
        if (headers.has('Acp-Session-Id')) {
          return new Response('unavailable', { status: 500 });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              control = controller;
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      const frame = JSON.parse(String(init?.body)) as Frame;
      if (frame.method === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: frame.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            },
          },
          { headers: { 'Acp-Connection-Id': 'conn-adopt-fail' } },
        );
      }
      if (frame.method === 'session/load') {
        control.enqueue(
          encoder.encode(
            `id: 1\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: frame.id,
              result: { _meta: { qwen: { activeTurn: true } } },
            })}\n\n`,
          ),
        );
      }
      return new Response(null, { status: 202 });
    });

    const onTurnState = vi.fn();
    const client = new ManagedAcpClient({
      baseUrl: 'http://localhost',
      fetch,
      reconnectDelaysMs: [],
      onUpdate: vi.fn(),
      onPermission: vi.fn(),
      onTurnState,
      onDisconnect: vi.fn(),
    });
    try {
      await expect(client.open('/workspaces/ws', 's1')).rejects.toThrow();
      expect(onTurnState).not.toHaveBeenCalledWith('s1', 'running');
    } finally {
      client.close();
    }
  });
});
