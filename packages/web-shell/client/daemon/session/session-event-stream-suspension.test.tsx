/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { Response as UndiciResponse } from 'undici';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonEvent, DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { ErrorBoundary } from '../../components/ErrorBoundary.js';
import {
  DaemonSessionProvider,
  useDaemonConnection,
  useDaemonTranscriptBlocks,
} from './DaemonSessionProvider.js';
import {
  createSessionEventStreamSuspension,
  useSuspendDaemonSessionEventStream,
} from './session-event-stream.js';
import type { DaemonConnectionState } from './types.js';

function collectText(blocks: readonly DaemonTranscriptBlock[]): string {
  return blocks
    .map((b) => ('text' in b && typeof b.text === 'string' ? b.text : ''))
    .join('');
}

interface RecordedStream {
  lastEventId: number | undefined;
  epoch: string | undefined;
  sseConnectReason: string | undefined;
  closed: boolean;
  push: (event: DaemonEvent) => void;
  end: () => void;
}

function createNodeHttpFetch(): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const target = new URL(url);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : undefined;
    if (bodyText !== undefined && !headers['content-length']) {
      headers['content-length'] = String(Buffer.byteLength(bodyText));
    }

    return await new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method: init?.method ?? 'GET',
          headers,
        },
        (res) => {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item);
            } else if (v !== undefined) {
              responseHeaders.set(k, v);
            }
          }
          const webStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
          resolve(
            new UndiciResponse(webStream, {
              status: res.statusCode ?? 200,
              headers: responseHeaders,
            }) as unknown as Response,
          );
        },
      );
      req.on('error', reject);
      const onAbort = () => {
        req.destroy(
          init?.signal?.reason instanceof Error
            ? init.signal.reason
            : new DOMException('Aborted', 'AbortError'),
        );
      };
      if (init?.signal) {
        if (init.signal.aborted) {
          onAbort();
          return;
        }
        init.signal.addEventListener('abort', onAbort, { once: true });
        req.once('close', () => {
          init.signal?.removeEventListener('abort', onAbort);
        });
      }
      if (bodyText !== undefined) req.write(bodyText);
      req.end();
    });
  }) as unknown as typeof globalThis.fetch;
}

