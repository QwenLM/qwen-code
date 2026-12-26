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
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  fireBody,
  prewriteAutomationSession,
} from './hosted-harness-session-wake.test-helper.js';
import { randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { LocalJsonlManagedSessionJournalHandle } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { HostedAutomationSession } from './hosted-automation-session.js';
import { HostedChannelSession } from './hosted-channel-session.js';

/**
 * Arms a two-step lost-ack journal fault: the first append throws unsettled
 * and settlement reports `absent`, so the authority retries the same bytes;
 * that retry writes the transaction to disk before throwing unsettled again,
 * forcing the route to surface `ManagedSessionAppendUnsettledError`. The next
 * settlement check then answers `landed` so a subsequent request recovers.
 */
function armUnsettledAppendFault(): {
  readonly attempts: () => number;
  readonly settleChecks: () => number;
} {
  let attempts = 0;
  let settleChecks = 0;
  state.appendFault = async (journal, records, append) => {
    attempts += 1;
    if (attempts === 1) {
      (
        journal as LocalJsonlManagedSessionJournalHandle & {
          settleAppend?: () => Promise<'landed' | 'absent'>;
        }
      ).settleAppend = async () => (++settleChecks === 1 ? 'absent' : 'landed');
      throw new ManagedSessionAppendUnsettledError(new Error('ack lost'));
    }
    if (attempts === 2) {
      await append(records);
      throw new ManagedSessionAppendUnsettledError(new Error('ack lost'));
    }
    return false;
  };
  return { attempts: () => attempts, settleChecks: () => settleChecks };
}

function channelSubmitBody(
  operationId: string,
  inputId: string,
  eventSeq: number,
  threadId = 'thread-1',
) {
  return {
    operationId,
    kind: 'submit_input',
    inputId,
    channelInstanceId: 'mail-1',
    accountId: 'agent@example.com',
    accountGeneration: 1,
    platformEventId: `1700:${eventSeq}`,
    semanticRevision: 1,
    senderId: 'alice@example.com',
    chatId: 'alice@example.com',
    threadId,
    subject: 'Bug',
    text: 'reply',
    attachments: [],
    replyContext: { parent: '<a@example.com>', references: [] },
    scope: {
      kind: 'chat_thread',
      senderId: null,
      chatId: 'alice@example.com',
      threadId,
    },
    policy: {
      adapter: 'email',
      senderPolicy: 'allowlist',
      allowedSenders: ['alice@example.com'],
      dispatchMode: 'followup',
    },
  };
}

describe('Hosted Harness route store-fault classification', () => {
  useHostedTextSession();

  it('answers an unsettled or fenced automation append with 503 instead of 400', async () => {
    await prewriteAutomationSession();
    const server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    const operations = (body: Record<string, unknown>) =>
      authorize(
        supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
      ).send({ operationId: randomUUID(), ...body });
    await vi.waitFor(
      async () => {
        expect((await operations(fireBody())).body.run.state).toBe('settled');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );

    const fault = armUnsettledAppendFault();
    const slot = 'schedule:2026-03-08T09:00:00Z';
    const unsettled = await operations(fireBody(1, slot));
    expect(fault.attempts()).toBe(2);
    expect(unsettled.status).toBe(503);
    expect(unsettled.body.code).toBe('automation_operation_failed');

    const recovered = await operations(fireBody(1, slot));
    expect(recovered.status).toBe(202);
    expect(fault.settleChecks()).toBe(2);
    await vi.waitFor(
      async () => {
        expect((await operations(fireBody(1, slot))).body.run.state).toBe(
          'settled',
        );
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );

    const fencedSpy = vi
      .spyOn(HostedAutomationSession.prototype, 'fire')
      .mockRejectedValueOnce(
        new ManagedSessionJournalFencedError('journal fenced'),
      );
    const fenced = await operations(
      fireBody(1, 'schedule:2026-03-08T10:00:00Z'),
    );
    expect(fenced.status).toBe(503);
    expect(fenced.body.code).toBe('automation_operation_failed');
    fencedSpy.mockRestore();

    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  it('answers an unsettled or fenced channel append with 503 instead of 400', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    const postChannel = (payload: Record<string, unknown>) =>
      headers(
        supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send(payload);

    const fault = armUnsettledAppendFault();
    const unsettled = await postChannel(
      channelSubmitBody(
        'bbbbbbbb-0000-4000-8000-000000000001',
        'chin-r1-6a',
        91,
      ),
    );
    expect(fault.attempts()).toBe(2);
    expect(unsettled.status).toBe(503);
    expect(unsettled.body).toMatchObject({ code: 'channel_operation_failed' });

    const recovered = await postChannel(
      channelSubmitBody(
        'bbbbbbbb-0000-4000-8000-000000000002',
        'chin-r1-6b',
        92,
        'thread-2',
      ),
    );
    expect(recovered.status).toBe(202);
    expect(fault.settleChecks()).toBe(2);

    const fencedSpy = vi
      .spyOn(HostedChannelSession.prototype, 'submitInput')
      .mockRejectedValueOnce(
        new ManagedSessionJournalFencedError('journal fenced'),
      );
    const fenced = await postChannel(
      channelSubmitBody(
        'bbbbbbbb-0000-4000-8000-000000000003',
        'chin-r1-6c',
        93,
      ),
    );
    expect(fenced.status).toBe(503);
    expect(fenced.body).toMatchObject({ code: 'channel_operation_failed' });
    fencedSpy.mockRestore();

    await vi.waitFor(
      async () => {
        expect(
          (
            await headers(
              supertest(server).delete(`/session/${SESSION_ID}`),
            ).set('X-Qwen-Client-Id', clientId)
          ).status,
        ).toBe(204);
      },
      { timeout: settleTimeoutMs() },
    );
  });
});
