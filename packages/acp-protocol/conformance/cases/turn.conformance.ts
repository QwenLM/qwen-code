/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, vi } from 'vitest';
import {
  CHILD_NOTIFICATIONS,
  MID_TURN_GOAL_HANDOFF_METHOD,
  MID_TURN_QUEUE_DRAIN_METHOD,
  MID_TURN_SEND_NOW_METHOD,
  PROMPT_CANCEL_METHOD,
  PUBLISH_VIDEO_ARTIFACT_METHOD,
  RESTRICTED_TURN_METHOD,
  RETRY_STATUS_NOTIFICATION_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SKIP_RETRY_DELAY_EXT_METHOD,
  START_TURN_METHOD,
  TURN_SKILL_LEASE_METHOD,
} from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import { TERMINAL_SEQUENCE, type Daemon } from '../daemon.js';
import { busy, hang, refuse, reply } from '../fake-model.js';

type Params = Record<string, unknown>;

const INVALID_PARAMS = { code: -32602 };
const WAIT = { timeout: 30_000 };

const of = (sessionId: string) => (params: Params) =>
  params['sessionId'] === sessionId;

/** The bridge drops a time in any other format. */
const isoTime = (value: unknown) => {
  const time = value as string;
  expect(new Date(time).toISOString()).toBe(time);
};

/**
 * Queues this message for the running prompt and answers drains as the bridge
 * does. The result takes the message back if the child never drained it.
 */
const queueMidTurn = (
  daemon: Daemon,
  sessionId: string,
  promptId: string,
  text: string,
) => {
  let pending = true;
  daemon.answer(MID_TURN_QUEUE_DRAIN_METHOD, (request) => {
    const requestedPromptId = request['promptId'];
    if (
      request['sessionId'] !== sessionId ||
      (requestedPromptId !== undefined && requestedPromptId !== promptId)
    ) {
      return { messages: [], items: [] };
    }
    if (request['waitForUserInput'] === true) {
      return { available: pending && requestedPromptId === promptId };
    }
    if (!pending) return { messages: [], items: [] };
    pending = false;
    return {
      messages: [text],
      items: [
        {
          messageId: randomUUID(),
          displayText: text,
          content: [{ type: 'text', text }],
        },
      ],
    };
  });
  return () => {
    const undrained = pending;
    pending = false;
    return undrained;
  };
};

/** Has the child work towards a Goal, in turns that no prompt starts. */
const startGoal = (daemon: Daemon, sessionId: string, objective: string) =>
  // A child without this request never starts the turn the case waits for.
  daemon
    .request(SERVE_CONTROL_EXT_METHODS.sessionGoalControl, {
      sessionId,
      request: { action: 'create', objective },
    })
    .catch(() => {});

