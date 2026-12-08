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
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { extractPendingPermission } from '../../adapters/transcriptAdapter.js';
import { AskUserQuestion } from '../../components/messages/AskUserQuestion.js';
import { I18nProvider } from '../../i18n.js';
import { useDaemonChatControllerFromState } from '../useDaemonChatController.js';
import {
  DaemonSessionProvider,
  useDaemonActions,
  useDaemonConnection,
  useDaemonTranscriptBlocks,
  useDaemonTranscriptHistory,
} from './DaemonSessionProvider.js';
import type { DaemonConnectionState } from './types.js';

interface WireServerOptions {
  permissionPolicy: 'first-responder' | 'consensus';
  sessionId: string;
  requestId: string;
  eventsMode: '503-then-replay' | 'open-then-drop';
  permissionPostStatus?: 200 | 404;
}

interface WireServerHandle {
  baseUrl: string;
  token: string;
  permissionPosts: Array<{
    requestId: string;
    clientId: string | undefined;
    body: unknown;
  }>;
  eventAttempts: number;
  lastEventIdsSeen: Array<string | undefined>;
  waitForEventAttempt: (n: number) => Promise<void>;
  dropOpenStream: () => void;
  pushPartialVoteOnOpenStream: () => void;
  pushResolutionOnOpenStream: (outcome: Record<string, unknown>) => void;
  pushAlreadyResolvedOnOpenStream: (outcome: Record<string, unknown>) => void;
  releaseAttempt2Replay: () => void;
  close: () => Promise<void>;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function startWireServer(
  opts: WireServerOptions,
): Promise<WireServerHandle> {
  const token = 'wire-test-token';
  const workspaceCwd = '/tmp/wire-permission-workspace';
  const openEventStreams = new Set<ServerResponse>();
  const permissionPosts: WireServerHandle['permissionPosts'] = [];
  const lastEventIdsSeen: Array<string | undefined> = [];
  let eventAttempts = 0;
  const attemptWaiters = new Map<number, Array<() => void>>();
  let resolvedOutcomeOnServer: Record<string, unknown> | undefined;
  let replayReleased = false;
  let flushDeferredReplay: (() => void) | undefined;

  const notifyAttempt = (n: number) => {
    const list = attemptWaiters.get(n);
    if (!list) return;
    attemptWaiters.delete(n);
    for (const fn of list) fn();
  };

  const permissionRequestEvent = {
    id: 10,
    v: 1,
    type: 'permission_request',
    data: {
      requestId: opts.requestId,
      sessionId: opts.sessionId,
      title: 'Ask user 1 question',
      toolCall: {
        toolCallId: 'tool-wire-1',
        rawInput: {
          questions: [
            {
              header: 'Action',
              question: 'Choose a path?',
              options: [{ label: 'Option A' }, { label: 'Option B' }],
            },
          ],
        },
      },
      options: [
        { optionId: 'allow-once', name: 'Submit', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Cancel', kind: 'reject_once' },
      ],
    },
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', mode: 'http-bridge' }));
      return;
    }

    if (req.method === 'GET' && path === '/capabilities') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          v: 1,
          mode: 'http-bridge',
          features: [
            'session_events',
            'permission_vote',
            'multi_workspace_sessions',
          ],
          modelServices: [],
          workspaceCwd,
          transports: ['rest'],
          policy: { permission: opts.permissionPolicy },
          workspaces: [{ id: 'ws-wire', cwd: workspaceCwd, trusted: true }],
        }),
      );
      return;
    }

    const sessionSegment = `/session/${encodeURIComponent(opts.sessionId)}`;

    if (
      req.method === 'POST' &&
      (path === `${sessionSegment}/load` ||
        path.endsWith(`${sessionSegment}/load`))
    ) {
      await readJsonBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sessionId: opts.sessionId,
          clientId: 'client-wire-1',
          workspaceCwd,
          lastEventId: 10,
          compactedReplay: [],
          liveJournal: [permissionRequestEvent],
          state: {
            sessionId: opts.sessionId,
            title: 'Wire test session',
          },
        }),
      );
      return;
    }

    if (
      req.method === 'GET' &&
      (path === `${sessionSegment}/events` ||
        path.endsWith(`${sessionSegment}/events`))
    ) {
      eventAttempts += 1;
      const attempt = eventAttempts;
      lastEventIdsSeen.push(
        typeof req.headers['last-event-id'] === 'string'
          ? req.headers['last-event-id']
          : undefined,
      );
      notifyAttempt(attempt);

      if (opts.eventsMode === '503-then-replay' && attempt === 1) {
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'Retry-After': '5',
        });
        res.end(
          JSON.stringify({
            error: 'SSE connection limit reached',
            code: 'sse_connection_limit_exceeded',
          }),
        );
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.flushHeaders();
      res.write(': heartbeat\n\n');
      openEventStreams.add(res);
      req.once('close', () => {
        openEventStreams.delete(res);
      });

      if (
        opts.eventsMode === '503-then-replay' &&
        attempt >= 2 &&
        resolvedOutcomeOnServer &&
        opts.permissionPolicy !== 'consensus'
      ) {
        const writeReplay = () => {
          if (res.destroyed || res.writableEnded) return;
          const frame = {
            id: 11,
            v: 1,
            type: 'permission_resolved',
            data: {
              requestId: opts.requestId,
              sessionId: opts.sessionId,
              outcome: resolvedOutcomeOnServer,
              voterClientId: 'client-wire-1',
            },
          };
          res.write(
            `id: 11\nevent: permission_resolved\ndata: ${JSON.stringify(frame)}\n\n`,
          );
        };
        if (replayReleased) {
          writeReplay();
        } else {
          flushDeferredReplay = writeReplay;
        }
      }
      return;
    }

    const permMarker = `${sessionSegment}/permission/`;
    const permIdx = path.indexOf(permMarker);
    if (req.method === 'POST' && permIdx !== -1) {
      const requestId = decodeURIComponent(
        path.slice(permIdx + permMarker.length),
      );
      const body = (await readJsonBody(req)) as {
        outcome?: Record<string, unknown>;
      };
      permissionPosts.push({
        requestId,
        clientId:
          typeof req.headers['x-qwen-client-id'] === 'string'
            ? req.headers['x-qwen-client-id']
            : undefined,
        body,
      });
      if (opts.permissionPostStatus === 404) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'No pending permission request for session',
            sessionId: opts.sessionId,
            requestId,
          }),
        );
        return;
      }
      if (body.outcome) resolvedOutcomeOnServer = body.outcome;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    if (req.method === 'POST' && path.endsWith(`${sessionSegment}/detach`)) {
      await readJsonBody(req);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && path.endsWith('/context')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          v: 1,
          sessionId: opts.sessionId,
          workspaceCwd,
          state: {},
        }),
      );
      return;
    }

    if (req.method === 'GET' && path.endsWith('/supported-commands')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ availableCommands: [], availableSkills: [] }));
      return;
    }

    if (req.method === 'GET' && path.endsWith('/providers')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ v: 1, providers: [] }));
      return;
    }

    if (req.method === 'GET' && path.endsWith('/git')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ v: 1, isGitRepo: false }));
      return;
    }

    if (req.method === 'GET' && path.endsWith('/goal')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ v: 2, goal: null, activity: 'idle' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unhandled ${req.method} ${path}` }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token,
    permissionPosts,
    get eventAttempts() {
      return eventAttempts;
    },
    lastEventIdsSeen,
    waitForEventAttempt(n: number) {
      if (eventAttempts >= n) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const list = attemptWaiters.get(n) ?? [];
        list.push(resolve);
        attemptWaiters.set(n, list);
      });
    },
    dropOpenStream() {
      for (const stream of [...openEventStreams]) {
        openEventStreams.delete(stream);
        stream.end();
      }
    },
    pushPartialVoteOnOpenStream() {
      const frame = {
        id: 11,
        v: 1,
        type: 'permission_partial_vote',
        data: {
          requestId: opts.requestId,
          sessionId: opts.sessionId,
          votesReceived: 1,
          votesNeeded: 1,
          quorum: 2,
          optionTallies: { 'allow-once': 1 },
        },
      };
      for (const stream of openEventStreams) {
        stream.write(
          `id: 11\nevent: permission_partial_vote\ndata: ${JSON.stringify(frame)}\n\n`,
        );
      }
    },
    pushResolutionOnOpenStream(outcome: Record<string, unknown>) {
      const frame = {
        id: 11,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: opts.requestId,
          sessionId: opts.sessionId,
          outcome,
          voterClientId: 'client-wire-1',
        },
      };
      for (const stream of openEventStreams) {
        stream.write(
          `id: 11\nevent: permission_resolved\ndata: ${JSON.stringify(frame)}\n\n`,
        );
      }
    },
    pushAlreadyResolvedOnOpenStream(outcome: Record<string, unknown>) {
      const frame = {
        id: 11,
        v: 1,
        type: 'permission_already_resolved',
        data: {
          requestId: opts.requestId,
          sessionId: opts.sessionId,
          outcome,
          voterClientId: 'other-client',
        },
      };
      for (const stream of openEventStreams) {
        stream.write(
          `id: 11\nevent: permission_already_resolved\ndata: ${JSON.stringify(frame)}\n\n`,
        );
      }
    },
    releaseAttempt2Replay() {
      replayReleased = true;
      flushDeferredReplay?.();
      flushDeferredReplay = undefined;
    },
    async close() {
      // Let best-effort unmount detach requests settle cleanly before closing.
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      for (const stream of [...openEventStreams]) {
        stream.destroy();
      }
      openEventStreams.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function loopbackFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url =
    typeof input === 'string' || input instanceof URL
      ? new URL(input.toString())
      : new URL(input.url);
  const headers: Record<string, string> = {};
  if (init?.headers) {
    if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = v;
    } else if (typeof (init.headers as Headers).forEach === 'function') {
      (init.headers as Headers).forEach((v, k) => {
        headers[k] = v;
      });
    } else {
      Object.assign(headers, init.headers);
    }
  }
  return new Promise((resolve, reject) => {
    if (init?.signal?.aborted) {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }
    const req = httpRequest(
      url,
      { method: init?.method ?? 'GET', headers },
      (res) => {
        const resHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') resHeaders[k] = v;
          else if (Array.isArray(v)) resHeaders[k] = v.join(', ');
        }
        const status = res.statusCode ?? 200;
        const body =
          status === 204 || status === 304 ? null : Readable.toWeb(res);
        resolve(
          new UndiciResponse(body as never, {
            status,
            headers: resHeaders,
          }) as unknown as Response,
        );
      },
    );
    const onAbort = () => {
      req.destroy();
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    init?.signal?.addEventListener('abort', onAbort, { once: true });
    req.once('close', () => {
      init?.signal?.removeEventListener('abort', onAbort);
    });
    req.once('error', (err) => {
      init?.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    if (typeof init?.body === 'string' || init?.body instanceof Uint8Array) {
      req.end(init.body);
    } else {
      req.end();
    }
  });
}

describe('permission submit reconciliation over real loopback HTTP + SSE wire', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let wireServer: WireServerHandle | null = null;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    // Use real node:http TCP sockets so jsdom's AbortSignal works across realms
    // without mocking DaemonClient, DaemonSessionClient, or RestSseTransport.
    globalThis.fetch = loopbackFetch as unknown as typeof fetch;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    if (wireServer) {
      await wireServer.close();
      wireServer = null;
    }
    globalThis.fetch = origFetch;
  });

  async function mountWireHarness(server: WireServerHandle, sessionId: string) {
    let connection: DaemonConnectionState | undefined;
    let blocks: readonly DaemonTranscriptBlock[] = [];
    let controller:
      | ReturnType<typeof useDaemonChatControllerFromState>
      | undefined;
    let actions: ReturnType<typeof useDaemonActions> | undefined;

    function WireUiHarness() {
      connection = useDaemonConnection();
      actions = useDaemonActions();
      blocks = useDaemonTranscriptBlocks();
      const transcriptHistory = useDaemonTranscriptHistory();
      const pending = extractPendingPermission(blocks);
      const pendingQuestions = pending
        ? [{ id: pending.id, request: pending }]
        : [];
      controller = useDaemonChatControllerFromState({
        connection,
        actions,
        transcriptHistory,
        messages: [],
        pendingApprovals: [],
        pendingQuestions,
        pendingSignature: pending ? `q:${pending.id}` : '',
      });
      const activeQuestion = controller.pendingQuestions[0];
      if (!activeQuestion) return null;
      return (
        <div data-testid="wire-question-card">
          <AskUserQuestion
            request={activeQuestion.request}
            onError={vi.fn()}
            onConfirm={async (id, _optionId, answers) => {
              const res = await controller!.respondQuestion(
                id,
                Object.entries(answers ?? {}).map(([questionId, value]) => ({
                  questionId,
                  value,
                })),
              );
              return res.admission === 'accepted';
            }}
          />
        </div>
      );
    }

    await act(async () => {
      root!.render(
        <I18nProvider>
          <DaemonSessionProvider
            baseUrl={server.baseUrl}
            token={server.token}
            sessionId={sessionId}
            autoConnect
            reconnectDelayMs={60_000}
            maxReconnectDelayMs={60_000}
          >
            <WireUiHarness />
          </DaemonSessionProvider>
        </I18nProvider>,
      );
    });

    return {
      getConnection: () => connection,
      getBlocks: () => blocks,
      getController: () => controller,
      getActions: () => actions,
    };
  }

  it('clears AskUserQuestion immediately during real HTTP 503 SSE backoff, wakes reconnect, and merges replay idempotently', async () => {
    wireServer = await startWireServer({
      permissionPolicy: 'first-responder',
      sessionId: 'sess-wire-503',
      requestId: 'req-wire-503',
      eventsMode: '503-then-replay',
    });

    const harness = await mountWireHarness(wireServer, 'sess-wire-503');

    await vi.waitFor(
      () => {
        expect(wireServer!.eventAttempts).toBe(1);
        expect(harness.getConnection()?.status).toBe('disconnected');
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).not.toBeNull();
      },
      { timeout: 5_000 },
    );

    const submitBtn = Array.from(container!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Submit'),
    );
    expect(submitBtn).toBeDefined();

    await act(async () => {
      submitBtn!.click();
    });

    // Unmounts immediately over real HTTP 200 without waiting out the 60s backoff.
    await vi.waitFor(
      () => {
        expect(wireServer!.permissionPosts).toHaveLength(1);
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).toBeNull();
      },
      { timeout: 5_000 },
    );

    expect(wireServer!.permissionPosts[0]).toMatchObject({
      requestId: 'req-wire-503',
      clientId: 'client-wire-1',
      body: {
        outcome: { outcome: 'selected', optionId: 'allow-once' },
        answers: { '0': 'Option A' },
      },
    });
    expect(
      harness
        .getController()
        ?.operations.find(
          (op) =>
            op.kind === 'question' && op.target.requestId === 'req-wire-503',
        )?.state,
    ).toBe('established');

    // Backoff was broken so SSE attempt 2 connects immediately with Last-Event-ID: 10,
    // AND the card already unmounted locally BEFORE any server permission_resolved frame is written.
    await wireServer.waitForEventAttempt(2);
    expect(wireServer.lastEventIdsSeen[1]).toBe('10');
    expect(
      container!.querySelector('[data-testid="wire-question-card"]'),
    ).toBeNull();
    const permBlocksBeforeReplay = harness
      .getBlocks()
      .filter(
        (b): b is Extract<DaemonTranscriptBlock, { kind: 'permission' }> =>
          b.kind === 'permission',
      );
    expect(permBlocksBeforeReplay).toHaveLength(1);
    expect(permBlocksBeforeReplay[0]).toMatchObject({
      requestId: 'req-wire-503',
      resolved: 'selected:allow-once',
    });

    // Now release server id: 11 permission_resolved replay and verify idempotent merge.
    await act(async () => {
      wireServer!.releaseAttempt2Replay();
    });
    await vi.waitFor(
      () => {
        const permBlocks = harness
          .getBlocks()
          .filter(
            (b): b is Extract<DaemonTranscriptBlock, { kind: 'permission' }> =>
              b.kind === 'permission',
          );
        expect(permBlocks).toHaveLength(1);
        expect(permBlocks[0]).toMatchObject({
          requestId: 'req-wire-503',
          resolved: 'selected:allow-once',
          eventId: 11,
        });
      },
      { timeout: 5_000 },
    );
  });

  it('reconciles AskUserQuestion when a real open SSE stream drops before delivering permission_resolved', async () => {
    wireServer = await startWireServer({
      permissionPolicy: 'first-responder',
      sessionId: 'sess-wire-drop',
      requestId: 'req-wire-drop',
      eventsMode: 'open-then-drop',
    });

    const harness = await mountWireHarness(wireServer, 'sess-wire-drop');

    await vi.waitFor(
      () => {
        expect(wireServer!.eventAttempts).toBe(1);
        expect(harness.getConnection()?.status).toBe('connected');
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).not.toBeNull();
      },
      { timeout: 5_000 },
    );

    const submitBtn = Array.from(container!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Submit'),
    );
    await act(async () => {
      submitBtn!.click();
    });

    await vi.waitFor(
      () => expect(wireServer!.permissionPosts).toHaveLength(1),
      { timeout: 5_000 },
    );
    // While SSE is still open, wait for the server's resolution event.
    expect(
      container!.querySelector('[data-testid="wire-question-card"]'),
    ).not.toBeNull();

    // Server abruptly ends the open SSE stream without sending permission_resolved.
    await act(async () => {
      wireServer!.dropOpenStream();
    });

    await vi.waitFor(
      () => {
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).toBeNull();
      },
      { timeout: 5_000 },
    );
  });

  it('holds selection cards under consensus policy during 503 backoff until server resolution arrives, while allowing immediate cancel', async () => {
    wireServer = await startWireServer({
      permissionPolicy: 'consensus',
      sessionId: 'sess-wire-consensus',
      requestId: 'req-wire-consensus',
      eventsMode: '503-then-replay',
    });

    const harness = await mountWireHarness(wireServer, 'sess-wire-consensus');

    await vi.waitFor(
      () => {
        expect(wireServer!.eventAttempts).toBe(1);
        expect(harness.getConnection()?.status).toBe('disconnected');
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).not.toBeNull();
      },
      { timeout: 5_000 },
    );

    const submitBtn = Array.from(container!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Submit'),
    );
    await act(async () => {
      submitBtn!.click();
    });

    await vi.waitFor(
      () => expect(wireServer!.permissionPosts).toHaveLength(1),
      { timeout: 5_000 },
    );
    // Backoff is broken immediately so SSE reconnects to learn server truth...
    await wireServer.waitForEventAttempt(2);
    // ...but the card stays pending under consensus until the server emits permission_resolved.
    expect(
      container!.querySelector('[data-testid="wire-question-card"]'),
    ).not.toBeNull();

    // Once the server reaches quorum and pushes permission_resolved, the card unmounts cleanly.
    await act(async () => {
      wireServer!.pushResolutionOnOpenStream({
        outcome: 'selected',
        optionId: 'allow-once',
      });
    });
    await vi.waitFor(
      () => {
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).toBeNull();
      },
      { timeout: 5_000 },
    );
  });

  it('clears a consensus permission immediately on voter cancel during real 503 SSE backoff', async () => {
    wireServer = await startWireServer({
      permissionPolicy: 'consensus',
      sessionId: 'sess-wire-consensus-cancel',
      requestId: 'req-wire-consensus-cancel',
      eventsMode: '503-then-replay',
    });

    const harness = await mountWireHarness(
      wireServer,
      'sess-wire-consensus-cancel',
    );

    await vi.waitFor(
      () => {
        expect(wireServer!.eventAttempts).toBe(1);
        expect(harness.getConnection()?.status).toBe('disconnected');
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).not.toBeNull();
      },
      { timeout: 5_000 },
    );

    await act(async () => {
      await expect(
        harness.getActions()!.respondToPermission('req-wire-consensus-cancel', {
          outcome: { outcome: 'cancelled' },
        }),
      ).resolves.toBe(true);
    });

    await vi.waitFor(
      () => {
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).toBeNull();
      },
      { timeout: 5_000 },
    );
    await wireServer.waitForEventAttempt(2);
  });

  it('clears a consensus permission on disconnected cancel even after observing a peer permission_partial_vote', async () => {
    wireServer = await startWireServer({
      permissionPolicy: 'consensus',
      sessionId: 'sess-wire-cancel-after-pv-disc',
      requestId: 'req-wire-cancel-after-pv-disc',
      eventsMode: 'open-then-drop',
    });

    const harness = await mountWireHarness(
      wireServer,
      'sess-wire-cancel-after-pv-disc',
    );

    await vi.waitFor(
      () => {
        expect(wireServer!.eventAttempts).toBe(1);
        expect(harness.getConnection()?.status).toBe('connected');
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).not.toBeNull();
      },
      { timeout: 5_000 },
    );

    // Peer voter triggers permission_partial_vote while SSE is live, then SSE drops into backoff.
    await act(async () => {
      wireServer!.pushPartialVoteOnOpenStream();
    });
    await new Promise((r) => setTimeout(r, 50));
    await act(async () => {
      wireServer!.dropOpenStream();
    });
    await vi.waitFor(
      () => expect(harness.getConnection()?.status).toBe('disconnected'),
      { timeout: 5_000 },
    );
    expect(
      container!.querySelector('[data-testid="wire-question-card"]'),
    ).not.toBeNull();

    // User cancels while disconnected: authoritative cancel must clear locally
    // despite the earlier permission_partial_vote, without waiting for server replay.
    await act(async () => {
      await expect(
        harness
          .getActions()!
          .respondToPermission('req-wire-cancel-after-pv-disc', {
            outcome: { outcome: 'cancelled' },
          }),
      ).resolves.toBe(true);
    });

    await vi.waitFor(
      () => {
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).toBeNull();
      },
      { timeout: 5_000 },
    );
    await wireServer.waitForEventAttempt(2);
  });

  it('reconciles a live cancel after permission_partial_vote if SSE drops before permission_resolved', async () => {
    wireServer = await startWireServer({
      permissionPolicy: 'consensus',
      sessionId: 'sess-wire-cancel-after-pv-live',
      requestId: 'req-wire-cancel-after-pv-live',
      eventsMode: 'open-then-drop',
    });

    const harness = await mountWireHarness(
      wireServer,
      'sess-wire-cancel-after-pv-live',
    );

    await vi.waitFor(
      () => {
        expect(wireServer!.eventAttempts).toBe(1);
        expect(harness.getConnection()?.status).toBe('connected');
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).not.toBeNull();
      },
      { timeout: 5_000 },
    );

    await act(async () => {
      wireServer!.pushPartialVoteOnOpenStream();
    });
    await new Promise((r) => setTimeout(r, 50));

    // User cancels while SSE is still open; server accepts HTTP 200, then stream drops
    // before delivering permission_resolved.
    await act(async () => {
      await expect(
        harness
          .getActions()!
          .respondToPermission('req-wire-cancel-after-pv-live', {
            outcome: { outcome: 'cancelled' },
          }),
      ).resolves.toBe(true);
    });
    expect(
      container!.querySelector('[data-testid="wire-question-card"]'),
    ).not.toBeNull();

    await act(async () => {
      wireServer!.dropOpenStream();
    });
    await vi.waitFor(
      () => {
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).toBeNull();
      },
      { timeout: 5_000 },
    );
  });

  it('wakes reconnect on a 404 stale permission without forging local acceptance, then clears when permission_already_resolved replays', async () => {
    wireServer = await startWireServer({
      permissionPolicy: 'first-responder',
      sessionId: 'sess-wire-404',
      requestId: 'req-wire-404',
      eventsMode: '503-then-replay',
      permissionPostStatus: 404,
    });

    const harness = await mountWireHarness(wireServer, 'sess-wire-404');

    await vi.waitFor(
      () => {
        expect(wireServer!.eventAttempts).toBe(1);
        expect(harness.getConnection()?.status).toBe('disconnected');
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).not.toBeNull();
      },
      { timeout: 5_000 },
    );

    await act(async () => {
      await expect(
        harness
          .getActions()!
          .submitPermission('req-wire-404', 'allow-once', { '0': 'Option A' }),
      ).resolves.toBe(false);
    });

    // Must not locally forge resolution on 404, but must wake SSE reconnect immediately.
    await wireServer.waitForEventAttempt(2);
    expect(
      container!.querySelector('[data-testid="wire-question-card"]'),
    ).not.toBeNull();

    await act(async () => {
      wireServer!.pushAlreadyResolvedOnOpenStream({
        outcome: 'selected',
        optionId: 'allow-once',
      });
    });

    await vi.waitFor(
      () => {
        expect(
          container!.querySelector('[data-testid="wire-question-card"]'),
        ).toBeNull();
      },
      { timeout: 5_000 },
    );
  });
});
