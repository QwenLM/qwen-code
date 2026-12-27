/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import { capturedWakeSession } from './hosted-harness-session-wake.test-helper.js';
import {
  attemptedPendingWakeInput,
  firstPendingWakeInput,
  pickWakeInputs,
  readHostedClassifierUserText,
} from './hosted-harness-session/wake-recovery.js';
import type { HostedSession } from './hosted-harness-session/session-state.js';
import { createHash, randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';

describe('Hosted Harness session history reads', () => {
  useHostedTextSession();

  // A whole-log read decodes all compressed history, so its cost per Turn
  // would grow with the Session. Use `eventOutline` or `findLastEvent`.
  it('runs a Turn and looks for wakes without reading the whole event log', async () => {
    const server = await app();
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    const runTurn = async () => {
      const promptId = randomUUID();
      const prompt = [{ type: 'text', text: 'hello' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId)
        .send({
          prompt,
          promptId,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', created.body.clientId);
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      return promptId;
    };
    await runTurn();
    const session = capturedWakeSession() as HostedSession;
    const { authority } = session.managed;
    const range = vi.spyOn(authority, 'eventsInSequenceRange');
    const second = await runTurn();
    expect(pickWakeInputs(session, Date.now())).toEqual({});
    expect(firstPendingWakeInput(session)).toBeUndefined();
    expect(await attemptedPendingWakeInput(session)).toBeUndefined();
    expect([...(await readHostedClassifierUserText(session)).values()]).toEqual(
      ['hello', 'hello'],
    );
    const wholeLogReads = range.mock.calls.filter(([from]) => from <= 1);
    range.mockRestore();
    expect(authority.hasCommittedEvent(`turn:${second}`)).toBe(true);
    expect(wholeLogReads).toEqual([]);
  });
});
