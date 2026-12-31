/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonTransportClosedError } from '../../src/daemon/DaemonTransport.js';
import {
  capabilityResponse,
  recordingFetch,
} from './daemon-standalone-test-helpers.js';

function uploadLargeAttachment(client: DaemonClient) {
  return client.uploadSessionAttachment(
    's',
    new Blob([new Uint8Array(1024 * 1024)]),
    'file',
    'application/octet-stream',
  );
}

const operations: Array<[string, (client: DaemonClient) => Promise<unknown>]> =
  [
    ['large attachment', uploadLargeAttachment],
    ['health', (client) => client.health()],
    [
      'Skill zip path',
      (client) =>
        client.installWorkspaceConfigSkill({
          name: 'example',
          scope: 'global',
          source: { type: 'zip-file', path: '/daemon/example.zip' },
        }),
    ],
    [
      'Skill archive upload',
      (client) =>
        client.installWorkspaceConfigSkillArchive({
          name: 'example',
          data: new Blob(['zip']),
        }),
    ],
    [
      'generation stream',
      (client) => client.generateSessionContent('s', 'hello').next(),
    ],
    ['recap', (client) => client.recapSession('s')],
    ['BTW', (client) => client.btwSession('s', 'question')],
    ['shell command', (client) => client.shellCommand('s', 'echo hello')],
    ['prompt', (client) => client.prompt('s', { prompt: [] })],
    [
      'non-blocking prompt',
      (client) => client.promptNonBlocking('s', { prompt: [] }),
    ],
    [
      'session search stream',
      (client) => client.searchSessionsStream({ q: 'hello' }).next(),
    ],
    ['events', (client) => client.subscribeEvents('s').next()],
    [
      'native REST',
      (client) => client.requestRest('/workspace/notify', { method: 'POST' }),
    ],
    [
      'workspace artifact stream',
      (client) =>
        client.workspaceById('primary').artifactLibraryStream().next(),
    ],
    ['session title', (client) => client.suggestSessionTitle('session-1')],
    [
      'standalone title',
      (client) => client.suggestStandaloneSessionTitle('session-1'),
    ],
    [
      'workspace title',
      (client) =>
        client.workspaceById('primary').suggestSessionTitle('session-1'),
    ],
    [
      'blob upload',
      (client) =>
        client.uploadWorkspaceFile({
          path: 'blob.bin',
          data: new Blob(['blob']),
        }),
    ],
    [
      'mod-row request',
      (client) =>
        client.askSessionModRow('session-1', {
          component: 'AssistantMessage',
          props: {},
        }),
    ],
  ];

afterEach(() => vi.unstubAllGlobals());

