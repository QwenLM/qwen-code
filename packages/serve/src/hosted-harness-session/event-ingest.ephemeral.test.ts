/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ManagedSessionStoreHttpError,
  type ManagedEventIngestReceipt,
  type ManagedEventIngestRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EPHEMERAL_DELTA_BUFFER_MAX_BYTES,
  ensureHostedPromptDeltaBuffer,
} from '../hosted-ephemeral-deltas.js';
import { HostedTextDeltaStream } from '../hosted-text-deltas.js';
import {
  registerHostedEventPushRoute,
  startHostedEventIngest,
} from './event-ingest.js';
import { registerHostedObservationRoutes } from './observation-routes.js';
import type { HostedSession } from './session-state.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '11111111-1111-4111-8111-111111111111';
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444';

function ephemeralFixture(
  durableEvents: Array<{
    sequence: number;
    kind: string;
    payload: Record<string, unknown>;
  }>,
  replies: Array<
    (req: ManagedEventIngestRequest) => Promise<ManagedEventIngestReceipt>
  > = [],
) {
  const requests: ManagedEventIngestRequest[] = [];
  const ingestEvents = vi.fn(async (req: ManagedEventIngestRequest) => {
    requests.push(req);
    const next = replies.shift();
    if (next) return next(req);
    const highestDelta = (req.events as Array<{ deltaSeq?: number }>).reduce(
      (max, event) =>
        typeof event.deltaSeq === 'number' && event.deltaSeq > max
          ? event.deltaSeq
          : max,
      0,
    );
    const terminal = (req.events as Array<{ type?: string }>).some(
      (event) => event.type === 'turn_complete' || event.type === 'turn_error',
    );
    return {
      cursor: req.throughSequence,
      ...(highestDelta > 0 ? { deltaCursor: highestDelta } : {}),
      leaseRenewAfterMillis: 60_000,
      terminal,
    };
  });

  const session = {
    streams: new Set<() => void>(),
    ephemeralDeltas: new Map(),
    blocked: false,
    active: { promptId: PROMPT_ID },
    stores: {
      ingestEvents,
      supportsEphemeralTextDeltas: () => true,
    },
    managed: {
      authority: {
        get committedSequence() {
          return durableEvents.at(-1)?.sequence ?? 0;
        },
        sessionHeader: { sessionKey: { sessionId: SESSION_ID } },
        readCommittedEvents: async ({
          afterSequence,
          limit,
        }: {
          afterSequence: number;
          limit: number;
        }) =>
          durableEvents
            .filter((event) => event.sequence > afterSequence)
            .slice(0, limit)
            .map((event) => ({
              v: 1 as const,
              eventId: `evt-${event.sequence}`,
              occurredAt: event.sequence,
              ...event,
            })),
        streamedDeltaMessageIds: () => new Set<string>(),
      },
    },
  } as unknown as HostedSession;

  const buffer = ensureHostedPromptDeltaBuffer(session, PROMPT_ID);
  const start = (afterSequence = 0) =>
    startHostedEventIngest({
      session,
      sessionId: SESSION_ID,
      epoch: 'epoch_1',
      promptId: PROMPT_ID,
      turnId: 'turn_1',
      afterSequence,
      intervalMs: 5,
    });
  return { session, buffer, durableEvents, requests, ingestEvents, start };
}

