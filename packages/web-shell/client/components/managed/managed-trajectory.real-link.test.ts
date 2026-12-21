/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-link verification of the Managed trajectory data layer: the real
 * JavaManagedAgentClient and provider over real loopback HTTP against a
 * contract-faithful server (payloads shaped by the public OpenAPI contract,
 * SSE framing the real client decodes), through the adapter, the real SDK
 * reducer and trajectory projections, and the real live store. No mocks in
 * the chain. The Java control plane itself is unchanged; its behavior is
 * CI-owned (SDK Java tiers).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { buildTrajectory } from '../../trajectory/buildTrajectory';
import { projectTrajectoryWindow } from '../../trajectory/projectTrajectoryWindow';
import { createTrajectoryPageLoader } from '../../trajectory/transcriptPageLoader';
import { createTrajectoryLiveStore } from '../../trajectory/trajectory-live-store';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import {
  createManagedTrajectoryLiveFeed,
  createManagedTrajectoryTranscriptClient,
  managedTrajectoryCapabilities,
  readManagedTrajectoryBootstrap,
} from './managed-trajectory';

const SESS = '11111111-1111-4111-8111-111111111111';
const RESYNC_SESS = '22222222-2222-4222-8222-222222222222';
const RECONCILE_SESS = '33333333-3333-4333-8333-333333333333';
const ATTACH_SESS = '44444444-4444-4444-8444-444444444444';
const PREFIX = '/api/agent/web-shell/v1';
const TENANT = 'tenant-1';
const REQUEST = { clientId: 'real-link-client' };

const item = (over: Record<string, unknown>) => ({
  sessionId: SESS,
  status: 'completed',
  content: [],
  attributes: {},
  createdAt: 1_000,
  updatedAt: 1_000,
  ...over,
});

const userItem = (turnId: string, seq: number, text: string) =>
  item({
    itemId: `umsg_${seq}`,
    turnId,
    type: 'message',
    role: 'user',
    content: [
      {
        partId: `p${seq}`,
        type: 'input_text',
        text,
        firstSequence: seq,
        lastSequence: seq,
      },
    ],
    firstSequence: seq,
    lastSequence: seq,
  });

const assistantItem = (turnId: string, seq: number, text: string) =>
  item({
    itemId: `item_${turnId}_assistant`,
    turnId,
    type: 'message',
    role: 'assistant',
    content: [
      {
        partId: `part_${turnId}_output_text`,
        type: 'output_text',
        text,
        firstSequence: seq,
        lastSequence: seq,
      },
    ],
    firstSequence: seq,
    lastSequence: seq,
    createdAt: 1_001,
    updatedAt: 1_001,
  });

const toolItem = item({
  itemId: 'item_tool_1',
  turnId: 'turn-1',
  type: 'tool_call',
  attributes: {
    callId: 'call-1',
    name: 'read_file',
    title: 'Read file',
    status: 'completed',
  },
  firstSequence: 6,
  lastSequence: 8,
  createdAt: 1_002,
  updatedAt: 1_003,
});

const turnCompleted = {
  schemaVersion: 1,
  projectionVersion: 1,
  sequence: 9,
  eventId: 'evt-9',
  sessionId: SESS,
  turnId: 'turn-1',
  type: 'turn.completed',
  createdAt: 1_004,
  data: { stopReason: 'end_turn' },
  terminal: true,
};

const latestPage = {
  items: [
    userItem('turn-1', 3, 'hello'),
    assistantItem('turn-1', 5, 'answer'),
    toolItem,
  ],
  events: [turnCompleted],
  coveredSequence: 9,
  lastSequence: 9,
  hasMore: true,
  olderCursor: 'older-page',
};

const olderPage = {
  items: [
    userItem('turn-0', 1, 'earlier question'),
    assistantItem('turn-0', 2, 'earlier answer'),
  ],
  events: [],
  coveredSequence: 9,
  lastSequence: 9,
  hasMore: false,
  olderCursor: null,
};

