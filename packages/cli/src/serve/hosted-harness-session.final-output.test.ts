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
import type { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';

describe('Hosted Harness session atomic final output', () => {
  useHostedTextSession();

  it('commits the final output marker and assistant message in one transaction', async () => {
    let attemptId: string | undefined;
    state.model.mockImplementationOnce(async (received) => {
      const input = received as unknown as Parameters<
        typeof runHostedHarnessTextTurn
      >[0];
      const complete = await input.modelScope!.beginMainAttempt('test-model');
      attemptId = complete.attemptId;
      await input.textDeltas!.delta('hello back');
      const parts = [{ text: 'hello back' }];
      await input.completeFinalOutput!(complete, [], parts, 'test-model');
      return {
        text: 'hello back',
        parts,
        model: 'test-model',
        outputCommitted: true,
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
    const prompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    const managed = capturedWakeSession().managed;
    const events = () =>
      managed.authority.eventsInSequenceRange(
        1,
        managed.authority.committedSequence,
      );
    await vi.waitFor(
      () =>
        expect(
          events().some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === PROMPT_ID,
          ),
        ).toBe(true),
      { timeout: settleTimeoutMs() },
    );

    const output = events().find(
      (event) =>
        event.kind === 'model.attempt' &&
        event.payload['attemptId'] === attemptId &&
        event.payload['state'] === 'output_committed',
    )!;
    const assistants = events().filter(
      (event) =>
        event.kind === 'message.committed' &&
        event.payload['role'] === 'assistant',
    );
    const delta = events().find((event) => event.kind === 'message.delta')!;
    expect(assistants).toHaveLength(1);
    expect(assistants[0]!.sequence).toBe(output.sequence + 1);
    expect(assistants[0]!.payload).toMatchObject({
      messageId: delta.payload['messageId'],
      modelAttemptId: attemptId,
    });
    const rows = (
      await readFile(path.join(state.root, `${SESSION_ID}.jsonl`), 'utf8')
    )
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            managedSession?: { commandId?: string; eventCount?: number };
          },
      );
    expect(
      rows.find((row) => row.managedSession?.commandId === output.eventId)
        ?.managedSession?.eventCount,
    ).toBe(2);
    const [user, assistant, ...rest] = (await managed.sink.project()).filter(
      (record) => record.daemonPromptId === PROMPT_ID,
    );
    expect(rest).toEqual([]);
    expect(user?.type).toBe('user');
    expect(assistant).toMatchObject({
      type: 'assistant',
      uuid: delta.payload['messageId'],
      parentUuid: user?.uuid,
      message: { parts: [{ text: 'hello back' }] },
    });
  });
});