conformance.daemonToChildRequest(
  SKIP_RETRY_DELAY_EXT_METHOD,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const skip = () =>
      daemon.request(SKIP_RETRY_DELAY_EXT_METHOD, { sessionId });
    expect(await skip()).toEqual({ skipped: false });

    const marker = model.script(busy(), reply('PONG'));
    const turn = daemon.prompt(sessionId, `PING ${marker}`);
    await vi.waitFor(
      async () => expect(await skip()).toEqual({ skipped: true }),
      WAIT,
    );

    // Long before the minute that the model asked for.
    expect((await turn).stopReason).toBe('end_turn');
    expect(daemon.answerText(sessionId)).toBe('PONG');
    await expect(
      daemon.request(SKIP_RETRY_DELAY_EXT_METHOD, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  PROMPT_CANCEL_METHOD,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const cancel = () => daemon.request(PROMPT_CANCEL_METHOD, { sessionId });
    expect(await cancel()).toEqual({ cancelled: false });

    const marker = model.script(hang());
    const turn = daemon.prompt(sessionId, `Wait ${marker}`);
    await vi.waitFor(
      () => expect(model.requests(marker)).toHaveLength(1),
      WAIT,
    );
    expect(await cancel()).toEqual({ cancelled: true });

    expect((await turn).stopReason).toBe('cancelled');
    expect(await cancel()).toEqual({ cancelled: false });
    await expect(
      daemon.request(PROMPT_CANCEL_METHOD, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  MID_TURN_SEND_NOW_METHOD,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const waiting = model.script(hang());
    const sentNow = model.script(reply('PONG'));
    const promptId = randomUUID();
    const turn = daemon.prompt(sessionId, `Wait ${waiting}`, promptId);
    await vi.waitFor(
      () => expect(model.requests(waiting)).toHaveLength(1),
      WAIT,
    );

    const text = `PING ${sentNow}`;
    const takeUndrained = queueMidTurn(daemon, sessionId, promptId, text);
    expect(
      await daemon.request(MID_TURN_SEND_NOW_METHOD, { sessionId }),
    ).toEqual({});

    // The model never finishes, so the child has to act: it takes the message
    // into this turn, or it ends the turn and the bridge prompts with it.
    const answered = turn.then((response) =>
      takeUndrained() ? daemon.prompt(sessionId, text) : response,
    );
    answered.catch(() => {});
    await vi.waitFor(() => expect(model.requests(sentNow)).toHaveLength(1), {
      timeout: daemon.waitMs,
    });
    expect((await answered).stopReason).toBe('end_turn');
    expect(daemon.answerText(sessionId)).toMatch(/PONG$/);
    await expect(
      daemon.request(MID_TURN_SEND_NOW_METHOD, {}),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionContinue,
  async ({ daemon, model }) => {
    const { sessionContinue } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    expect(await daemon.request(sessionContinue, { sessionId })).toEqual({
      accepted: false,
      interruption: 'none',
    });

    const marker = model.script(refuse());
    await expect(
      daemon.prompt(sessionId, `PING ${marker}`),
    ).rejects.toBeDefined();
    expect(await daemon.request(sessionContinue, { sessionId })).toEqual({
      accepted: true,
      interruption: 'interrupted_prompt',
    });
    // The user did not cancel this turn, so there is nothing to confirm.
    expect(
      await daemon.request(sessionContinue, {
        sessionId,
        confirmCancellation: randomUUID(),
      }),
    ).toEqual({ accepted: false, interruption: 'interrupted_prompt' });
    await expect(daemon.request(sessionContinue, {})).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.daemonToChildRequest(
  RESTRICTED_TURN_METHOD,
  async ({ daemon, model, project, runtimeDir }) => {
    const sessionId = await daemon.newSession();
    const restrictedTurn = (params: Params) =>
      daemon.request(RESTRICTED_TURN_METHOD, {
        sessionId,
        promptId: randomUUID(),
        cwd: project,
        runtimeBaseDir: runtimeDir,
        text: 'PING',
        ...params,
      });

    // The model gets tools under one of the ceilings only.
    for (const [ceiling, requests] of [
      [undefined, 0],
      ['deny-all-tools', 0],
      ['read-only-workspace', 1],
    ] as const) {
      const promptId = randomUUID();
      const marker = model.script(reply('PONG'));
      expect(
        await restrictedTurn({
          promptId,
          text: `PING ${marker}`,
          ...(ceiling && { ceiling }),
        }),
        ceiling,
      ).toEqual({
        sessionId,
        promptId,
        turnId: expect.stringMatching(/\S/),
        terminal: 'completed',
      });
      expect(model.requests(marker), ceiling).toHaveLength(requests);
    }

    for (const refused of [
      { cwd: path.dirname(project) },
      { runtimeBaseDir: project },
      { promptId: 'not-a-uuid' },
      { ceiling: 'none' },
      { unknown: true },
    ]) {
      await expect(
        restrictedTurn(refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  TURN_SKILL_LEASE_METHOD,
  async ({ daemon }) => {
    const sessionId = await daemon.newSession();
    const lease = (params: Params) =>
      daemon.request(TURN_SKILL_LEASE_METHOD, { sessionId, ...params });
    const prepare = { key: randomUUID(), action: 'prepareExtensions' };
    // The generation of a home where no extension was ever installed.
    const expectedExtensionGeneration = 0;

    expect(await lease({ ...prepare, expectedExtensionGeneration })).toEqual({
      extensionGeneration: expectedExtensionGeneration,
    });
    expect(await lease({ key: prepare.key, action: 'release' })).toEqual({});
    // The child does not have this one, so it cannot hold it.
    expect(
      await lease({
        key: randomUUID(),
        action: 'prepareExtensions',
        expectedExtensionGeneration: 41,
      }),
    ).toEqual({});

    for (const refused of [
      prepare,
      { ...prepare, expectedExtensionGeneration: -1 },
      { ...prepare, expectedExtensionGeneration, key: 'not-a-uuid' },
      { ...prepare, expectedExtensionGeneration, action: 'unknown' },
    ]) {
      await expect(
        lease(refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionTurnStatus,
  async ({ daemon, model }) => {
    const { sessionTurnStatus } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const status = (params: Params = {}) =>
      daemon.request(sessionTurnStatus, { sessionId, ...params });
    const none = { v: 1, sessionId, turnResult: null };
    expect(await status()).toEqual(none);

    const [completed, cancelled] = [randomUUID(), randomUUID()];
    const marker = model.script(reply('PONG'));
    await daemon.prompt(sessionId, `PING ${marker}`, completed);
    const waiting = model.script(hang());
    const turn = daemon.prompt(sessionId, `Wait ${waiting}`, cancelled);
    await vi.waitFor(
      () => expect(model.requests(waiting)).toHaveLength(1),
      WAIT,
    );
    await daemon.cancel(sessionId);
    await turn;

    expect(await status({ promptId: completed })).toMatchObject({
      v: 1,
      sessionId,
      turnResult: {
        promptId: completed,
        state: 'completed',
        stopReason: 'end_turn',
        endedAt: expect.any(Number),
        promptText: `PING ${marker}`,
        resultText: 'PONG',
      },
    });
    // Without an id it is the last turn.
    expect(await status()).toMatchObject({
      turnResult: { promptId: cancelled, state: 'cancelled' },
    });
    expect(await status({ promptId: randomUUID() })).toEqual(none);
    await expect(daemon.request(sessionTurnStatus, {})).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.childToDaemonRequest(
  MID_TURN_QUEUE_DRAIN_METHOD,
  async ({ daemon, model, project, act }) => {
    const file = path.join(project, 'note.txt');
    await writeFile(file, 'a note\n');
    const marker = model.script(act('readFile', { path: file }), reply('done'));
    const queued = `Also say hello ${randomUUID()}`;
    const sessionId = await daemon.newSession();
    const promptId = randomUUID();
    queueMidTurn(daemon, sessionId, promptId, queued);

    await daemon.prompt(sessionId, `Read the note ${marker}`, promptId);

    const params = await daemon.nextRequest(
      MID_TURN_QUEUE_DRAIN_METHOD,
      (request) =>
        request['sessionId'] === sessionId &&
        request['waitForUserInput'] !== true,
    );
    // The bridge answers a drain for any other prompt with an empty queue.
    expect([promptId, undefined]).toContain(params['promptId']);
    // After the tool ran, and not before, the model reads what was queued.
    const [before, after] = model
      .requests(marker)
      .map(({ messages }) => JSON.stringify(messages));
    expect(before).not.toContain(queued);
    expect(after).toContain(queued);
  },
);

conformance.childToDaemonRequest(
  MID_TURN_GOAL_HANDOFF_METHOD,
  async ({ daemon, model, project, act }) => {
    const sessionId = await daemon.newSession();
    // A message cannot join an answer that has started a tool call, so the
    // Goal's turn ends and the daemon sends the message as a prompt.
    const readFile = act('readFile', { path: path.join(project, 'none') });
    const marker = model.scriptQuoted(hang(readFile));
    await startGoal(daemon, sessionId, `Wait ${marker}`);
    const handoff = daemon.nextRequest(
      MID_TURN_GOAL_HANDOFF_METHOD,
      of(sessionId),
    );
    await Promise.all([
      handoff,
      vi
        .waitFor(() => expect(model.requests(marker)).toHaveLength(1), WAIT)
        .then(() => daemon.request(MID_TURN_SEND_NOW_METHOD, { sessionId }))
        .catch(() => {}),
    ]);
    await daemon.cancel(sessionId);
  },
);

conformance.childToDaemonRequest(
  START_TURN_METHOD,
  async ({ daemon, model, act }) => {
    const sessionId = await daemon.newSession();
    const promptId = randomUUID();
    const marker = model.script(
      act('runInBackground', { command: 'sleep 1' }),
      reply('done'),
    );
    await daemon.prompt(sessionId, `Run it ${marker}`, promptId);

    const start = await daemon.nextMessage(
      'request',
      START_TURN_METHOD,
      of(sessionId),
    );
    const request = start.params;

    // The bridge refuses the turn when one of these is missing.
    expect(request).toMatchObject({
      source: 'background_notification',
      turnId: expect.stringMatching(/^.{1,256}$/),
      taskId: expect.stringMatching(/^.{1,256}$/),
      kind: 'shell',
      startedAt: expect.any(Number),
    });
    expect([promptId, undefined]).toContain(request['afterPromptId']);
    const end = await daemon.nextMessage(
      'notification',
      CHILD_NOTIFICATIONS.endTurn,
      of(sessionId),
    );
    expect(end.params).toMatchObject({
      source: 'background_notification',
      turnId: request['turnId'],
      reason: 'end_turn',
    });
    expect(
      start.sequence,
      'turn start must arrive before turn end',
    ).toBeLessThan(end.sequence);
  },
);

conformance.childToDaemonRequest(
  PUBLISH_VIDEO_ARTIFACT_METHOD,
  async ({ daemon, model, project, act }) => {
    const sessionId = await daemon.newSession();
    daemon.answer(PUBLISH_VIDEO_ARTIFACT_METHOD, () => ({
      accepted: true,
      artifactId: 'artifact-1',
    }));
    const marker = model.script(
      act('generateVideo', { prompt: 'A cat' }),
      reply('done'),
    );
    await daemon.prompt(sessionId, `A video ${marker}`);

    const artifact = await daemon.nextRequest(
      PUBLISH_VIDEO_ARTIFACT_METHOD,
      of(sessionId),
    );

    const { taskId } = artifact['metadata'] as { taskId: string };
    expect(artifact).toMatchObject({
      turnId: expect.stringMatching(/./),
      toolCallId: expect.stringMatching(/./),
      mimeType: 'video/mp4',
      metadata: {
        taskId: expect.stringMatching(/^vid_[0-9a-f]{32}$/),
        role: 'video',
      },
    });
    const file = artifact['workspacePath'] as string;
    expect(file.startsWith(`generated-videos/${taskId}`)).toBe(true);
    expect((await stat(path.join(project, file))).size).toBe(
      artifact['sizeBytes'],
    );
  },
);

// One Goal turn. Its start and its end have to name the same turn, so the case
// of each also needs the other.
for (const [method, other] of [
  [START_TURN_METHOD, CHILD_NOTIFICATIONS.endTurn],
  [CHILD_NOTIFICATIONS.endTurn, START_TURN_METHOD],
] as const) {
  conformance.childToDaemonNotification(method, async ({ daemon }) => {
    const sessionId = await daemon.newSession();
    await startGoal(daemon, sessionId, 'Say ok');

    const target = await daemon.nextMessage(
      'notification',
      method,
      of(sessionId),
    );
    const { turnId } = target.params;
    const paired = await daemon.nextMessage(
      'notification',
      other,
      (params) => of(sessionId)(params) && params['turnId'] === turnId,
    );
    await daemon.cancel(sessionId);

    expect(turnId).toMatch(/^.{1,256}$/);
    const [start, end] =
      method === START_TURN_METHOD ? [target, paired] : [paired, target];
    expect(start.params['source']).toBe('goal');
    expect(end.params).toMatchObject({
      source: 'goal',
      reason: 'end_turn',
      promptId: expect.stringMatching(/./),
    });
    expect(
      start.sequence,
      'turn start must arrive before turn end',
    ).toBeLessThan(end.sequence);
  });
}

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.lastUserPrompt,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(reply('PONG'));

    await daemon.prompt(sessionId, `PING ${marker}`);

    const params = await daemon.nextNotification(
      CHILD_NOTIFICATIONS.lastUserPrompt,
      of(sessionId),
    );
    expect(params['v']).toBe(1);
    isoTime(params['timestamp']);
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.recency,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(reply('PONG'));

    await daemon.prompt(sessionId, `PING ${marker}`);

    const params = await daemon.nextNotification(
      CHILD_NOTIFICATIONS.recency,
      of(sessionId),
    );
    expect(params['v']).toBe(1);
    isoTime(params['timestamp']);
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.promptSuggestion,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(reply('PONG'));

    await daemon.prompt(sessionId, `PING ${marker}`);

    // The fake model suggests `ok`.
    const params = await daemon.nextNotification(
      CHILD_NOTIFICATIONS.promptSuggestion,
      of(sessionId),
    );
    expect(params).toMatchObject({ v: 1, promptId: expect.any(String) });
    const { suggestion, suggestions } = params as {
      suggestion: string;
      suggestions: string[];
    };
    expect([suggestion, ...suggestions].filter(Boolean)).toEqual(['ok']);
  },
);

conformance.childToDaemonNotification(
  RETRY_STATUS_NOTIFICATION_METHOD,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(busy());
    const turn = daemon.prompt(sessionId, `PING ${marker}`);
    const status = () =>
      daemon.nextNotification(RETRY_STATUS_NOTIFICATION_METHOD, of(sessionId));

    const waiting = await status();
    expect(waiting).toMatchObject({
      v: 1,
      active: true,
      attempt: 1,
      maxRetries: expect.any(Number),
      delayMs: 60_000,
      retryAt: expect.any(Number),
    });
    await daemon.cancel(sessionId);
    await turn;
    expect(await status()).toMatchObject({ v: 1, active: false });
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.terminalSequence,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(reply('PONG'));

    await daemon.prompt(sessionId, `PING ${marker}`);

    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.terminalSequence,
        of(sessionId),
      ),
    ).toMatchObject({ v: 1, terminalSequence: TERMINAL_SEQUENCE });
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.llmRequestDispatched,
  async ({ daemon, project, act, take }) => {
    const sessionId = await daemon.newSession();
    const before = Date.now();
    // Two model requests; the notification is about the first one.
    const { promptId } = await take(
      sessionId,
      act('readFile', { path: path.join(project, 'none') }),
    );
    const next = (withinMs?: number) =>
      daemon.nextNotification(
        CHILD_NOTIFICATIONS.llmRequestDispatched,
        of(sessionId),
        withinMs,
      );
    const params = await next();
    expect(params).toEqual({
      sessionId,
      promptId,
      dispatchedAtMs: expect.any(Number),
    });
    const time = params['dispatchedAtMs'] as number;
    expect(Number.isSafeInteger(time)).toBe(true);
    expect(time).toBeGreaterThanOrEqual(before);
    expect(time).toBeLessThanOrEqual(Date.now());
    await expect(next(0)).rejects.toThrow('no matching notification');
  },
);