// An attachment-only prompt: materializeInput creates no input_text part for
// image/resource blocks and stores the raw normalized input as
// attributes.inputAttachments, which projectJavaAgentItem hands over verbatim.
const attachPage = {
  items: [
    item({
      itemId: 'umsg_20',
      turnId: 'turn-20',
      type: 'message',
      role: 'user',
      content: [],
      attributes: {
        inputAttachments: [
          { type: 'image', data: 'aGk=', mimeType: 'image/png' },
          {
            type: 'resource',
            resource: {
              uri: 'managed-input:///notes.md',
              mimeType: 'text/markdown',
              text: 'file body',
            },
          },
        ],
      },
      firstSequence: 20,
      lastSequence: 20,
    }),
    assistantItem('turn-20', 22, 'attachment answer'),
  ],
  events: [],
  coveredSequence: 22,
  lastSequence: 22,
  hasMore: false,
  olderCursor: null,
};

const invocation = (callId: string, durationMs: string) => ({
  invocationId: `inv-${callId}`,
  assistantMessageId: 'msg-1',
  ordinal: 0,
  toolName: callId === 'call-1' ? 'read_file' : 'grep',
  functionCallId: callId,
  providerCallId: null,
  executionCallId: `exec-${callId}`,
  taskId: null,
  toolKind: 'builtin',
  serverId: null,
  admission: 'allowed',
  execution: 'success',
  delivery: 'complete',
  capture: 'complete',
  file: null,
  skill: null,
  requestSequence: '6',
  requestedAt: 1_002,
  measurements: {
    sourceSequence: '8',
    availability: 'available',
    executionDurationMs: durationMs,
    file: null,
  },
});

const activityPage = {
  schemaVersion: 1,
  sessionId: SESS,
  scope: 'self',
  readRevision: '7',
  coverageStartSequence: '1',
  coveredThroughSequence: '9',
  startedAt: 500,
  availability: 'available',
  coverageReasons: [],
  kind: 'tools',
  items: [invocation('call-1', '1234'), invocation('call-2', '77')],
  hasMore: false,
  nextCursor: null,
};

const liveEvent = (sequence: number, status: string) => ({
  schemaVersion: 1,
  projectionVersion: 1,
  sequence,
  eventId: `evt-${sequence}`,
  sessionId: SESS,
  turnId: 'turn-2',
  itemId: 'item_tool_2',
  type: 'item.tool_call.updated',
  createdAt: 2_000 + sequence,
  data: {
    kind: 'tool_call_update',
    callId: 'call-2',
    name: 'grep',
    title: 'Grep',
    status,
  },
  terminal: false,
});