async function startWireServer() {
  let loadCount = 0;
  let detachCount = 0;
  const requests: string[] = [];
  const streams: RecordedStream[] = [];
  const openRes = new Set<ServerResponse>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    requests.push(`${method} ${url.pathname}`);

    // Only sess-outer exists on this wire. A stale/foreign session id must 404
    // rather than silently resolve to sess-outer, so a re-subscribe regression
    // that targets the wrong session cannot pass unnoticed.
    const sessionRoute = /^\/session\/([^/]+)\//.exec(url.pathname);
    if (sessionRoute && decodeURIComponent(sessionRoute[1]!) !== 'sess-outer') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ error: 'Unknown session', code: 'session_not_found' }),
      );
      return;
    }

    if (method === 'GET' && url.pathname === '/capabilities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          v: 1,
          features: ['session_load', 'session_events'],
        }),
      );
      return;
    }

    if (method === 'POST' && /\/session\/[^/]+\/load$/.test(url.pathname)) {
      loadCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          v: 1,
          sessionId: 'sess-outer',
          workspaceCwd: '/work/primary',
          compactedReplay: [],
          liveJournal: [],
          lastEventId: 1,
          eventEpoch: 'epoch-outer-1',
          state: { sessionId: 'sess-outer', title: 'Outer Session' },
        }),
      );
      return;
    }

    if (method === 'POST' && /\/session\/[^/]+\/detach$/.test(url.pathname)) {
      detachCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (method === 'GET' && /\/session\/[^/]+\/events$/.test(url.pathname)) {
      openRes.add(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Qwen-Event-Epoch': 'epoch-outer-1',
      });
      res.flushHeaders();
      res.write(': heartbeat\n\n');
      const lastHeader = req.headers['last-event-id'];
      const rec: RecordedStream = {
        lastEventId:
          typeof lastHeader === 'string' ? Number(lastHeader) : undefined,
        epoch:
          typeof req.headers['x-qwen-event-epoch'] === 'string'
            ? req.headers['x-qwen-event-epoch']
            : undefined,
        sseConnectReason: url.searchParams.get('connectReason') ?? undefined,
        closed: false,
        push(event: DaemonEvent) {
          if (rec.closed || res.writableEnded) return;
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        },
        end() {
          if (rec.closed) return;
          rec.closed = true;
          openRes.delete(res);
          if (!res.writableEnded) res.end();
        },
      };
      res.on('close', () => {
        rec.closed = true;
        openRes.delete(res);
      });
      streams.push(rec);
      return;
    }

    if (method === 'GET' && /\/session\/[^/]+\/context$/.test(url.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          v: 1,
          sessionId: 'sess-outer',
          workspaceCwd: '/work/primary',
          state: { configOptions: [] },
        }),
      );
      return;
    }

    if (
      method === 'GET' &&
      /\/session\/[^/]+\/supported-commands$/.test(url.pathname)
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ availableCommands: [], availableSkills: [] }));
      return;
    }

    if (method === 'GET' && /\/session\/[^/]+\/goal$/.test(url.pathname)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ v: 2, goal: null, activity: 'idle' }));
      return;
    }

    if (method === 'GET' && url.pathname === '/workspace/providers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ v: 1, providers: [] }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    streams,
    get loadCount() {
      return loadCount;
    },
    get detachCount() {
      return detachCount;
    },
    async close() {
      for (const r of openRes) r.destroy();
      openRes.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitFor(
  check: () => boolean,
  timeoutMs = 4_000,
  describeState?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  throw new Error(
    `Timed out waiting for condition${describeState ? `: ${describeState()}` : ''}`,
  );
}

describe('DaemonSessionProvider event stream suspension', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let wire: Awaited<ReturnType<typeof startWireServer>> | null = null;
  const originalFetch = globalThis.fetch;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    if (wire) {
      await wire.close();
      wire = null;
    }
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('suspends outer SSE via context hook without disconnecting or clearing store, then resumes via Last-Event-ID without reloading', async () => {
    wire = await startWireServer();
    globalThis.fetch = createNodeHttpFetch();

    let latestConnection: DaemonConnectionState | undefined;
    let latestBlocks: readonly DaemonTranscriptBlock[] = [];
    let setSuspended!: (next: boolean) => void;

    function Harness() {
      const [suspended, setSup] = useState(false);
      setSuspended = setSup;
      useSuspendDaemonSessionEventStream(suspended);
      latestConnection = useDaemonConnection();
      latestBlocks = useDaemonTranscriptBlocks();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <DaemonSessionProvider
          baseUrl={wire!.baseUrl}
          workspaceCwd="/work/primary"
          sessionId="sess-outer"
          prefetchGitBranch={false}
          prefetchSkills={false}
        >
          <Harness />
        </DaemonSessionProvider>,
      );
    });

    await waitFor(
      () => wire!.streams.length === 1,
      4_000,
      () =>
        `reqs=${JSON.stringify(wire!.requests)} streams=${wire!.streams.length} conn=${JSON.stringify(latestConnection)}`,
    );
    expect(wire.loadCount).toBe(1);

    await act(async () => {
      wire!.streams[0]!.push({
        v: 1,
        id: 2,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello before split' },
        },
      });
    });
    await waitFor(() =>
      collectText(latestBlocks).includes('hello before split'),
    );
    expect(latestConnection?.status).toBe('connected');

    // Suspend outer SSE (simulating outer session also opened in Split View).
    await act(async () => {
      setSuspended(true);
    });
    await waitFor(() => wire!.streams[0]!.closed);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(wire.streams).toHaveLength(1);
    expect(wire.loadCount).toBe(1);
    expect(wire.detachCount).toBe(0);
    expect(latestConnection?.status).toBe('connected');
    expect(collectText(latestBlocks)).toContain('hello before split');

    // Resume outer SSE (simulating exiting Split View or closing that pane).
    await act(async () => {
      setSuspended(false);
    });
    await waitFor(
      () => wire!.streams.length === 2,
      4_000,
      () =>
        `streams=${wire!.streams.length} loadCount=${wire!.loadCount} conn=${JSON.stringify(latestConnection)}`,
    );

    expect(wire.loadCount).toBe(1);
    expect(wire.streams[1]!.lastEventId).toBe(2);
    expect(wire.streams[1]!.epoch).toBe('epoch-outer-1');
    expect(wire.streams[1]!.sseConnectReason).toBe('resume');

    await act(async () => {
      wire!.streams[1]!.push({
        v: 1,
        id: 3,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' resumed!' },
        },
      });
    });
    // R1-11: assert the resumed chunk actually rendered into the transcript
    // alongside the preserved pre-suspension content.
    await waitFor(() => collectText(latestBlocks).includes(' resumed!'));
    expect(collectText(latestBlocks)).toContain('hello before split');
    expect(collectText(latestBlocks)).toContain(' resumed!');
    expect(latestConnection?.status).toBe('connected');
    // Every session-scoped request must target sess-outer only.
    const foreignSessionRequests = wire.requests.filter((r) => {
      const m = /^[A-Z]+ \/session\/([^/]+)\//.exec(r);
      return m !== null && decodeURIComponent(m[1]!) !== 'sess-outer';
    });
    expect(foreignSessionRequests).toEqual([]);
  });

  it('holds the stream closed while a context suspender is mounted from the first render, then opens on resume', async () => {
    wire = await startWireServer();
    globalThis.fetch = createNodeHttpFetch();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    function Suspender({ suspended }: { suspended: boolean }) {
      useSuspendDaemonSessionEventStream(suspended);
      return null;
    }

    const renderWith = (suspended: boolean) => (
      <DaemonSessionProvider
        baseUrl={wire!.baseUrl}
        workspaceCwd="/work/primary"
        sessionId="sess-outer"
        prefetchGitBranch={false}
        prefetchSkills={false}
      >
        <Suspender suspended={suspended} />
      </DaemonSessionProvider>
    );

    await act(async () => {
      root!.render(renderWith(true));
    });

    await waitFor(() => wire!.loadCount === 1);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(wire.streams).toHaveLength(0);

    await act(async () => {
      root!.render(renderWith(false));
    });
    await waitFor(() => wire!.streams.length === 1);
    expect(wire.loadCount).toBe(1);
    expect(wire.streams[0]!.lastEventId).toBe(1);
  });

  it('releases the parked suspension loop when the provider unmounts while still suspended', async () => {
    wire = await startWireServer();
    globalThis.fetch = createNodeHttpFetch();

    // Park the loop on an open stream, then tear the provider down without
    // resuming. The parked wait must be released by the teardown abort signal.
    let setSuspended!: (next: boolean) => void;
    function Suspender() {
      const [suspended, set] = useState(false);
      setSuspended = set;
      useSuspendDaemonSessionEventStream(suspended);
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <DaemonSessionProvider
          baseUrl={wire!.baseUrl}
          workspaceCwd="/work/primary"
          sessionId="sess-outer"
          prefetchGitBranch={false}
          prefetchSkills={false}
        >
          <Suspender />
        </DaemonSessionProvider>,
      );
    });
    await waitFor(() => wire!.streams.length === 1);
    await act(async () => {
      setSuspended(true);
    });
    await waitFor(() => wire!.streams[0]!.closed);

    await act(async () => {
      root!.unmount();
    });
    root = null;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    // No reconnect follows the teardown.
    expect(wire.streams).toHaveLength(1);

    // Direct witness at the divergence point: a parked wait is released by the
    // abort signal alone. Without that listener this await never settles and
    // the effect closure stays reachable for the life of the tab.
    const suspension = createSessionEventStreamSuspension({
      current: undefined,
    });
    suspension.setContextSuspended(true);
    const ctrl = new AbortController();
    const parked = suspension.waitWhileSuspended(ctrl.signal);
    ctrl.abort();
    await parked;
    expect(suspension.isSuspended()).toBe(true);
  });

  it('auto-resumes when the child calling useSuspendDaemonSessionEventStream unmounts', async () => {
    wire = await startWireServer();
    globalThis.fetch = createNodeHttpFetch();

    function Suspender() {
      useSuspendDaemonSessionEventStream(true);
      return null;
    }

    let setShowSuspender!: (v: boolean) => void;
    function Wrapper() {
      const [show, setShow] = useState(false);
      setShowSuspender = setShow;
      return show ? <Suspender /> : null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <DaemonSessionProvider
          baseUrl={wire!.baseUrl}
          workspaceCwd="/work/primary"
          sessionId="sess-outer"
          prefetchGitBranch={false}
          prefetchSkills={false}
        >
          <Wrapper />
        </DaemonSessionProvider>,
      );
    });

    await waitFor(() => wire!.streams.length === 1);

    await act(async () => {
      setShowSuspender(true);
    });
    await waitFor(() => wire!.streams[0]!.closed);
    expect(wire.streams).toHaveLength(1);

    await act(async () => {
      setShowSuspender(false);
    });
    await waitFor(() => wire!.streams.length === 2);
    expect(wire.loadCount).toBe(1);
    expect(wire.streams[1]!.sseConnectReason).toBe('resume');
  });

  it('automatically resumes outer SSE over the wire when a suspending pane crashes inside ErrorBoundary', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    wire = await startWireServer();
    globalThis.fetch = createNodeHttpFetch();

    let latestBlocks: readonly DaemonTranscriptBlock[] = [];
    let crashPane!: () => void;

    function SuspendingPaneChild({ exploded }: { exploded: boolean }) {
      useSuspendDaemonSessionEventStream(true);
      if (exploded) throw new Error('simulated pane crash');
      return <div data-testid="healthy-pane">ok</div>;
    }

    function SimulatedSplitHost() {
      const [exploded, setExploded] = useState(false);
      crashPane = () => setExploded(true);
      latestBlocks = useDaemonTranscriptBlocks();
      return (
        <ErrorBoundary
          label="test-split-pane"
          fallback={() => <div role="alert">pane crashed</div>}
        >
          <SuspendingPaneChild exploded={exploded} />
        </ErrorBoundary>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    try {
      await act(async () => {
        root!.render(
          <DaemonSessionProvider
            baseUrl={wire!.baseUrl}
            workspaceCwd="/work/primary"
            sessionId="sess-outer"
            prefetchGitBranch={false}
            prefetchSkills={false}
          >
            <SimulatedSplitHost />
          </DaemonSessionProvider>,
        );
      });

      // Outer session loaded once; suspended while the healthy child pane mounts.
      await waitFor(() => wire!.loadCount === 1);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(wire.streams).toHaveLength(0);

      // Crashing the pane unmounts the suspending child inside ErrorBoundary,
      // lifting suspension so the outer provider opens SSE immediately and
      // receives live events without reloading.
      await act(async () => {
        crashPane();
      });
      await waitFor(() => wire!.streams.length === 1);
      expect(wire.loadCount).toBe(1);
      expect(wire.streams[0]!.lastEventId).toBe(1);

      await act(async () => {
        wire!.streams[0]!.push({
          v: 1,
          id: 2,
          type: 'session_update',
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'after pane crash' },
          },
        });
      });
      await waitFor(() =>
        collectText(latestBlocks).includes('after pane crash'),
      );
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'pane crashed',
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
