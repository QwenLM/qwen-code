/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  enableManagedSessionDiagnostics,
  getManagedSessionDiagnostics,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-diagnostics.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  ManagedSessionStoreHttpError,
  type ManagedEventIngestRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HostedTextDeltaStream } from '../hosted-text-deltas.js';
import { registerHostedEventPushRoute } from './event-ingest.js';
import { registerHostedObservationRoutes } from './observation-routes.js';
import type { HostedSession } from './session-state.js';

const sessionId = '22222222-2222-4222-8222-222222222222';
const promptId = '33333333-3333-4333-8333-333333333333';
const messageId = '44444444-4444-4444-8444-444444444444';
const client = { 'X-Qwen-Client-Id': 'client' };
let root: string;
const opened: ManagedSession[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'hosted-observation-'));
});

afterEach(async () => {
  for (const managed of opened.splice(0)) {
    if (!managed.authority.writerSealed) await managed.close();
  }
  await rm(root, { recursive: true, force: true });
});

async function open(tenantId: string, workerId = 'original') {
  const runtimeBaseDir = path.join(root, tenantId);
  const sessionKey = { tenantId, workspaceId: 'workspace', sessionId };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const managed = await openManagedSession({
    sessionId,
    sessionKey,
    workerId,
    runtimeBaseDir,
    resourceStore: resources,
    cwd: runtimeBaseDir,
    transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
    version: 'test',
    activationLeaseDurationMs: 60_000,
    ...(workerId === 'original' && {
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

async function commitAnswer(managed: ManagedSession, text: string) {
  await managed.sink.write({
    uuid: messageId,
    parentUuid: null,
    sessionId,
    timestamp: new Date().toISOString(),
    cwd: root,
    version: 'test',
    type: 'assistant',
    daemonPromptId: promptId,
    message: { role: 'model', parts: [{ text }] },
  });
  return managed.authority.lastEventOfKind('message.committed')!.sequence;
}

function routes(managed: ManagedSession) {
  const app = express();
  app.use(express.json());
  const ingestEvents = vi.fn(async (batch: ManagedEventIngestRequest) => ({
    cursor: batch.throughSequence,
    leaseRenewAfterMillis: 60_000,
    terminal: true,
  }));
  const session = {
    managed,
    clientId: 'client',
    streams: new Set(),
    stores: { ingestEvents },
  } as unknown as HostedSession;
  const sessions = new Map([[sessionId, session]]);
  registerHostedObservationRoutes({
    app,
    sessions,
    epoch: 'epoch',
    options: undefined,
    cleanupOriginalRecovery: vi.fn(),
  });
  registerHostedEventPushRoute(app, sessions, 'epoch');
  const http = request(app);
  const page = async (cursor: number, limit = 256) => {
    const response = await http
      .get(`/session/${sessionId}/transcript`)
      .set(client)
      .query({ cursor, limit })
      .expect(200);
    return response.body.events as unknown[];
  };
  return { app, http, page, ingestEvents };
}

async function firstFrame(server: Server, cursor: number) {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(
    `http://127.0.0.1:${port}/session/${sessionId}/events`,
    {
      headers: { ...client, 'Last-Event-ID': String(cursor) },
      signal: AbortSignal.timeout(5000),
    },
  );
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let frames = '';
  try {
    while (!frames.includes('\n\n')) {
      const { done, value } = await reader.read();
      if (done) throw new Error('event stream ended before the first frame');
      frames += decoder.decode(value, { stream: true });
    }
    return frames.slice(0, frames.indexOf('\n\n'));
  } finally {
    await reader.cancel();
  }
}

const chunk = (text: string) => ({
  type: 'session_update',
  promptId,
  data: {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    },
  },
});

it('resumes transcript, SSE and ingest after a previous writer streamed the answer', async () => {
  const original = await open('tenant');
  const stream = new HostedTextDeltaStream(original, promptId);
  stream.bindMessageId(messageId);
  const start = original.authority.committedSequence;
  await stream.delta('hello ');
  await stream.delta('world');
  await stream.flush();
  expect(await routes(original).page(start)).toMatchObject([
    chunk('hello '),
    chunk('world'),
  ]);
  await original.close();

  const replacement = await open('tenant', 'replacement');
  const id = await commitAnswer(replacement, 'hello world');
  const { app, http, page, ingestEvents } = routes(replacement);
  const [record] = await page(id - 1, 1);
  expect(record).toMatchObject({
    id,
    type: 'managed_journal_event',
    promptId,
    data: {
      sessionId,
      record: {
        uuid: messageId,
        message: { parts: [{ text: 'hello world' }] },
      },
    },
  });
  const range = vi.spyOn(replacement.authority, 'eventsInSequenceRange');
  expect(await page(id - 1, 1)).toEqual([record]);
  expect(await page(id)).toEqual([]);
  expect(range).not.toHaveBeenCalled();

  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    expect(await firstFrame(server, id - 1)).toBe(
      `id: ${id}\nevent: managed_journal_event\ndata: ${JSON.stringify(record)}`,
    );
    expect(range).not.toHaveBeenCalled();
  } finally {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  }
  // `record` alone is cursor-only and deferred until a public event or the
  // heartbeat is due; settle the Turn so `/events/push` sends immediately and
  // exercises the `cursor_mismatch` replay from `start + 1`.
  await replacement.sink.write({
    uuid: randomUUID(),
    parentUuid: messageId,
    sessionId,
    timestamp: new Date().toISOString(),
    cwd: root,
    version: 'test',
    type: 'system',
    subtype: 'turn_result',
    systemPayload: {
      promptId,
      state: 'completed',
      stopReason: 'end_turn',
      endedAt: Date.now(),
    },
  });
  ingestEvents.mockRejectedValueOnce(
    new ManagedSessionStoreHttpError(
      409,
      'managed_event_ingest_cursor_mismatch',
      'resume after the first delta',
      undefined,
      { cursor: start + 1 },
    ),
  );
  await http
    .post(`/session/${sessionId}/events/push`)
    .set(client)
    .send({
      turnId: 'turn',
      promptId,
      eventEpoch: 'epoch',
      afterSequence: id - 1,
    })
    .expect(202);
  await vi.waitFor(() => expect(ingestEvents).toHaveBeenCalledTimes(2));
  expect(ingestEvents.mock.calls[0]![0].events).toHaveLength(2);
  expect(ingestEvents.mock.calls[0]![0].events[0]).toEqual(record);
  expect(ingestEvents.mock.calls[0]![0].events[1]).toMatchObject({
    type: 'turn_complete',
    promptId,
  });
  const replay = ingestEvents.mock.calls[1]![0];
  expect(replay.afterSequence).toBe(start + 1);
  expect(replay.events[0]).toMatchObject(chunk('world'));
  expect(replay.events.at(-2)).toEqual(record);
  expect(replay.events.at(-1)).toMatchObject({
    type: 'turn_complete',
    promptId,
  });
  expect(range).not.toHaveBeenCalled();
  // The index must remember the first delta, not the latest: a continuation
  // after the first chunk still proves the message streamed before a commit.
  const handoffId = randomUUID();
  const handoff = new HostedTextDeltaStream(replacement, promptId);
  handoff.bindMessageId(handoffId);
  await handoff.delta('first');
  await handoff.delta('second');
  await handoff.flush();
  expect(
    replacement.authority.hasMessageDeltaBefore(
      handoffId,
      replacement.authority.committedSequence,
    ),
  ).toBe(true);
});

it('projects a commit even if another tenant or a later event streamed the same message ID', async () => {
  const first = await open('tenant-a');
  const foreign = new HostedTextDeltaStream(first, promptId);
  foreign.bindMessageId(messageId);
  await foreign.delta('foreign');

  const second = await open('tenant-b');
  const id = await commitAnswer(second, 'entire answer');
  const { page } = routes(second);
  expect(await page(id - 1)).toMatchObject([chunk('entire answer')]);

  const later = new HostedTextDeltaStream(second, promptId);
  later.bindMessageId(messageId);
  await later.delta('later');
  expect(await page(id - 1)).toMatchObject([
    chunk('entire answer'),
    chunk('later'),
  ]);
});

it.each([
  ['completed', 'turn_complete'],
  ['error', 'turn_error'],
])(
  'reports the usage of a Turn that ended as %s, and ends it without when unreadable',
  async (state, type) => {
    const managed = await open(`usage-${state}`);
    await enableManagedSessionDiagnostics(managed);
    const usage = { inputTokens: 300, outputTokens: 30, cachedReadTokens: 140 };
    vi.spyOn(
      getManagedSessionDiagnostics(managed.authority)!,
      'turnUsage',
    ).mockReturnValue(usage);
    await managed.sink.write({
      uuid: messageId,
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      cwd: root,
      version: 'test',
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId,
        state,
        stopReason: 'end_turn',
        endedAt: Date.now(),
      },
    } as Parameters<typeof managed.sink.write>[0]);
    const settled = managed.authority.lastEventOfKind('turn.settled')!.sequence;
    const { page } = routes(managed);
    const [reported] = await page(settled - 1);
    expect(reported).toMatchObject({ type, promptId, data: { usage } });

    vi.spyOn(managed.resources, 'read').mockRejectedValue(new Error('gone'));
    const [unreadable] = await page(settled - 1);
    expect(unreadable).toMatchObject({ type, promptId });
    expect(unreadable).not.toHaveProperty('data.usage');
  },
);

it('propagates default_cap and toolCallSummary on Hosted loop_detected turn_error events', async () => {
  const managed = await open('loop-summary');
  const summary =
    'read_file ×759, grep_search ×217, 0 writes, repeated read: autofix-pr.ts ×161';
  await managed.sink.write({
    uuid: messageId,
    parentUuid: null,
    sessionId,
    timestamp: new Date().toISOString(),
    cwd: root,
    version: 'test',
    type: 'system',
    subtype: 'turn_result',
    systemPayload: {
      promptId,
      state: 'error',
      stopReason: 'loop_detected',
      endedAt: Date.now(),
      loopStop: {
        loopType: 'turn_tool_call_cap',
        loopReason: 'default_cap',
        toolCallCount: 1001,
        toolCallLimit: 1000,
        toolCallSummary: summary,
      },
      error: {
        code: 'loop_detected',
        message: `The turn reached the default per-turn safety limit (1000 tool calls). Tool calls: ${summary}.`,
      },
    },
  } as Parameters<typeof managed.sink.write>[0]);
  const settled = managed.authority.lastEventOfKind('turn.settled')!.sequence;
  const { page } = routes(managed);
  const [reported] = await page(settled - 1);
  expect(reported).toMatchObject({
    type: 'turn_error',
    promptId,
    data: {
      code: 'loop_detected',
      errorKind: 'loop_detected',
      loopType: 'turn_tool_call_cap',
      loopReason: 'default_cap',
      toolCallCount: 1001,
      toolCallLimit: 1000,
      toolCallSummary: summary,
    },
  });
});
