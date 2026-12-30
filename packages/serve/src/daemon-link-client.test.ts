/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as undiciLoader from './support/utils/load-undici.js';
import {
  DaemonLinkError,
  resolveLinkedWorkspace,
  streamLinkedLaunch,
  type LinkedLaunchEvent,
  type LinkedLaunchRequest,
} from './daemon-link-client.js';
import type { DaemonLink } from './daemon-links.js';

const BINDING = {
  workspaceId: 'ws-b',
  workspaceCwd: '/srv/ws-b',
  workspaceGeneration: 'generation-b',
};

const REQUEST: LinkedLaunchRequest = {
  ...BINDING,
  prompt: 'p',
  completion: 'first-turn',
  approvalMode: 'default',
  callerSessionId: 'caller',
  callerWorkspaceCwd: '/ws-a',
};

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(resolve);
        }),
    ),
  );
});

async function serve(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<DaemonLink & { requests: string[] }> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    name: 'devbox',
    url: `http://127.0.0.1:${port}`,
    secret: 'secret',
    createdAt: '',
    requests,
  };
}

const sse = (event: string, data: unknown) =>
  `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;

async function launch(link: DaemonLink, idleMs?: number) {
  const events: LinkedLaunchEvent[] = [];
  const outcome = await streamLinkedLaunch(
    link,
    REQUEST,
    (event) => events.push(event),
    new AbortController().signal,
    idleMs,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { events, error: outcome as DaemonLinkError | undefined };
}

describe('resolving a workspace on a linked daemon', () => {
  it.each([true, undefined])(
    'reads requested effort support from the resolve response (%s)',
    async (advertised) => {
      const link = await serve((_req, res) => {
        res.end(
          JSON.stringify({
            ...BINDING,
            supportsRequestedReasoningEffort: advertised,
          }),
        );
      });
      const capabilities = {};
      await resolveLinkedWorkspace(
        link,
        'ws-b',
        undefined,
        false,
        capabilities,
      );
      expect(capabilities).toHaveProperty(
        'requestedReasoningEffort',
        advertised === true,
      );
    },
  );

  it.each(['127.0.0.1', 'localhost'])(
    'sends the secret and returns the binding via %s',
    async (hostname) => {
      const link = await serve((_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ protocolVersion: 1, ...BINDING }));
      });
      const url = new URL(link.url);
      url.hostname = hostname;
      await expect(
        resolveLinkedWorkspace({ ...link, url: url.href }, 'ws-b'),
      ).resolves.toEqual(BINDING);
      expect(link.requests).toEqual([
        'POST /daemon-link/sub-sessions/resolve Bearer secret',
      ]);
    },
  );

  it('uses the same direct dispatcher for resolving and launching over loopback HTTP', async () => {
    const undici = await undiciLoader.loadUndici();
    const directFetch = vi
      .fn<typeof undici.fetch>()
      .mockImplementationOnce(async () => undici.Response.json(BINDING))
      .mockImplementationOnce(
        async () =>
          new undici.Response(
            sse('accepted', { sessionId: 'child', ...BINDING }) +
              sse('settled', { status: 'completed' }),
          ),
      );
    const load = vi
      .spyOn(undiciLoader, 'loadUndici')
      .mockResolvedValue({ ...undici, fetch: directFetch });
    const globalFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Expected the direct dispatcher'));
    try {
      const link = {
        name: 'devbox',
        url: 'http://localhost:4170',
        secret: 'secret',
        createdAt: '',
      };
      await expect(resolveLinkedWorkspace(link, 'ws-b')).resolves.toEqual(
        BINDING,
      );
      await expect(launch(link)).resolves.toMatchObject({
        error: undefined,
        events: [
          expect.objectContaining({ type: 'accepted' }),
          {
            type: 'settled',
            status: 'completed',
          },
        ],
      });
      expect(globalFetch).not.toHaveBeenCalled();
      expect(directFetch).toHaveBeenCalledTimes(2);
      const dispatcher = directFetch.mock.calls[0]?.[1]?.dispatcher;
      expect(dispatcher).toBeInstanceOf(undici.Agent);
      expect(directFetch.mock.calls[1]?.[1]?.dispatcher).toBe(dispatcher);
    } finally {
      globalFetch.mockRestore();
      load.mockRestore();
    }
  });

  it('preserves lostContact on a settled linked launch', async () => {
    const link = await serve((_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(
        sse('accepted', { sessionId: 'child', ...BINDING }) +
          sse('settled', { status: 'failed', lostContact: true }),
      );
    });
    await expect(launch(link)).resolves.toMatchObject({
      error: undefined,
      events: [
        expect.objectContaining({ type: 'accepted' }),
        { type: 'settled', status: 'failed', lostContact: true },
      ],
    });
  });

  it("passes on the target's refusal with the workspaces it lists", async () => {
    const link = await serve((_req, res) => {
      res.statusCode = 404;
      res.end(
        JSON.stringify({
          code: 'workspace_not_found',
          error: 'No registered workspace matches "x".',
          workspaces: [BINDING],
        }),
      );
    });
    const error = await resolveLinkedWorkspace(link, 'x').catch((e) => e);
    expect(error).toBeInstanceOf(DaemonLinkError);
    expect(error).toMatchObject({ code: 'workspace_not_found' });
    expect(error.message).toBe(
      'Daemon "devbox" refused: No registered workspace matches "x". Workspaces this link can use: /srv/ws-b (ws-b).',
    );
  });

  it('never follows a redirect, which would replay the secret', async () => {
    const elsewhere = await serve((_req, res) => res.end('{}'));
    const link = await serve((_req, res) => {
      res.statusCode = 307;
      res.setHeader('Location', `${elsewhere.url}/daemon-link/sub-sessions`);
      res.end();
    });
    await expect(resolveLinkedWorkspace(link, 'ws-b')).rejects.toThrow(
      'Could not reach daemon "devbox"',
    );
    expect(elsewhere.requests).toEqual([]);
  });

  it('sends nothing over plain HTTP off loopback without the link opt-in', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const link: DaemonLink = {
        name: 'lan',
        url: 'http://10.255.255.1:4170',
        secret: 'secret',
        createdAt: '',
      };
      await expect(resolveLinkedWorkspace(link, 'ws-b')).rejects.toThrow(
        'HTTPS outside loopback',
      );
      await expect(launch(link)).resolves.toMatchObject({
        error: expect.objectContaining({
          message: expect.stringContaining('HTTPS'),
        }),
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('names the daemon, never its URL, when it cannot be reached', async () => {
    const link = await serve(() => {});
    servers[0]!.closeAllConnections();
    await new Promise((resolve) => servers.shift()!.close(resolve));
    const error = await resolveLinkedWorkspace(link, 'ws-b').catch((e) => e);
    expect(error.message).toMatch(/^Could not reach daemon "devbox"/);
    expect(error.message).not.toContain('127.0.0.1');
  });
});

describe('following a launch on a linked daemon', () => {
  it('refuses a new session accepted in a different workspace without retrying', async () => {
    const link = await serve((_req, res) => {
      res.end(
        sse('accepted', {
          ...BINDING,
          workspaceId: 'other',
          sessionId: 'child',
        }),
      );
    });
    const { events, error } = await launch(link);
    expect(events).toEqual([]);
    expect(error).toMatchObject({
      code: 'invalid_response',
      mayHaveStarted: true,
    });
    expect(link.requests).toHaveLength(1);
  });

  it.each([
    { sessionId: randomUUID() },
    { sessionId: undefined },
    { workspaceGeneration: undefined },
    { workspaceGeneration: 'stale' },
    { workspaceId: 'elsewhere' },
    { workspaceCwd: '/elsewhere' },
    { taskId: undefined },
    { taskId: 'unrelated' },
  ])(
    'rejects a mismatched follow-up receipt %j without retrying',
    async (change) => {
      const sessionId = randomUUID();
      const link = await serve((_req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(
          sse('accepted', {
            ...BINDING,
            sessionId,
            taskId: `${sessionId}:${randomUUID()}`,
            ...change,
          }) + sse('settled', { status: 'completed' }),
        );
      });
      const onEvent = vi.fn();
      await expect(
        streamLinkedLaunch(
          link,
          { ...REQUEST, sessionId },
          onEvent,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        code: 'invalid_response',
        mayHaveStarted: true,
      });
      expect(onEvent).not.toHaveBeenCalled();
      expect(link.requests).toHaveLength(1);
    },
  );

  it.each(['first-turn', 'sent'] as const)(
    'reports a failed %s request before response headers as possibly started',
    async (completion) => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new TypeError('fetch failed'));
      try {
        await expect(
          streamLinkedLaunch(
            {
              name: 'devbox',
              url: 'https://devbox.example',
              secret: 'secret',
              createdAt: '',
            },
            { ...REQUEST, completion },
            () => undefined,
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: 'lost_contact', mayHaveStarted: true });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it('passes events on in order, across keepalives and split chunks', async () => {
    const link = await serve((_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      const body =
        sse('accepted', { sessionId: 'child', ...BINDING }) +
        ': keepalive\r\n\r\n' +
        sse('dispatched', {}) +
        sse('waiting', { waitingForInput: true }) +
        sse('first_turn', { result: 'PONG', stopReason: 'end_turn' }) +
        sse('settled', { status: 'completed' });
      const middle = Math.floor(body.length / 2);
      res.write(body.slice(0, middle));
      setTimeout(() => res.end(body.slice(middle)), 10);
    });
    const { events, error } = await launch(link);
    expect(error).toBeUndefined();
    expect(events).toEqual([
      { type: 'accepted', sessionId: 'child', ...BINDING },
      { type: 'dispatched' },
      { type: 'waiting', waitingForInput: true },
      { type: 'first_turn', result: 'PONG', stopReason: 'end_turn' },
      { type: 'settled', status: 'completed' },
    ]);
  });

  it.each([
    { name: 'LF', lineEnding: '\n' },
    { name: 'CRLF', lineEnding: '\r\n' },
    { name: 'CR', lineEnding: '\r' },
  ])(
    'preserves $name-delimited events in single-byte reads',
    async ({ lineEnding }) => {
      const body =
        sse('accepted', { sessionId: 'child', ...BINDING }) +
        ': keepalive\r\n\r\n' +
        sse('waiting', { waitingForInput: true }) +
        sse('first_turn', { result: '你好', stopReason: 'end_turn' }) +
        sse('settled', { status: 'completed' });
      const bytes = new TextEncoder().encode(
        body.replaceAll('\r\n', lineEnding),
      );
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(stream));
      try {
        const { events, error } = await launch({
          name: 'devbox',
          url: 'https://devbox.example',
          secret: 'secret',
          createdAt: '',
        });
        expect(error).toBeUndefined();
        expect(events).toEqual([
          { type: 'accepted', sessionId: 'child', ...BINDING },
          { type: 'waiting', waitingForInput: true },
          { type: 'first_turn', result: '你好', stopReason: 'end_turn' },
          { type: 'settled', status: 'completed' },
        ]);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it('fails with the error event the target sends', async () => {
    const link = await serve((_req, res) => {
      res.write(sse('accepted', { sessionId: 'child', ...BINDING }));
      res.end(
        sse('error', {
          code: 'revoked',
          message: 'The daemon link grant was revoked.',
          mayHaveStarted: true,
        }),
      );
    });
    const { events, error } = await launch(link);
    expect(events.map((event) => event.type)).toEqual(['accepted']);
    expect(error).toMatchObject({
      code: 'revoked',
      mayHaveStarted: true,
      message: 'Daemon "devbox": The daemon link grant was revoked.',
    });
  });

  it.each([
    [400, 'approval_mode_incompatible'],
    [503, 'daemon_runtime_failed'],
    [503, 'daemon_runtime_starting'],
    [503, 'draining'],
    [503, 'not_ready'],
    [503, 'parent_not_persisted'],
    [503, 'sse_connection_limit_exceeded'],
  ])('reports HTTP %i %s as a refusal before launch', async (status, code) => {
    const link = await serve((_req, res) => {
      res.statusCode = status;
      res.end(JSON.stringify({ code, error: 'Launch refused by the daemon.' }));
    });
    const { error } = await launch(link);
    expect(error).toMatchObject({
      code,
      mayHaveStarted: false,
      message: 'Daemon "devbox" refused: Launch refused by the daemon.',
    });
  });

  it.each([
    ['HTTP 408', 408, 'Request Timeout'],
    ['HTTP 502', 502, 'Upstream failure'],
    ['HTTP 503', 503, 'Upstream failure'],
    [
      'HTTP 503: Upstream reset',
      503,
      JSON.stringify({ code: 'upstream_reset', error: 'Upstream reset' }),
    ],
    ['HTTP 504', 504, 'Upstream failure'],
    [
      'HTTP 500: Prompt dispatch timed out',
      500,
      JSON.stringify({
        code: 'launch_failed',
        error: 'Prompt dispatch timed out',
      }),
    ],
  ])(
    'reports %s as possibly started without resending',
    async (detail, status, body) => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(body, { status }));
      try {
        const { error } = await launch({
          name: 'devbox',
          url: 'https://devbox.example',
          secret: 'secret',
          createdAt: '',
        });
        expect(error).toMatchObject({
          code: 'lost_contact',
          mayHaveStarted: true,
          message: expect.stringContaining(detail),
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it.each([
    {
      code: 'ECONNREFUSED',
      expected: { code: 'unreachable', mayHaveStarted: false },
    },
    {
      code: 'ENOTFOUND',
      expected: { code: 'unreachable', mayHaveStarted: false },
    },
    {
      code: 'ECONNRESET',
      expected: { code: 'lost_contact', mayHaveStarted: true },
    },
  ])(
    'reports a $code request failure by whether it connected',
    async ({ code, expected }) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error(code), { code }),
        }),
      );
      try {
        await expect(
          streamLinkedLaunch(
            {
              name: 'devbox',
              url: 'https://devbox.example',
              secret: 'secret',
              createdAt: '',
            },
            REQUEST,
            () => undefined,
            new AbortController().signal,
          ),
        ).rejects.toMatchObject(expected);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it('reports a refused loopback connection as never started', async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    await expect(
      streamLinkedLaunch(
        {
          name: 'devbox',
          url: `http://127.0.0.1:${port}`,
          secret: 'secret',
          createdAt: '',
        },
        REQUEST,
        () => undefined,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'unreachable', mayHaveStarted: false });
  });

  it('reports lost contact when the stream ends before it settles, and never resends', async () => {
    const link = await serve((_req, res) => {
      res.end(sse('accepted', { sessionId: 'child', ...BINDING }));
    });
    const { error } = await launch(link);
    expect(error).toMatchObject({ code: 'lost_contact', mayHaveStarted: true });
    expect(link.requests).toHaveLength(1);
  });

  it('reports lost contact after the idle limit without a byte', async () => {
    const link = await serve((_req, res) => {
      res.write(sse('accepted', { sessionId: 'child', ...BINDING }));
    });
    const { events, error } = await launch(link, 50);
    expect(events).toHaveLength(1);
    expect(error).toMatchObject({ code: 'lost_contact', mayHaveStarted: true });
  });
});
