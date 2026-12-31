/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  BOOT_ID_2,
  FILE_PROFILE,
  replacementApp,
  replacementHeaders,
  spyOnAcquire,
  storeFor,
} from './hosted-harness-session-takeover.test-helper.js';
import { capturedWakeSession } from './hosted-harness-session-wake.test-helper.js';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import path from 'node:path';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  createHostedModelRequest,
  publishHostedModelRequest,
} from './hosted-model-recovery.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

const FIRST_PROMPT_ID = '88888888-8888-4888-8888-888888888888';
const HELLO = [{ type: 'text', text: 'hello' }];
const QUEUED_ID = '99999999-9999-4999-8999-999999999999';

type JournalRecord = Partial<ChatRecord> & {
  managedSession?: { kind?: string; payload?: Record<string, unknown> };
};

async function journalEvents() {
  const journal = await LocalJsonlManagedSessionJournalStore.read({
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    runtimeBaseDir: state.root,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    },
  });
  return journal.events;
}

async function eventsOfTurn() {
  const events = await journalEvents();
  return events.slice(
    events.findIndex(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['inputId'] === PROMPT_ID,
    ),
  );
}

const inputRecords = async () =>
  (await eventsOfTurn()).filter(
    (event) =>
      event.kind === 'message.committed' && event.payload['role'] === 'user',
  );

async function settled(outcome: string) {
  await vi.waitFor(
    async () =>
      expect(
        (await eventsOfTurn()).find((event) => event.kind === 'turn.settled')
          ?.payload['outcome'],
      ).toBe(outcome),
    { timeout: settleTimeoutMs() },
  );
}

function promptBody(prompt: unknown, promptId = PROMPT_ID) {
  return {
    prompt,
    promptId,
    payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
  };
}

const untilAborted = ({ signal }: { signal: AbortSignal }) =>
  new Promise<never>((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    }),
  );

/**
 * Leaves the Turn where a killed Harness does: admitted, its model runner
 * entered, no model attempt committed. The old host is never closed.
 */
async function dieBeforeFirstAttempt({
  toolProfile,
  earlierTurn = false,
  prompt = HELLO as unknown,
  deadlineMs,
  loseInputRecord = false,
  model = untilAborted as Parameters<
    typeof state.model.mockImplementationOnce
  >[0],
}: {
  toolProfile?: string;
  earlierTurn?: boolean;
  prompt?: unknown;
  deadlineMs?: number;
  loseInputRecord?: boolean;
  model?: Parameters<typeof state.model.mockImplementationOnce>[0];
} = {}) {
  const server = await app(toolProfile !== undefined);
  const created = await headers(supertest(server).post('/session'))
    .send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      ...(toolProfile ? { toolProfile } : {}),
    })
    .expect(200);
  const clientId = created.body.clientId as string;
  const submit = (body: object) =>
    headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send(body)
      .expect(202);
  if (earlierTurn) {
    await submit(promptBody(HELLO, FIRST_PROMPT_ID));
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
  }
  state.model.mockClear();
  state.model.mockImplementationOnce(model);
  if (loseInputRecord)
    state.appendFault = async (_journal, records) =>
      (records as JournalRecord[]).some(
        ({ managedSession }) =>
          managedSession?.kind === 'message.committed' &&
          managedSession.payload?.['role'] === 'user',
      );
  await submit({
    ...promptBody(prompt),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  await vi.waitFor(() => expect(state.model).toHaveBeenCalledOnce(), {
    timeout: settleTimeoutMs(),
  });
  state.appendFault = undefined;
  state.model.mockClear();
  expect(await inputRecords()).toHaveLength(loseInputRecord ? 0 : 1);
}

// A pull-mode host loads its claim passively before Java drives the recovery.
async function loadOnReplacement(toolProfile?: string, claimFirst = true) {
  const server: Server = await replacementApp();
  const load = async (flag: string) => {
    const { status, body } = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      ...(toolProfile ? { toolProfile } : {}),
      [flag]: true,
    });
    return { status, code: body.code, clientId: body.clientId as string };
  };
  if (claimFirst)
    expect(await load('passiveManagedRuntimeRecovery')).toMatchObject({
      status: 409,
      code: 'hosted_turn_recovery_required',
    });
  const { clientId, ...driven } = await load('driveRuntimeRecovery');
  expect(driven).toEqual({ status: 200, code: undefined });
  return { server, clientId };
}

const modelInput = () =>
  state.model.mock.calls[0]![0] as unknown as {
    prompt: string;
    attachmentParts: unknown[];
    history: ChatRecord[];
  };

