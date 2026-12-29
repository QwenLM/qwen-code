/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type {
  BridgeBackgroundNotification,
  SessionExternalRecordRequest,
} from '../../src/child/families/session-records.js';
import { QWEN_AGENT_MESSAGE_META_KEY } from '../../src/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import { hang, reply, type FakeModel } from '../fake-model.js';

type Params = Record<string, unknown>;

const { sessionBackgroundNotification, sessionExternalRecord } =
  SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };
const TEXT = expect.stringMatching(/./);

/** What the model was sent first in this conversation. */
const sent = (model: FakeModel, marker: string): string =>
  JSON.stringify(model.requests(marker)[0]?.messages);

conformance.daemonToChildRequest(
  sessionBackgroundNotification,
  async ({ daemon, model, project }) => {
    const sessionId = await daemon.newSession();
    const notify = (params: Params) =>
      daemon.request(sessionBackgroundNotification, { sessionId, ...params });
    const notification = (marker: string): BridgeBackgroundNotification => ({
      displayText: 'The worker is done',
      modelText: `<task-notification>${marker}</task-notification>`,
      taskId: randomUUID(),
      status: 'completed',
      kind: 'agent',
    });
    const accepted = { sessionId, accepted: true };

    const marker = model.scriptQuoted(reply('NOTED'));
    const first = {
      ...notification(marker),
      toolUseId: 'call_1',
      label: 'A worker',
      fromSession: { sessionId: randomUUID(), workspaceCwd: project },
      sentMessageContext: 'It was told to count.',
    };
    expect(await notify(first)).toEqual(accepted);
    // No prompt starts the turn on it.
    const wait = { timeout: daemon.waitMs };
    await vi.waitFor(
      () => expect(sent(model, marker)).toContain('It was told to count.'),
      wait,
    );

    // The daemon sends it again when an answer was lost.
    expect(await notify(first)).toEqual(accepted);
    const next = model.scriptQuoted(reply('NOTED'));
    expect(await notify(notification(next))).toEqual(accepted);
    await vi.waitFor(() => expect(sent(model, next)).toContain(next), wait);
    expect(sent(model, next).split(marker)).toHaveLength(2);

    for (const invalid of [
      { displayText: '' },
      { modelText: undefined },
      { modelText: 'x'.repeat(32_769) },
      { taskId: undefined },
      { status: 'running' },
      { kind: 'shell' },
      { label: ' ' },
      { fromSession: { sessionId } },
      { sentMessageContext: 'It has no `fromSession`.' },
      { sessionId: randomUUID() },
    ]) {
      await expect(
        notify({ ...notification('PING'), ...invalid }),
        JSON.stringify(invalid).slice(0, 80),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  sessionExternalRecord,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const write = (request: Params) =>
      daemon.request(sessionExternalRecord, { sessionId, ...request });
    const mention = {
      kind: 'agent_mention',
      recordKey: randomUUID(),
      modelText: 'The user asked Ada to count.',
      payload: { displayText: '@Ada count', mentionedAgentIds: ['ada'] },
    } satisfies Omit<SessionExternalRecordRequest, 'sessionId'>;
    const answer = {
      kind: 'agent_message',
      recordKey: randomUUID(),
      modelText: 'Ada counted to three.',
      payload: {
        displayText: 'Three',
        author: { agentId: 'ada', name: 'Ada', program: 'qwen' },
        runId: randomUUID(),
        status: 'completed',
        steps: [{ id: '1', title: 'Counts', status: 'completed' }],
        totalTokens: 3,
      },
    } satisfies Omit<SessionExternalRecordRequest, 'sessionId'>;

    const asked = await write(mention);
    expect(asked).toEqual({ sessionId, recordId: TEXT, created: true });
    expect(await write(mention)).toEqual({ ...asked, created: false });
    const answered = await write(answer);
    expect(answered).toEqual({ sessionId, recordId: TEXT, created: true });
    expect(answered['recordId']).not.toBe(asked['recordId']);

    // The clients see each of them once, and the model in the next turn.
    const shown = () =>
      daemon
        .updates(sessionId)
        .filter(({ _meta }) => _meta?.[QWEN_AGENT_MESSAGE_META_KEY]);
    await vi.waitFor(() => expect(shown()).toHaveLength(2));
    expect(shown()).toMatchObject([
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '@Ada count' },
        _meta: {
          [QWEN_AGENT_MESSAGE_META_KEY]: {
            kind: 'agent_mention',
            recordId: asked['recordId'],
            mentionedAgentIds: ['ada'],
          },
        },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Three' },
        _meta: {
          [QWEN_AGENT_MESSAGE_META_KEY]: {
            kind: 'agent_message',
            recordId: answered['recordId'],
            author: answer.payload.author,
            status: 'completed',
          },
        },
      },
    ]);
    const marker = model.script(reply('PONG'));
    await daemon.prompt(sessionId, `PING ${marker}`);
    expect(sent(model, marker)).toContain(mention.modelText);
    expect(sent(model, marker)).toContain(answer.modelText);

    // A running turn is not disturbed.
    const running = model.script(hang());
    const turn = daemon.prompt(sessionId, `Wait ${running}`);
    const wait = { timeout: daemon.waitMs };
    await vi.waitFor(
      () => expect(model.requests(running)).toHaveLength(1),
      wait,
    );
    const late = { ...mention, recordKey: randomUUID() };
    expect(await write(late)).toEqual({
      sessionId,
      recordId: '',
      created: true,
      deferred: true,
    });
    await daemon.cancel(sessionId);
    await turn;
    await vi.waitFor(
      async () =>
        expect(await write(late)).toEqual({
          sessionId,
          recordId: TEXT,
          created: false,
        }),
      wait,
    );

    for (const invalid of [
      { recordKey: '' },
      { modelText: undefined },
      { kind: 'agent_message' },
      { payload: { displayText: '@Ada count' } },
      { sessionId: randomUUID() },
    ]) {
      await expect(
        write({ ...mention, recordKey: randomUUID(), ...invalid }),
        JSON.stringify(invalid),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);
