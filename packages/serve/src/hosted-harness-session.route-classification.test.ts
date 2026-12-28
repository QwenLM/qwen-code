/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  fireBody,
  mockBrokerBroker,
  prewriteAutomationSession,
} from './hosted-harness-session-wake.test-helper.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  type LocalJsonlManagedSessionJournalHandle,
  LocalJsonlManagedSessionJournalStore,
} from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { sessionCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-operations.js';
import { LoopType } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { HostedAutomationSession } from './hosted-automation-session.js';
import { HostedChannelSession } from './hosted-channel-session.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedSessionCommandSession } from './hosted-session-command-session.js';
import { HostedLoopDetectedError } from './hosted-turn-tool-call-cap.js';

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

const CHILD_SESSION_ID = '550e8400-e29b-41d4-a716-446655440001';
const PARENT_SESSION_ID = '550e8400-e29b-41d4-a716-446655440002';

async function prewriteShellSession(
  build: (sides: {
    children: HostedChildAgentSession;
    commands: HostedSessionCommandSession;
  }) => Promise<void>,
): Promise<void> {
  state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 0 });
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: key,
  });
  const managed = await openManagedSession({
    runtimeBaseDir: state.root,
    transcriptPath: '',
    sessionId: SESSION_ID,
    sessionKey: key,
    cwd: state.root,
    version: 'hosted-harness/1',
    workerId: BOOT_ID,
    activationLeaseDurationMs: 60_000,
    journalStore: new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: state.root,
      sessionId: SESSION_ID,
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    }),
    resourceStore: resources,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            engine: 'managed',
            sessionId: SESSION_ID,
            toolProfile: 'hosted-workspace-shell/1',
            hookCatalog: hookPin,
          }),
        ),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: state.root })),
      ),
      createdBy: 'hosted-harness',
    },
  });
  try {
    const childStore = {
      authority: managed.authority,
      resources: managed.resources,
    };
    const children = new HostedChildAgentSession(childStore, key);
    const commands = new HostedSessionCommandSession(
      childStore,
      key,
      children,
      { parentSessionId: PARENT_SESSION_ID, parentChildRunId: 'run-1' },
    );
    await build({ children, commands });
  } finally {
    await managed.close().catch(() => undefined);
  }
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

  it('retries delivery planning for a capped channel wake while keeping the turn failed', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId as string);
    const postChannel = (payload: Record<string, unknown>) =>
      authorize(
        supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
      ).send(payload);
    const turnId = 'chin-tool-call-cap';
    const loopStop = {
      loopType: LoopType.TURN_TOOL_CALL_CAP,
      toolCallCount: 1001,
      toolCallLimit: 1000,
    };
    state.model.mockRejectedValueOnce(new HostedLoopDetectedError(loopStop));
    const plan = vi
      .spyOn(HostedChannelSession.prototype, 'planReply')
      .mockRejectedValueOnce(new Error('reply plan interrupted'));
    await postChannel(channelSubmitBody(randomUUID(), turnId, 94)).expect(202);

    await vi.waitFor(
      async () => {
        const claimed = await postChannel({
          operationId: randomUUID(),
          kind: 'claim_delivery',
          deliveryId: `${turnId}:reply`,
        }).expect(202);
        expect(claimed.body.reply).toMatchObject({
          replyContext: { parent: '<a@example.com>', references: [] },
          text: expect.stringContaining('`model.maxToolCallsPerTurn` (1000)'),
        });
      },
      { timeout: settleTimeoutMs() },
    );
    expect(plan.mock.calls).toEqual([[turnId], [turnId]]);

    const transcript = await authorize(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).expect(200);
    const events = transcript.body.events as Array<{
      type: string;
      promptId?: string;
    }>;
    expect(
      events.filter(
        (event) =>
          event.promptId === turnId &&
          (event.type === 'turn_error' || event.type === 'turn_complete'),
      ),
    ).toEqual([
      expect.objectContaining({
        type: 'turn_error',
        data: expect.objectContaining({ code: 'loop_detected', ...loopStop }),
      }),
    ]);
  });

  it('answers an unsettled or fenced child append with 503 instead of 409', async () => {
    await prewriteShellSession(async ({ children }) => {
      await children.admit({
        childRunId: 'run-1',
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'sent',
        description: 'audit the diff',
        prompt: 'review the change',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-shell/1',
          definitionRevision: 1,
          definitionDigest: 'a'.repeat(64),
        },
        workingDirectory: '.',
        workspaceMode: 'shared',
        executionCallId: 'run-1',
      });
      await children.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: { runtimeBindingId: 'binding-1', generation: '1' },
      });
    });
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const postChild = (body: Record<string, unknown>) =>
      headers(
        supertest(server).post(`/session/${SESSION_ID}/children/operations`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ operationId: randomUUID(), childRunId: 'run-1', ...body });

    const fault = armUnsettledAppendFault();
    const unsettled = await postChild({
      kind: 'attach',
      childSessionId: CHILD_SESSION_ID,
    });
    expect(fault.attempts()).toBe(2);
    expect(unsettled.status).toBe(503);
    expect(unsettled.body).toMatchObject({ code: 'child_operation_failed' });

    const recovered = await postChild({
      kind: 'attach',
      childSessionId: CHILD_SESSION_ID,
    });
    expect(recovered.status).toBe(202);
    expect(fault.settleChecks()).toBe(2);

    const fencedSpy = vi
      .spyOn(HostedChildAgentSession.prototype, 'settleCompleted')
      .mockRejectedValueOnce(
        new ManagedSessionJournalFencedError('journal fenced'),
      );
    const fenced = await postChild({
      kind: 'commit_result',
      result: 'done',
      receipt: '{}',
    });
    expect(fenced.status).toBe(503);
    expect(fenced.body).toMatchObject({ code: 'child_operation_failed' });
    fencedSpy.mockRestore();

    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
  });

  it('answers an unsettled or fenced command append with 503 instead of 400 or 409', async () => {
    const commandId = sessionCommandId({
      senderSessionId: SESSION_ID,
      promptKey: 'prompt-1',
      callId: 'call-r1-6',
    });
    await prewriteShellSession(async ({ commands }) => {
      await commands.runCommand({
        commandId,
        kind: 'board_write',
        args: {
          subject: 'pin command route classification',
          description: 'verify unsettled and fenced answers stay 503',
        },
        executionCallId: 'prompt-1:call-r1-6',
        closing: false,
      });
    });
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const postCommand = (body: Record<string, unknown>) =>
      headers(
        supertest(server).post(`/session/${SESSION_ID}/messages/operations`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ operationId: randomUUID(), commandId, ...body });

    const handoverFault = armUnsettledAppendFault();
    const unsettledHandover = await postCommand({
      kind: 'handover',
      targetSessionId: PARENT_SESSION_ID,
    });
    expect(handoverFault.attempts()).toBe(2);
    expect(unsettledHandover.status).toBe(503);
    expect(unsettledHandover.body).toMatchObject({
      code: 'session_command_failed',
    });

    const recoveredHandover = await postCommand({
      kind: 'handover',
      targetSessionId: PARENT_SESSION_ID,
    });
    expect(recoveredHandover.status).toBe(202);
    expect(handoverFault.settleChecks()).toBe(2);

    const fencedHandoverSpy = vi
      .spyOn(HostedSessionCommandSession.prototype, 'handover')
      .mockRejectedValueOnce(
        new ManagedSessionJournalFencedError('journal fenced'),
      );
    const fencedHandover = await postCommand({
      kind: 'handover',
      targetSessionId: PARENT_SESSION_ID,
    });
    expect(fencedHandover.status).toBe(503);
    expect(fencedHandover.body).toMatchObject({
      code: 'session_command_failed',
    });
    fencedHandoverSpy.mockRestore();

    const reply = { outcome: 'answered', text: 'Task #1 created.' };
    const answeredFault = armUnsettledAppendFault();
    const unsettledAnswered = await postCommand({ kind: 'answered', reply });
    expect(answeredFault.attempts()).toBe(2);
    expect(unsettledAnswered.status).toBe(503);
    expect(unsettledAnswered.body).toMatchObject({
      code: 'session_command_failed',
    });

    const recoveredAnswered = await postCommand({ kind: 'answered', reply });
    expect(recoveredAnswered.status).toBe(202);
    expect(answeredFault.settleChecks()).toBe(2);

    const fencedAnsweredSpy = vi
      .spyOn(HostedSessionCommandSession.prototype, 'answered')
      .mockRejectedValueOnce(
        new ManagedSessionJournalFencedError('journal fenced'),
      );
    const fencedAnswered = await postCommand({ kind: 'answered', reply });
    expect(fencedAnswered.status).toBe(503);
    expect(fencedAnswered.body).toMatchObject({
      code: 'session_command_failed',
    });
    fencedAnsweredSpy.mockRestore();

    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
  });
});