describe('DaemonClient disposal', () => {
  it('releases the owned transport once and identifies client disposal', async () => {
    const fetch = vi.fn();
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const release = vi.spyOn(client.transport, 'dispose');

    client.dispose();
    client.dispose();

    expect(release).toHaveBeenCalledOnce();
    await expect(client.health()).rejects.toThrow(/client.*disposed/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('guards the native fetch even when retained before disposal', async () => {
    const fetch = vi.fn();
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const send = client['_fetch'];
    client.dispose();
    await expect(send('http://daemon/health')).rejects.toBeInstanceOf(
      DaemonTransportClosedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(operations)(
    'rejects %s without sending after disposal',
    async (_name, operation) => {
      const fetch = vi.fn(async () => new Response('{}'));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      client.dispose();

      await expect(operation(client)).rejects.toBeInstanceOf(
        DaemonTransportClosedError,
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('rejects a browser-progress upload without an XHR send', async () => {
    const send = vi.fn();
    class FakeXMLHttpRequest {
      status = 201;
      responseText = '{"path":"progress.bin"}';
      upload = {};
      onload: (() => void) | null = null;
      open(): void {}
      setRequestHeader(): void {}
      send(): void {
        send();
        this.onload?.();
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    client.dispose();

    await expect(
      client.uploadWorkspaceFile({
        path: 'progress.bin',
        data: new Blob(['blob']),
        onProgress: () => {},
      }),
    ).rejects.toBeInstanceOf(DaemonTransportClosedError);
    expect(send).not.toHaveBeenCalled();
  });

  it('honors an already cancelled progress upload after disposal', async () => {
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    const reason = new Error('upload cancelled');
    client.dispose();
    await expect(
      client.uploadWorkspaceFile({
        path: 'progress.bin',
        data: new Blob(['blob']),
        onProgress: () => {},
        signal: AbortSignal.abort(reason),
      }),
    ).rejects.toBe(reason);
  });

  it('stops waiting between extension polls on disposal', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(async () => Response.json({ status: 'running' }));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const rejected = vi.fn();
      const pending = client
        .waitForExtensionOperation(
          { accepted: true, operationId: 'install' },
          { pollIntervalMs: 60_000, timeoutMs: Infinity },
        )
        .catch(rejected);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      client.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(rejected).toHaveBeenCalledWith(
        expect.any(DaemonTransportClosedError),
      );
      expect(vi.getTimerCount()).toBe(0);
      expect(fetch).toHaveBeenCalledOnce();
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves caller cancellation before starting a disposed BTW stream', async () => {
    const fetch = vi.fn();
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const reason = new Error('caller cancelled');
    const stream = client.streamSessionBtw('s', 'Question', {
      signal: AbortSignal.abort(reason),
    });
    client.dispose();
    await expect(stream.next()).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a new BTW stream without a POST after disposal', async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { requestId: string };
        return new Response(
          `data: ${JSON.stringify({ v: 1, requestId: body.requestId, type: 'done', answer: 'done' })}\n\n`,
        );
      },
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    client.dispose();
    const stream = client.streamSessionBtw('session-1', 'Question');

    await expect(stream.next()).rejects.toBeInstanceOf(
      DaemonTransportClosedError,
    );
    expect(fetch).not.toHaveBeenCalled();
    await stream.return(undefined);
  });

  it('blocks BTW reconnects when disposal happens between attempts', async () => {
    let posts = 0;
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'DELETE')
          return new Response(null, { status: 204 });
        posts++;
        if (posts === 1) {
          return new Response('{"error":"temporary"}', { status: 503 });
        }
        const body = JSON.parse(String(init?.body)) as { requestId: string };
        return new Response(
          `data: ${JSON.stringify({ v: 1, requestId: body.requestId, type: 'done', answer: 'done' })}\n\n`,
        );
      },
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const stream = client.streamSessionBtw('session-1', 'Question');
    const next = stream.next();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

    client.dispose();

    await expect(next).rejects.toBeInstanceOf(DaemonTransportClosedError);
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === 'POST'),
    ).toHaveLength(1);
    expect(
      fetch.mock.calls.filter(([, init]) => init?.method === 'DELETE'),
    ).toHaveLength(1);
    await stream.return(undefined);
  });

  it('wakes a parked BTW backoff when disposed', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const fetch = vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'DELETE')
            return new Response(null, { status: 204 });
          return new Response('{"error":"temporary"}', { status: 503 });
        },
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const stream = client.streamSessionBtw('session-1', 'Question');
      const next = stream.next();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() =>
        expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1_000),
      );

      client.dispose();

      await expect(next).rejects.toBeInstanceOf(DaemonTransportClosedError);
      expect(
        fetch.mock.calls.filter(([, init]) => init?.method === 'POST'),
      ).toHaveLength(1);
      await stream.return(undefined);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(operations)(
    'blocks %s even when custom transport disposal is a no-op',
    async (_name, operation) => {
      const subscribeEvents = vi.fn();
      const fetch = vi.fn();
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        transport: {
          type: 'rest',
          fetch,
          restFetch: fetch,
          dispose: vi.fn(),
          subscribeEvents,
          connected: true,
          supportsReplay: true,
        },
      });
      client.dispose();
      await expect(operation(client)).rejects.toBeInstanceOf(
        DaemonTransportClosedError,
      );
      expect(subscribeEvents).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('rejects standalone creation when disposed during capability discovery', async () => {
    const { fetch, calls } = recordingFetch(() => {
      client.dispose();
      return capabilityResponse();
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.createStandaloneSession()).rejects.toBeInstanceOf(
      DaemonTransportClosedError,
    );
    expect(calls).toMatchObject([
      { method: 'GET', url: 'http://daemon/capabilities' },
    ]);
  });

  it('keeps an uncertain outcome when the transport closes during the creation POST', async () => {
    const closed = new DaemonTransportClosedError();
    const { fetch, calls } = recordingFetch(({ method }) => {
      if (method === 'GET') return capabilityResponse();
      client.dispose();
      throw closed;
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(client.createStandaloneSession()).rejects.toMatchObject({
      name: 'DaemonStandaloneCreationOutcomeUnknownError',
      originalError: closed,
      recovery: { state: 'unknown' },
    });
    expect(calls).toMatchObject([
      { method: 'GET', url: 'http://daemon/capabilities' },
      { method: 'POST', url: 'http://daemon/standalone/sessions' },
    ]);
  });

  it('preserves a closed transport error during attachment capability discovery', async () => {
    const fetch = vi.fn().mockRejectedValue(new DaemonTransportClosedError());
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(uploadLargeAttachment(client)).rejects.toBeInstanceOf(
      DaemonTransportClosedError,
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]![0])).toBe('http://daemon/capabilities');
  });

  it.each(['caller', 'client'])(
    'removes both listeners when the %s stops a BTW retry',
    async (source) => {
      vi.useFakeTimers();
      try {
        const caller = new AbortController();
        let posts = 0;
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch: async (_, init) => {
            if (init?.method === 'DELETE')
              return new Response(null, { status: 204 });
            posts++;
            return Response.json({ error: 'temporary' }, { status: 503 });
          },
        });
        const signals = [caller.signal, client['disposal'].signal];
        const counts = () =>
          signals.map((signal) => getEventListeners(signal, 'abort').length);
        const stream = client.streamSessionBtw('s', 'Question', {
          signal: caller.signal,
        });
        const next = stream.next();
        await vi.advanceTimersByTimeAsync(0);
        for (let attempt = 1; attempt <= 3; attempt++) {
          expect(posts).toBe(attempt);
          expect(counts()).toEqual([1, 1]);
          if (attempt < 3) await vi.advanceTimersToNextTimerAsync();
        }
        if (source === 'caller') {
          const reason = new Error('caller cancelled');
          caller.abort(reason);
          await expect(next).rejects.toBe(reason);
        } else {
          client.dispose();
          await expect(next).rejects.toBeInstanceOf(DaemonTransportClosedError);
        }
        expect(counts()).toEqual([0, 0]);
        expect(posts).toBe(3);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('skips the BTW wait if disposal already happened inside a POST', async () => {
    vi.useFakeTimers();
    try {
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: async (_, init) => {
          if (init?.method === 'DELETE')
            return new Response(null, { status: 204 });
          client.dispose();
          return Response.json({ error: 'temporary' }, { status: 503 });
        },
      });
      const stream = client.streamSessionBtw('s', 'Question');
      const rejected = vi.fn();
      const next = stream.next().catch(rejected);
      await vi.advanceTimersByTimeAsync(0);
      expect(rejected).toHaveBeenCalledWith(
        expect.any(DaemonTransportClosedError),
      );
      await next;
    } finally {
      vi.useRealTimers();
    }
  });

  it('interrupts a pending chunk retry and releases the upload on disposal', async () => {
    vi.useFakeTimers();
    try {
      const uploadId = '12345678-1234-1234-1234-123456789abc';
      const calls: string[] = [];
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: async (url, init) => {
          if (String(url).endsWith('/capabilities'))
            return Response.json({
              features: ['session_attachment_chunk_upload'],
            });
          if (String(url).endsWith('/attachment-uploads'))
            return Response.json({ uploadId });
          calls.push(`${init?.method} ${url}`);
          return init?.method === 'DELETE'
            ? new Response(null, { status: 204 })
            : Response.json({ error: 'temporary' }, { status: 503 });
        },
      });
      const rejected = vi.fn();
      const pending = uploadLargeAttachment(client).catch(rejected);
      await vi.advanceTimersByTimeAsync(0);
      const url = `http://daemon/session/s/attachment-uploads/${uploadId}`;
      expect(calls).toEqual([`POST ${url}/chunks?offset=0`]);
      expect(rejected).not.toHaveBeenCalled();
      client.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(rejected).toHaveBeenCalledWith(
        expect.any(DaemonTransportClosedError),
      );
      expect(calls).toEqual([`POST ${url}/chunks?offset=0`, `DELETE ${url}`]);
      expect(vi.getTimerCount()).toBe(0);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a partial attachment upload after disposal', async () => {
    const uploadId = '12345678-1234-1234-1234-123456789abc';
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'DELETE')
          return new Response(null, { status: 204 });
        if (url.endsWith('/capabilities')) {
          return new Response(
            JSON.stringify({ features: ['session_attachment_chunk_upload'] }),
          );
        }
        if (url.endsWith('/attachment-uploads')) {
          return new Response(JSON.stringify({ uploadId }));
        }
        if (url.includes('/chunks?offset=0')) {
          client.dispose();
          return new Response(JSON.stringify({ offset: 512 * 1024 }));
        }
        throw new Error(`Unexpected request: ${init?.method} ${url}`);
      },
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      client.uploadSessionAttachment(
        'session-1',
        new Blob([new Uint8Array(1024 * 1024)]),
        'large.bin',
        'application/octet-stream',
      ),
    ).rejects.toBeInstanceOf(DaemonTransportClosedError);

    const cleanup = fetch.mock.calls.filter(
      ([, init]) => init?.method === 'DELETE',
    );
    expect(cleanup).toHaveLength(1);
    expect(String(cleanup[0][0])).toContain(`/attachment-uploads/${uploadId}`);
  });
});
