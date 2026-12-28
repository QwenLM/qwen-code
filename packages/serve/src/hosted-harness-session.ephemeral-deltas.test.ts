/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import { capturedWakeSession } from './hosted-harness-session-wake.test-helper.js';
import { createHash } from 'node:crypto';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('Hosted Harness session ephemeral text deltas end-to-end', () => {
  useHostedTextSession();

  afterEach(() => {
    state.ephemeralTextDeltas = false;
  });

  it('streams assistant text chunks over event ingest with zero message.delta journal commits when negotiated', async () => {
    state.ephemeralTextDeltas = true;
    state.model.mockImplementationOnce(async ({ textDeltas }) => {
      await textDeltas?.delta('First chunk, ');
      await textDeltas?.delta('second chunk!');
      return {
        text: 'First chunk, second chunk!',
        model: 'test-model',
      };
    });

    const server = await app();
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    const clientId = created.body.clientId as string;

    const prompt = [{ type: 'text', text: 'stream ephemerally' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        eventDelivery: { mode: 'ingest', turnId: 'turn_ephemeral_1' },
      })
      .expect(202);

    await vi.waitFor(
      () => {
        const allEvents = state.ingestRequests.flatMap(
          (req) => (req['events'] as Array<{ type?: string }>) ?? [],
        );
        expect(allEvents.some((e) => e.type === 'turn_complete')).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );

    const managed = capturedWakeSession().managed;
    const allJournalEvents = managed.authority.eventsInSequenceRange(
      1,
      managed.authority.committedSequence,
    );
    expect(
      allJournalEvents.filter((event) => event.kind === 'message.delta'),
    ).toHaveLength(0);
    expect(
      allJournalEvents.some((event) => event.kind === 'message.committed'),
    ).toBe(true);
    expect(
      allJournalEvents.some((event) => event.kind === 'turn.settled'),
    ).toBe(true);

    const ingested = state.ingestRequests.flatMap(
      (req) =>
        (req['events'] as Array<{
          id: number;
          type: string;
          deltaSeq?: number;
          messageId?: string;
          _meta?: unknown;
          data?: {
            update?: { sessionUpdate?: string; content?: { text?: string } };
          };
        }>) ?? [],
    );
    const ephemeralChunks = ingested.filter(
      (event) => typeof event.deltaSeq === 'number',
    );
    expect(ephemeralChunks.length).toBeGreaterThanOrEqual(1);
    expect(
      ephemeralChunks
        .map((event) => event.data?.update?.content?.text ?? '')
        .join(''),
    ).toBe('First chunk, second chunk!');
    expect(
      ephemeralChunks.every(
        (event) =>
          typeof event.messageId === 'string' && event.messageId.length > 0,
      ),
    ).toBe(true);

    const journalCommitEnvelopes = ingested.filter(
      (event) => event.type === 'managed_journal_event',
    );
    expect(
      journalCommitEnvelopes.every((event) => event._meta === undefined),
    ).toBe(true);

    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  it('falls back to journaled message.delta when ephemeralTextDeltas is not negotiated', async () => {
    state.ephemeralTextDeltas = false;
    state.model.mockImplementationOnce(async ({ textDeltas }) => {
      await textDeltas?.delta('Legacy ');
      await textDeltas?.delta('delta');
      return {
        text: 'Legacy delta',
        model: 'test-model',
      };
    });

    const server = await app();
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    const clientId = created.body.clientId as string;

    const prompt = [{ type: 'text', text: 'stream legacy' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        eventDelivery: { mode: 'ingest', turnId: 'turn_legacy_1' },
      })
      .expect(202);

    await vi.waitFor(
      () => {
        const allEvents = state.ingestRequests.flatMap(
          (req) => (req['events'] as Array<{ type?: string }>) ?? [],
        );
        expect(allEvents.some((e) => e.type === 'turn_complete')).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );

    const managed = capturedWakeSession().managed;
    const journalDeltas = managed.authority
      .eventsInSequenceRange(1, managed.authority.committedSequence)
      .filter((event) => event.kind === 'message.delta');
    expect(journalDeltas.length).toBeGreaterThanOrEqual(1);

    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  it('streams agent_thought_chunk ahead of agent_message_chunk over ephemeral event ingest', async () => {
    state.ephemeralTextDeltas = true;
    state.model.mockImplementationOnce(async ({ textDeltas }) => {
      await textDeltas?.thought?.('Thinking step 1. ');
      await textDeltas?.thought?.('Thinking step 2.');
      await textDeltas?.delta('Final reply.');
      return {
        text: 'Final reply.',
        parts: [
          { text: 'Thinking step 1. Thinking step 2.', thought: true },
          { text: 'Final reply.' },
        ],
        model: 'test-model',
      };
    });

    const server = await app();
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    const clientId = created.body.clientId as string;

    const prompt = [{ type: 'text', text: 'think then answer' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        eventDelivery: { mode: 'ingest', turnId: 'turn_thought_1' },
      })
      .expect(202);

    await vi.waitFor(
      () => {
        const allEvents = state.ingestRequests.flatMap(
          (req) => (req['events'] as Array<{ type?: string }>) ?? [],
        );
        expect(allEvents.some((e) => e.type === 'turn_complete')).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );

    const managed = capturedWakeSession().managed;
    expect(
      managed.authority
        .eventsInSequenceRange(1, managed.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta'),
    ).toHaveLength(0);

    const ingested = state.ingestRequests.flatMap(
      (req) =>
        (req['events'] as Array<{
          type: string;
          deltaSeq?: number;
          messageId?: string;
          _meta?: unknown;
          data?: {
            update?: { sessionUpdate?: string; content?: { text?: string } };
          };
        }>) ?? [],
    );
    const ephemeralChunks = ingested.filter(
      (event) => typeof event.deltaSeq === 'number',
    );
    const thoughtChunks = ephemeralChunks.filter(
      (event) => event.data?.update?.sessionUpdate === 'agent_thought_chunk',
    );
    const textChunks = ephemeralChunks.filter(
      (event) => event.data?.update?.sessionUpdate === 'agent_message_chunk',
    );
    expect(
      thoughtChunks.map((e) => e.data?.update?.content?.text ?? '').join(''),
    ).toBe('Thinking step 1. Thinking step 2.');
    expect(
      textChunks.map((e) => e.data?.update?.content?.text ?? '').join(''),
    ).toBe('Final reply.');
    expect(ephemeralChunks.indexOf(thoughtChunks.at(-1)!)).toBeLessThan(
      ephemeralChunks.indexOf(textChunks[0]!),
    );
    expect(new Set(ephemeralChunks.map((e) => e.messageId)).size).toBe(1);
    expect(
      ingested
        .filter((event) => event.type === 'managed_journal_event')
        .every((event) => event._meta === undefined),
    ).toBe(true);

    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  it('reconciles visible text on message.committed when only thought deltas were streamed', async () => {
    state.ephemeralTextDeltas = true;
    state.model.mockImplementationOnce(async ({ textDeltas }) => {
      await textDeltas?.thought?.('Only reasoning streamed.');
      return {
        text: 'Unstreamed answer.',
        parts: [
          { text: 'Only reasoning streamed.', thought: true },
          { text: 'Unstreamed answer.' },
        ],
        model: 'test-model',
      };
    });

    const server = await app();
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    const clientId = created.body.clientId as string;

    const prompt = [{ type: 'text', text: 'thought only then text' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        eventDelivery: { mode: 'ingest', turnId: 'turn_thought_reconcile_1' },
      })
      .expect(202);

    await vi.waitFor(
      () => {
        const allEvents = state.ingestRequests.flatMap(
          (req) => (req['events'] as Array<{ type?: string }>) ?? [],
        );
        expect(allEvents.some((e) => e.type === 'turn_complete')).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );

    const ingested = state.ingestRequests.flatMap(
      (req) =>
        (req['events'] as Array<{
          type: string;
          deltaSeq?: number;
          _meta?: Record<string, unknown>;
          data?: {
            update?: { sessionUpdate?: string; content?: { text?: string } };
          };
        }>) ?? [],
    );
    expect(
      ingested.some(
        (event) =>
          typeof event.deltaSeq === 'number' &&
          event.data?.update?.sessionUpdate === 'agent_thought_chunk' &&
          event.data?.update?.content?.text === 'Only reasoning streamed.',
      ),
    ).toBe(true);
    expect(
      ingested.some(
        (event) =>
          event.type === 'managed_journal_event' &&
          (
            event._meta?.['reconcileAssistantText'] as
              | { text?: string }
              | undefined
          )?.text === 'Unstreamed answer.',
      ),
    ).toBe(true);

    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });
});