describe('startHostedEventIngest with ephemeral text deltas', () => {
  it('can report a later busy retry once buffer pressure subsides', async () => {
    const { buffer } = ephemeralFixture([]);
    const seq = await buffer.append(
      1,
      MESSAGE_ID,
      'x'.repeat(EPHEMERAL_DELTA_BUFFER_MAX_BYTES),
    );
    const wake = vi.fn();
    const report = () =>
      buffer.workspaceWait({ callId: 'a', name: 'edit' }, () => 1, wake);
    expect(report()).toBeUndefined();
    expect(wake).not.toHaveBeenCalled();
    buffer.ack(seq, 1);
    report()!();
    expect(wake).toHaveBeenCalledTimes(2);
    expect(buffer.hasStreamedMessage('workspace-mount')).toBe(false);
  });

  it('reserves both mount wait edges against later text appends', async () => {
    const { buffer } = ephemeralFixture([]);
    const call = { callId: 'a', name: 'edit' };
    const edge = Buffer.byteLength(
      JSON.stringify({
        sessionUpdate: 'tool_call_update',
        toolCallId: call.callId,
        name: call.name,
        status: 'pending',
      }),
    );
    await buffer.append(
      1,
      MESSAGE_ID,
      'x'.repeat(EPHEMERAL_DELTA_BUFFER_MAX_BYTES - 2 * edge),
    );
    const finish = buffer.workspaceWait(
      call,
      () => 1,
      () => {},
    );
    expect(finish).toBeDefined();
    let appended = false;
    const overflow = buffer.append(1, 'overflow', 'y'.repeat(edge)).then(() => {
      appended = true;
    });
    await Promise.resolve();
    expect(appended).toBe(false);
    finish!();
    expect(buffer.bufferedBytes).toBe(EPHEMERAL_DELTA_BUFFER_MAX_BYTES);
    buffer.ack(3, 1);
    await overflow;
    expect(appended).toBe(true);
    expect(buffer.bufferedBytes).toBe(edge);
    buffer.close();
  });

  it('clears a persisted mount wait with real in-progress tool progress', async () => {
    const { buffer, requests, start } = ephemeralFixture([]);
    const handle = start();
    try {
      const call = { callId: 'call:1', name: 'task_create' };
      buffer.workspaceWaitResolved(
        call,
        () => 0,
        () => handle.wake(),
      );
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]!.events).toEqual([
        expect.objectContaining({
          deltaSeq: 1,
          type: 'session_update',
          promptId: PROMPT_ID,
          data: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: call.callId,
              name: call.name,
              status: 'in_progress',
            },
          },
        }),
      ]);
    } finally {
      await handle.park();
    }
  });

  it('delivers mount wait edges as updates to the same call without its arguments', async () => {
    const { buffer, requests, start } = ephemeralFixture([]);
    const handle = start();
    try {
      const call = {
        callId: 'call:1',
        name: 'read_file',
        args: { path: 'private' },
      };
      const finish = buffer.workspaceWait(
        call,
        () => 0,
        () => handle.wake(),
      );
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      finish!();
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      for (const [index, status] of ['queued', 'pending'].entries()) {
        expect(requests[index].events).toEqual([
          expect.objectContaining({
            deltaSeq: index + 1,
            type: 'session_update',
            promptId: PROMPT_ID,
            data: {
              sessionId: SESSION_ID,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: call.callId,
                name: call.name,
                status,
              },
            },
          }),
        ]);
      }
    } finally {
      await handle.park();
    }
  });

  it('interleaves anchored ephemeral deltas with durable tool and terminal events in causal order', async () => {
    const durableEvents: Array<{
      sequence: number;
      kind: string;
      payload: Record<string, unknown>;
    }> = [
      {
        sequence: 1,
        kind: 'input.accepted',
        payload: { promptId: PROMPT_ID },
      },
    ];
    const { session, buffer, requests, start } =
      ephemeralFixture(durableEvents);
    const handle = start(1);

    await buffer.append(1, 'msg-round-0', 'thinking ');
    await buffer.append(1, 'msg-round-0', 'before tool');
    durableEvents.push({
      sequence: 2,
      kind: 'tool.started',
      payload: {
        turnId: PROMPT_ID,
        toolCallId: 'call-1',
        toolName: 'read_file',
        title: 'Read file',
      },
    });
    await buffer.append(2, 'msg-round-1', 'answer after tool');
    durableEvents.push({
      sequence: 3,
      kind: 'turn.settled',
      payload: {
        turnId: PROMPT_ID,
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    });
    handle.wake();

    await vi.waitFor(() => {
      const allEvents = requests.flatMap(
        (req) =>
          req.events as Array<{
            id: number;
            type: string;
            deltaSeq?: number;
            messageId?: string;
            data?: Record<string, unknown>;
          }>,
      );
      expect(allEvents.at(-1)?.type).toBe('turn_complete');
    });

    const delivered = requests.flatMap(
      (req) =>
        req.events as Array<{
          id: number;
          type: string;
          deltaSeq?: number;
          messageId?: string;
          data?: { update?: { sessionUpdate?: string } };
        }>,
    );
    expect(
      delivered.map((e) => ({
        id: e.id,
        type: e.type,
        deltaSeq: e.deltaSeq,
        messageId: e.messageId,
        sessionUpdate: e.data?.update?.sessionUpdate,
      })),
    ).toEqual([
      {
        id: 1,
        type: 'session_update',
        deltaSeq: 1,
        messageId: 'msg-round-0',
        sessionUpdate: 'agent_message_chunk',
      },
      {
        id: 1,
        type: 'session_update',
        deltaSeq: 2,
        messageId: 'msg-round-0',
        sessionUpdate: 'agent_message_chunk',
      },
      {
        id: 2,
        type: 'managed_journal_event',
        deltaSeq: undefined,
        messageId: undefined,
        sessionUpdate: undefined,
      },
      {
        id: 2,
        type: 'session_update',
        deltaSeq: 3,
        messageId: 'msg-round-1',
        sessionUpdate: 'agent_message_chunk',
      },
      {
        id: 3,
        type: 'turn_complete',
        deltaSeq: undefined,
        messageId: undefined,
        sessionUpdate: undefined,
      },
    ]);
    expect(session.ephemeralDeltas?.has(PROMPT_ID)).toBe(false);
  });

  it('paginates >64 anchored ephemeral deltas without advancing throughSequence prematurely', async () => {
    const durableEvents: Array<{
      sequence: number;
      kind: string;
      payload: Record<string, unknown>;
    }> = [
      {
        sequence: 1,
        kind: 'input.accepted',
        payload: { promptId: PROMPT_ID },
      },
    ];
    const { session, buffer, requests, start } =
      ephemeralFixture(durableEvents);

    for (let i = 1; i <= 70; i++) {
      await buffer.append(1, 'msg-burst', `c${i}`);
    }
    durableEvents.push({
      sequence: 2,
      kind: 'turn.settled',
      payload: {
        turnId: PROMPT_ID,
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    });

    start(1);
    await vi.waitFor(() => expect(requests).toHaveLength(2));

    expect(requests[0]).toMatchObject({
      afterSequence: 1,
      throughSequence: 1,
    });
    expect(requests[0]!.events).toHaveLength(64);
    expect(
      (requests[0]!.events as Array<{ deltaSeq: number }>).map(
        (e) => e.deltaSeq,
      ),
    ).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));

    expect(requests[1]).toMatchObject({
      afterSequence: 1,
      throughSequence: 2,
    });
    expect(requests[1]!.events).toHaveLength(7);
    expect(
      (requests[1]!.events.slice(0, 6) as Array<{ deltaSeq: number }>).map(
        (e) => e.deltaSeq,
      ),
    ).toEqual([65, 66, 67, 68, 69, 70]);
    expect((requests[1]!.events[6] as { type: string }).type).toBe(
      'turn_complete',
    );
    expect(session.ephemeralDeltas?.has(PROMPT_ID)).toBe(false);
  });

  it('resyncs cursor and deltaCursor on cursor_mismatch and waits for unacknowledged deltas before flush or park', async () => {
    const durableEvents = [
      {
        sequence: 1,
        kind: 'input.accepted',
        payload: { promptId: PROMPT_ID },
      },
    ];
    let rejectFirst = true;
    const { buffer, requests, start } = ephemeralFixture(durableEvents, [
      async () => {
        if (rejectFirst) {
          rejectFirst = false;
          throw new ManagedSessionStoreHttpError(
            409,
            'managed_event_ingest_cursor_mismatch',
            'cursor mismatch',
            undefined,
            { cursor: 1, deltaCursor: 1 },
          );
        }
        return {
          cursor: 1,
          deltaCursor: 2,
          leaseRenewAfterMillis: 60_000,
          terminal: false,
        };
      },
    ]);

    const handle = start(1);
    await handle.pause();
    await buffer.append(1, 'msg-1', 'already-acked');
    await buffer.append(1, 'msg-1', 'remaining');

    await handle.flush();
    expect(requests).toHaveLength(2);
    expect(
      (requests[1]!.events as Array<{ deltaSeq: number }>).map(
        (e) => e.deltaSeq,
      ),
    ).toEqual([2]);

    await handle.park();
    expect(requests.at(-1)).toMatchObject({
      afterSequence: 1,
      throughSequence: 1,
      end: 'parked',
    });
  });

  it('drains >64 KiB streams via ingest ack() so backpressured appends complete without stalling', async () => {
    const durableEvents: Array<{
      sequence: number;
      kind: string;
      payload: Record<string, unknown>;
    }> = [
      {
        sequence: 1,
        kind: 'input.accepted',
        payload: { promptId: PROMPT_ID },
      },
    ];
    const { buffer, requests, start } = ephemeralFixture(durableEvents);
    const handle = start(1);

    const chunkSize = 3072;
    const chunkCount =
      Math.ceil(EPHEMERAL_DELTA_BUFFER_MAX_BYTES / chunkSize) + 8;
    const expectedText = Array.from({ length: chunkCount }, (_, i) =>
      String(i % 10).repeat(chunkSize),
    );
    for (const chunk of expectedText) {
      await buffer.append(1, 'msg-long-stream', chunk);
      handle.wake();
    }

    await vi.waitFor(() => expect(buffer.bufferedBytes).toBe(0));
    expect(buffer.isAbandoned).toBe(false);

    durableEvents.push({
      sequence: 2,
      kind: 'turn.settled',
      payload: {
        turnId: PROMPT_ID,
        outcome: 'completed',
        stopReason: 'end_turn',
      },
    });
    handle.wake();
    await vi.waitFor(() => {
      const types = requests.flatMap((req) =>
        (req.events as Array<{ type?: string }>).map((e) => e.type),
      );
      expect(types).toContain('turn_complete');
    });

    const deliveredText = requests
      .flatMap(
        (req) =>
          req.events as Array<{
            deltaSeq?: number;
            data?: { update?: { content?: { text?: string } } };
          }>,
      )
      .filter((event) => typeof event.deltaSeq === 'number')
      .map((event) => event.data?.update?.content?.text ?? '')
      .join('');
    expect(deliveredText).toBe(expectedText.join(''));
  });

  it('abandons the delta buffer on fatal non-retryable ingest error so a parked producer never hangs', async () => {
    const durableEvents = [
      {
        sequence: 1,
        kind: 'input.accepted',
        payload: { promptId: PROMPT_ID },
      },
    ];
    const { buffer, start } = ephemeralFixture(durableEvents, [
      async () => {
        throw new ManagedSessionStoreHttpError(
          400,
          'invalid_request',
          'bad envelope',
        );
      },
    ]);

    // Fill buffer to 64 KiB cap and park a second append before ingest fails fatally.
    await buffer.append(
      1,
      'msg-fatal',
      'x'.repeat(EPHEMERAL_DELTA_BUFFER_MAX_BYTES),
    );
    expect(buffer.hasStreamedMessage('msg-fatal')).toBe(true);
    let parkedSettled = false;
    const parked = buffer.append(1, 'msg-fatal', 'blocked-tail').then((seq) => {
      parkedSettled = true;
      return seq;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(parkedSettled).toBe(false);

    start(1);
    expect(await parked).toBe(0);
    expect(buffer.isAbandoned).toBe(true);
    expect(buffer.bufferedBytes).toBe(0);
    expect(buffer.hasStreamedMessage('msg-fatal')).toBe(false);
  });
});