describe('Hosted Harness takeover before the first model attempt', () => {
  useHostedTextSession();

  beforeEach(() => {
    state.allowUnsealedTakeover = true;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    spyOnAcquire().mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
  });

  it.each(
    [undefined, FILE_PROFILE].flatMap((toolProfile) =>
      [false, true].flatMap((earlierTurn) =>
        [false, true].map((loseInputRecord) => ({
          toolProfile,
          earlierTurn,
          loseInputRecord,
        })),
      ),
    ),
  )(
    'finishes the Turn on the replacement (tools: $toolProfile, earlier Turn: $earlierTurn, input record lost: $loseInputRecord)',
    async (options) => {
      await dieBeforeFirstAttempt(options);
      expect(
        (await eventsOfTurn()).filter((event) =>
          ['model.attempt', 'tool.intent', 'turn.settled'].includes(event.kind),
        ),
      ).toEqual([]);

      await loadOnReplacement(options.toolProfile);
      await settled('completed');

      expect(state.model).toHaveBeenCalledOnce();
      expect(modelInput().prompt).toBe('hello');
      expect(
        modelInput().history.filter(
          (entry) => entry.daemonPromptId === PROMPT_ID,
        ),
      ).toEqual([]);
      expect(
        modelInput().history.some(
          (entry) => entry.daemonPromptId === FIRST_PROMPT_ID,
        ),
      ).toBe(options.earlierTurn);
      expect(await inputRecords()).toHaveLength(1);
    },
  );

  it('reads attachments back from the admitted input', async () => {
    const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString(
      'base64',
    );
    await dieBeforeFirstAttempt({
      prompt: [{ type: 'image', data, mimeType: 'image/png' }],
      loseInputRecord: true,
    });
    await loadOnReplacement();
    await settled('completed');
    expect(modelInput()).toMatchObject({
      prompt: '',
      attachmentParts: [{ inlineData: { data, mimeType: 'image/png' } }],
    });
    expect(await inputRecords()).toHaveLength(1);
  });

  it.each([
    { message: 'started the Turn', input: HELLO, reused: true },
    {
      message: 'was claimed while the Turn ran',
      input: [{ type: 'text', text: 'one more thing' }],
      reused: false,
    },
  ])(
    'consumes a claimed message only when it $message',
    async ({ input, reused }) => {
      await dieBeforeFirstAttempt({ loseInputRecord: true });
      state.claimUserMessages.mockResolvedValue([
        { id: QUEUED_ID, revision: 2, input },
      ]);
      await loadOnReplacement();
      await settled('completed');
      const records = await inputRecords();
      expect(records).toHaveLength(1);
      expect(records[0].payload['messageId'] === `${QUEUED_ID}:2`).toBe(reused);
    },
  );

  it('ends an expired Turn without asking the model', async () => {
    await dieBeforeFirstAttempt({ deadlineMs: 600_000 });
    const now = Date.now.bind(Date);
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => now() + 600_001);
    try {
      state.model.mockImplementation(async ({ signal }) => {
        signal.throwIfAborted();
        return { text: 'too late', model: 'test-model' };
      });
      await loadOnReplacement();
      await settled('error');
    } finally {
      clock.mockRestore();
    }
    const events = await eventsOfTurn();
    expect(
      events.find((event) => event.kind === 'turn.settled')?.payload[
        'stopReason'
      ],
    ).toBe('deadline_exceeded');
    expect(events.some((event) => event.kind === 'model.attempt')).toBe(false);
  });

  it.each(['restarted', 'resumed'])(
    'answers a repeated prompt of a %s Turn with its admission',
    async (kind) => {
      await dieBeforeFirstAttempt(
        kind === 'restarted'
          ? {}
          : {
              model: async (input) => {
                const { managed } = capturedWakeSession();
                const contents = [{ role: 'user', parts: [{ text: 'hello' }] }];
                await input.modelScope!.beginMainAttempt(
                  'fixture',
                  await publishHostedModelRequest(
                    managed,
                    createHostedModelRequest(
                      managed,
                      PROMPT_ID,
                      {
                        request: { model: 'fixture', contents, config: {} },
                        history: contents,
                        completedToolCallIds: [],
                        routeSelector: 'openai:fixture',
                        providerPin: 'a'.repeat(64),
                        promptTokensForClamp: 12,
                      },
                      0,
                      false,
                      undefined,
                      { bootId: BOOT_ID, eventEpoch: 'source-epoch' },
                    ),
                  ),
                );
                return untilAborted(input);
              },
            },
      );
      await vi.waitFor(async () =>
        expect(
          (await eventsOfTurn()).some(
            (event) => event.kind === 'model.attempt',
          ),
        ).toBe(kind === 'resumed'),
      );
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      state.model.mockImplementationOnce(async () => {
        await answered;
        return { text: 'hello back', model: 'test-model' };
      });
      // The claim load alone resumes a saved request.
      const { server, clientId } = await loadOnReplacement(
        undefined,
        kind === 'restarted',
      );
      const repeat = (prompt: unknown) =>
        replacementHeaders(
          supertest(server).post(`/session/${SESSION_ID}/prompt`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send(promptBody(prompt));
      const repeated = await repeat(HELLO).expect(202);
      expect(repeated.body.lastEventId).toBe(
        (await eventsOfTurn())[0].sequence,
      );
      const conflict = await repeat([{ type: 'text', text: 'other' }]);
      expect(conflict.body.code).toBe('hosted_prompt_conflict');
      answer();
      await settled('completed');
      expect(state.model).toHaveBeenCalledOnce();
    },
  );
});
