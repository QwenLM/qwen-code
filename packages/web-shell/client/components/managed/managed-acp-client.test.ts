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
});