describe('observation-routes crash-tail reconciliation metadata', () => {
  let root: string;
  const opened: ManagedSession[] = [];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hosted-obs-ephemeral-'));
  });

  afterEach(async () => {
    for (const managed of opened.splice(0)) {
      if (!managed.authority.writerSealed) await managed.close();
    }
    await rm(root, { recursive: true, force: true });
  });

  async function open(workerId: string, createNew: boolean) {
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const managed = await openManagedSession({
      sessionId: SESSION_ID,
      sessionKey,
      workerId,
      runtimeBaseDir: root,
      resourceStore: resources,
      cwd: root,
      transcriptPath: path.join(root, 'session.jsonl'),
      version: 'test',
      activationLeaseDurationMs: 60_000,
      ...(createNew && {
        create: {
          definitionRef: await resources.publish(
            'managed-definition',
            Buffer.from('{}'),
          ),
          rootSnapshotRef: await resources.publish(
            'managed-root',
            Buffer.from('{}'),
          ),
          createdBy: 'test',
        },
      }),
    });
    opened.push(managed);
    return managed;
  }

  it('omits _meta.reconcileAssistantText on live ephemeral streaming and attaches it on cross-process recovery or unstreamed commits', async () => {
    const live = await open('live-writer', true);
    const liveApp = express();
    liveApp.use(express.json());
    const liveIngest = vi.fn(async (batch: ManagedEventIngestRequest) => ({
      cursor: batch.throughSequence,
      leaseRenewAfterMillis: 60_000,
      terminal: false,
    }));
    const liveSession = {
      managed: live,
      clientId: 'client',
      streams: new Set(),
      ephemeralDeltas: new Map(),
      stores: {
        ingestEvents: liveIngest,
        supportsEphemeralTextDeltas: () => true,
      },
    } as unknown as HostedSession;
    const buffer = ensureHostedPromptDeltaBuffer(liveSession, PROMPT_ID);
    const stream = new HostedTextDeltaStream(
      live,
      PROMPT_ID,
      undefined,
      buffer,
    );
    stream.bindMessageId(MESSAGE_ID);
    await stream.delta('Hello ');
    await stream.delta('live');
    await stream.flush();

    const startSeq = live.authority.committedSequence;
    await live.sink.write({
      uuid: MESSAGE_ID,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      cwd: root,
      version: 'test',
      type: 'assistant',
      daemonPromptId: PROMPT_ID,
      message: { role: 'model', parts: [{ text: 'Hello live' }] },
    });
    const commitSeq =
      live.authority.lastEventOfKind('message.committed')!.sequence;

    const sessions = new Map([[SESSION_ID, liveSession]]);
    registerHostedObservationRoutes({
      app: liveApp,
      sessions,
      epoch: 'epoch',
      options: undefined,
      cleanupOriginalRecovery: vi.fn(),
    });
    registerHostedEventPushRoute(liveApp, sessions, 'epoch');

    // Direct /transcript page (non-ingest) still projects full text cleanly without _meta,
    // while live /events/push omits duplicate agent_message_chunk and omits _meta.reconcileAssistantText.
    const livePage = await request(liveApp)
      .get(`/session/${SESSION_ID}/transcript`)
      .set('X-Qwen-Client-Id', 'client')
      .query({ cursor: startSeq, limit: 10 })
      .expect(200);
    expect(livePage.body.events).toHaveLength(1);
    expect(livePage.body.events[0]).toMatchObject({
      id: commitSeq,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Hello live' },
        },
      },
    });
    expect(livePage.body.events[0]._meta).toBeUndefined();

    await request(liveApp)
      .post(`/session/${SESSION_ID}/events/push`)
      .set('X-Qwen-Client-Id', 'client')
      .send({
        turnId: 'turn-live',
        promptId: PROMPT_ID,
        eventEpoch: 'epoch',
        afterSequence: startSeq,
      })
      .expect(202);
    await vi.waitFor(() => expect(liveIngest).toHaveBeenCalledTimes(1));
    const livePushed = liveIngest.mock.calls[0]![0].events as Array<{
      id: number;
      type: string;
      deltaSeq?: number;
      _meta?: unknown;
    }>;
    const liveCommitEnv = livePushed.find(
      (event) => event.type === 'managed_journal_event',
    );
    expect(liveCommitEnv).toMatchObject({
      id: commitSeq,
      type: 'managed_journal_event',
    });
    expect(liveCommitEnv?._meta).toBeUndefined();
    liveSession.eventIngests?.get(PROMPT_ID)?.stop();

    await live.close();

    // Cross-process recovery writer: no in-memory streamedMessages and no journal message.delta,
    // so /events/push attaches _meta.reconcileAssistantText for Java crash-tail repair.
    const replacement = await open('replacement-writer', false);
    const recoveryApp = express();
    recoveryApp.use(express.json());
    const recoveryIngest = vi.fn(async (batch: ManagedEventIngestRequest) => ({
      cursor: batch.throughSequence,
      leaseRenewAfterMillis: 60_000,
      terminal: true,
    }));
    const recoverySession = {
      managed: replacement,
      clientId: 'client',
      streams: new Set(),
      ephemeralDeltas: new Map(),
      stores: {
        ingestEvents: recoveryIngest,
        supportsEphemeralTextDeltas: () => true,
      },
    } as unknown as HostedSession;
    const recoverySessions = new Map([[SESSION_ID, recoverySession]]);
    registerHostedObservationRoutes({
      app: recoveryApp,
      sessions: recoverySessions,
      epoch: 'epoch-2',
      options: undefined,
      cleanupOriginalRecovery: vi.fn(),
    });
    registerHostedEventPushRoute(recoveryApp, recoverySessions, 'epoch-2');

    await request(recoveryApp)
      .post(`/session/${SESSION_ID}/events/push`)
      .set('X-Qwen-Client-Id', 'client')
      .send({
        turnId: 'turn-1',
        promptId: PROMPT_ID,
        eventEpoch: 'epoch-2',
        afterSequence: commitSeq - 1,
      })
      .expect(202);
    await vi.waitFor(() => expect(recoveryIngest).toHaveBeenCalledTimes(1));
    const pushedEvents = recoveryIngest.mock.calls[0]![0].events as Array<{
      type: string;
      _meta?: Record<string, unknown>;
    }>;
    const journalEnvelope = pushedEvents.find(
      (event) => event.type === 'managed_journal_event',
    );
    expect(journalEnvelope?._meta).toEqual({
      reconcileAssistantText: {
        messageId: MESSAGE_ID,
        text: 'Hello live',
      },
    });
  });
});