const sseFrame = (event: Record<string, unknown>, sequence?: number) =>
  `${sequence !== undefined ? `id: ${sequence}\n` : ''}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

describe('managed trajectory real link', () => {
  let server: Server;
  let baseUrl: string;
  let unauthorized = 0;
  const counts: Record<string, number> = {};

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = req.url ?? '';
      counts[url] = (counts[url] ?? 0) + 1;
      if (req.headers['x-tenant'] !== TENANT) {
        unauthorized += 1;
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'unauthorized', message: 'missing tenant' },
          }),
        );
        return;
      }
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        const json = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (url === `${PREFIX}/transcript/query`) {
          // The real route's @Valid @Min(1) @Max(100) rejects out-of-range
          // limits before the service sees them (ApiExceptionHandler →
          // 400 invalid_request); mirror that, not the internal check.
          if (
            typeof parsed.limit === 'number' &&
            (parsed.limit < 1 || parsed.limit > 100)
          ) {
            json(400, {
              error: {
                code: 'invalid_request',
                message: 'The request body is invalid.',
              },
            });
            return;
          }
          if (parsed.cursor === 'stale-cursor') {
            json(400, {
              error: {
                code: 'invalid_message_cursor',
                message: 'cursor expired',
              },
            });
            return;
          }
          if (parsed.sessionId === ATTACH_SESS) {
            json(200, attachPage);
            return;
          }
          json(200, parsed.cursor === 'older-page' ? olderPage : latestPage);
          return;
        }
        if (url === `${PREFIX}/session-activity/query`) {
          json(200, activityPage);
          return;
        }
        if (url === `${PREFIX}/events/stream`) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          });
          if (parsed.sessionId === RESYNC_SESS) {
            res.write(
              sseFrame({
                type: 'agent.session.resync_required',
                sessionId: RESYNC_SESS,
                replayFloorSequence: 5,
                snapshotThroughSequence: 9,
                action: 'reload_snapshot',
              }),
            );
            res.end();
            return;
          }
          if (parsed.sessionId === RECONCILE_SESS) {
            res.write(
              sseFrame(
                {
                  schemaVersion: 1,
                  projectionVersion: 1,
                  sequence: 4,
                  eventId: 'evt-reconcile',
                  sessionId: RECONCILE_SESS,
                  turnId: 'turn-r',
                  type: 'stream.reconciled',
                  createdAt: 3_000,
                  data: {},
                  terminal: false,
                },
                4,
              ),
            );
            res.end();
            return;
          }
          res.write(sseFrame(liveEvent(10, 'in_progress'), 10));
          setTimeout(
            () => res.write(sseFrame(liveEvent(11, 'completed'), 11)),
            20,
          );
          setTimeout(() => {
            res.write(
              sseFrame(
                {
                  ...turnCompleted,
                  sequence: 12,
                  eventId: 'evt-12',
                  turnId: 'turn-2',
                  createdAt: 2_012,
                },
                12,
              ),
            );
            res.end();
          }, 40);
          return;
        }
        json(404, { error: { code: 'not_found', message: url } });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });

  const provider = () =>
    createJavaManagedAgentProvider({
      baseUrl,
      getHeaders: () => ({ 'x-tenant': TENANT }),
    });

  it('pages history through the real reducer with measured tool timing and no request rows', async () => {
    const client = createManagedTrajectoryTranscriptClient(provider(), REQUEST);
    const bootstrap = await readManagedTrajectoryBootstrap(
      provider(),
      SESS,
      REQUEST,
    );
    expect(bootstrap.lastEventId).toBe(9);
    const loader = createTrajectoryPageLoader(client, SESS, 'rig-scope');
    const latest = await loader({ limit: 250 }); // adapter clamps to 100
    const trajectory = buildTrajectory(projectTrajectoryWindow(latest.events));
    expect(trajectory.rows.map((row) => row.kind)).toEqual([
      'user',
      'message',
      'tool',
    ]);
    const tool = trajectory.rows.find((row) => row.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.block.toolCallId).toBe('call-1');
    expect(tool?.kind === 'tool' && tool.timing?.durationMs).toBe(1234);
    expect(tool?.kind === 'tool' && tool.toolStatus).toBe('success');
    expect(tool?.kind === 'tool' && tool.timing?.startedAt).toBe(1002);
    expect(trajectory.rows.some((row) => row.kind === 'request')).toBe(false);
    expect(latest.hasMore).toBe(true);
    const older = await loader({ limit: 100, cursor: latest.nextCursor! });
    const olderTrajectory = buildTrajectory(
      projectTrajectoryWindow(older.events),
    );
    expect(olderTrajectory.rows.map((row) => row.kind)).toEqual([
      'user',
      'message',
    ]);
    expect(older.hasMore).toBe(false);
    // Item-derived record/segment identity keeps the latest rows' keys stable
    // when the older page is prepended (selection/collapse survive paging).
    const combinedKeys = buildTrajectory(
      projectTrajectoryWindow([...older.events, ...latest.events]),
    ).rows.map((row) => row.key);
    expect(combinedKeys.slice(-trajectory.rows.length)).toEqual(
      trajectory.rows.map((row) => row.key),
    );
  }, 10_000);

  it('keeps reads legal under the server page cap', async () => {
    await expect(
      provider().getTranscript(SESS, { ...REQUEST, limit: 250 }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  }, 5_000);

  it('settles live tool overlays from one activity read through the real store', async () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    const bootstrap = await readManagedTrajectoryBootstrap(
      provider(),
      SESS,
      REQUEST,
    );
    store.begin(owner, {
      sessionId: SESS,
      scope: 'rig-scope',
      epoch: 'rig-epoch',
      lastEventId: bootstrap.lastEventId,
      events: bootstrap.page.events,
      incomplete: false,
    });
    let settled = 0;
    let sawRunning = false;
    const feed = createManagedTrajectoryLiveFeed(provider(), SESS, {
      request: REQUEST,
      lastEventId: bootstrap.lastEventId,
      onTurnSettled: () => (settled += 1),
    });
    for await (const frame of feed) {
      store.ingest(owner, frame as DaemonEvent, 'rig-epoch');
      const entry = store
        .getSnapshot()
        .tools.entries.get(JSON.stringify([SESS, null, 'call-2']));
      if (entry?.status === 'running') sawRunning = true;
    }
    const snapshot = store.getSnapshot();
    expect(snapshot.status).toBe('live');
    expect(sawRunning).toBe(true);
    expect(settled).toBe(1);
    const entry = snapshot.tools.entries.get(
      JSON.stringify([SESS, null, 'call-2']),
    );
    expect(entry?.status).toBe('success');
    expect(
      entry?.event.phase === 'ended' &&
        entry.event.executionStatus !== 'not_started' &&
        entry.event.executionDurationMs,
    ).toBe(77);
    expect(snapshot.requests.entries.size).toBe(0);
  }, 10_000);

  it('opens the turn for an attachment-only prompt through the real projector', async () => {
    const client = createManagedTrajectoryTranscriptClient(
      provider(),
      REQUEST,
      { toolTiming: false },
    );
    const page = await client.getSessionTranscriptPage(ATTACH_SESS, {
      limit: 100,
    });
    const trajectory = buildTrajectory(projectTrajectoryWindow(page.events));
    expect(trajectory.rows.map((row) => row.kind)).toEqual(['user', 'message']);
    const user = trajectory.rows[0];
    expect(user?.kind === 'user' && user.block.text).toBe(
      '[image]\n[file: notes.md]',
    );
    expect(trajectory.turns).toHaveLength(1);
    expect(trajectory.rows[1]?.turnIndex).toBe(user?.turnIndex);
  }, 5_000);

  it('invalidates the store on a resync frame', async () => {
    const feed = createManagedTrajectoryLiveFeed(provider(), RESYNC_SESS, {
      request: REQUEST,
    });
    const frames: DaemonEvent[] = [];
    for await (const frame of feed) frames.push(frame);
    expect(frames.at(-1)?.type).toBe('state_resync_required');
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, {
      sessionId: RESYNC_SESS,
      scope: 'rig-scope',
      epoch: 'rig-epoch',
      events: [],
      incomplete: false,
    });
    for (const frame of frames) store.ingest(owner, frame, 'rig-epoch');
    expect(store.getSnapshot().status).toBe('stale');
  }, 5_000);

  it('forces a reload when recovery retracts deltas (stream.reconciled)', async () => {
    const feed = createManagedTrajectoryLiveFeed(provider(), RECONCILE_SESS, {
      request: REQUEST,
    });
    const frames: DaemonEvent[] = [];
    for await (const frame of feed) frames.push(frame);
    const last = frames.at(-1);
    expect(last?.type).toBe('state_resync_required');
    expect((last?.data as { reason?: string })?.reason).toBe('stream_gap');
  }, 5_000);

  it('maps an expired cursor onto the window failure code', async () => {
    const client = createManagedTrajectoryTranscriptClient(provider(), REQUEST);
    await expect(
      client.getSessionTranscriptPage(SESS, {
        limit: 100,
        cursor: 'stale-cursor',
      }),
    ).rejects.toMatchObject({
      body: { code: 'invalid_transcript_cursor' },
    });
  }, 5_000);

  it('carries the tenant header on every read', async () => {
    expect(
      managedTrajectoryCapabilities(provider(), {
        capabilities: { canSend: true, canCancel: true, diagnostics: true },
      }),
    ).toEqual({
      history: true,
      live: true,
      toolTiming: true,
      modelStats: true,
      modelAttempts: false,
    });
    expect(
      managedTrajectoryCapabilities(provider(), {
        capabilities: {
          canSend: true,
          canCancel: true,
          diagnostics: true,
          modelAttempts: true,
        },
      }),
    ).toEqual({
      history: true,
      live: true,
      toolTiming: true,
      modelStats: true,
      modelAttempts: true,
    });
    expect(unauthorized).toBe(0);
    expect(Object.keys(counts).every((url) => url.startsWith(PREFIX))).toBe(
      true,
    );
  }, 5_000);
});
