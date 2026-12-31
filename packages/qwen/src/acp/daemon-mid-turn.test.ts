/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InterTurnDrainScope } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonMidTurnController } from './daemon-mid-turn.js';

const DRAIN = 'craft/drainMidTurnQueue';
const S = 'session-1';
const PROMPT = 'prompt-1';
const text = (value: string) => ({ type: 'text', text: value });
const items = (...texts: string[]) => ({
  items: texts.map((value) => ({ content: [text(value)] })),
});

function setup(
  drain: () => Promise<Record<string, unknown>>,
  options: { live?: () => boolean } = {},
) {
  const controller = new DaemonMidTurnController();
  const send = vi.fn(drain);
  const submitted: Array<{ uuid: string; content: unknown }> = [];
  const submit = vi.fn(async (_id: string, uuid: string, content: unknown) => {
    submitted.push({ uuid, content });
  });
  const recall = vi.fn((sessionId: string, commandUuid: string) =>
    controller.onThreadEvent(sessionId, {
      kind: 'commandLifecycle',
      commandUuid,
      state: 'cancelled',
    }),
  );
  controller.connect(
    { extMethod: send },
    { isLive: options.live ?? (() => true), submit, recall },
  );
  const beforeDrain = (
    overrides: Partial<InterTurnDrainScope> = {},
  ): Promise<void> =>
    controller.beforeInterTurnDrain({
      sessionId: S,
      isSubagent: false,
      signal: new AbortController().signal,
      ...overrides,
    });
  return { controller, send, submit, submitted, recall, beforeDrain };
}

describe('DaemonMidTurnController', () => {
  afterEach(() => vi.useRealTimers());

  it('submits what the daemon hands over, in order', async () => {
    const { beforeDrain, send, submitted } = setup(async () => items('a', 'b'));
    await beforeDrain();
    expect(send).toHaveBeenCalledExactlyOnceWith(DRAIN, { sessionId: S });
    expect(submitted.map(({ content }) => content)).toEqual([
      [text('a')],
      [text('b')],
    ]);
  });

  it('reads the plain messages of an older host', async () => {
    const { beforeDrain, submitted } = setup(async () => ({
      messages: ['a', ' '],
    }));
    await beforeDrain();
    expect(submitted.map(({ content }) => content)).toEqual([[text('a')]]);
  });

  it('converts attachments', async () => {
    const { beforeDrain, submitted } = setup(async () => ({
      items: [
        {
          content: [
            { type: 'image', mimeType: 'image/png', data: 'AAAA' },
            { type: 'resource', resource: { uri: 'a.md', text: 'A' } },
            { type: 'audio', mimeType: 'audio/wav', data: 'AAAA' },
          ],
        },
      ],
    }));
    await beforeDrain();
    expect(submitted[0]!.content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' },
      },
      text('@a.md\nA'),
      text('[Attachment could not be processed]'),
    ]);
  });

  // User-facing subagents (agentId set) and internal forks (agentId unset,
  // e.g. forked skills / background helpers) are distinct kernel paths that
  // both share the root sessionId and set isSubagent=true; neither may pull
  // the main session's queued messages.
  it.each([
    [
      'user-facing subagent with agentId',
      { isSubagent: true, agentId: 'agent-1' },
    ],
    ['internal fork without agentId', { isSubagent: true }],
  ])('does not ask for a %s', async (_label, scope) => {
    const { beforeDrain, send } = setup(async () => items('a'));
    await beforeDrain(scope);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not ask when the session is closed or not live', async () => {
    const { beforeDrain, send } = setup(async () => items('a'), {
      live: () => false,
    });
    await beforeDrain();
    expect(send).not.toHaveBeenCalled();
  });

  // Also covers interrupted forked skills: the forked child runs with
  // isSubagent=true (skipped above), and an interrupted parent turn exits
  // before prepareRequest with an aborted signal, so the old
  // PostToolUseFailure(is_interrupt=true) path is unreachable by construction.
  it('does not ask when the turn signal is already aborted', async () => {
    const { beforeDrain, send } = setup(async () => items('a'));
    const abort = new AbortController();
    abort.abort();
    await beforeDrain({ signal: abort.signal });
    expect(send).not.toHaveBeenCalled();
  });

  it('does not ask while send-now is in flight and resumes afterward', async () => {
    const { controller, beforeDrain, send, submitted } = setup(async () =>
      items('a'),
    );
    controller.beginSendNow(S);
    await beforeDrain();
    expect(send).not.toHaveBeenCalled();

    controller.endSendNow(S);
    await beforeDrain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(submitted.map(({ content }) => content)).toEqual([[text('a')]]);
  });

  it('holds an answer when send-now starts while the drain request is in flight', async () => {
    const reply = Promise.withResolvers<Record<string, unknown>>();
    const { controller, beforeDrain, submit } = setup(() => reply.promise);
    const pending = beforeDrain();
    controller.beginSendNow(S);
    reply.resolve(items('a'));
    await pending;
    controller.endSendNow(S);

    expect(submit).not.toHaveBeenCalled();
    expect(controller.takeHeld(S, PROMPT)).toEqual([text('a')]);
  });

  it('stops asking a client without the method', async () => {
    const { beforeDrain, send } = setup(() => Promise.reject({ code: -32601 }));
    await beforeDrain();
    await beforeDrain();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps asking after another error', async () => {
    const { beforeDrain, send } = setup(() => Promise.reject({ code: -32603 }));
    await beforeDrain();
    await beforeDrain();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('stops asking a client that never answers', async () => {
    vi.useFakeTimers();
    const { beforeDrain, send } = setup(() => new Promise(() => {}));
    for (let i = 0; i < 4; i++) {
      const done = beforeDrain();
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
    }
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('submits a late answer at the next tool batch', async () => {
    vi.useFakeTimers();
    const late = Promise.withResolvers<Record<string, unknown>>();
    const replies = [late.promise, Promise.resolve(items('b'))];
    const { beforeDrain, submitted } = setup(() => replies.shift()!);
    const first = beforeDrain();
    await vi.advanceTimersByTimeAsync(2_000);
    await first;
    expect(submitted).toEqual([]);
    late.resolve(items('a'));
    await beforeDrain();
    expect(submitted.map(({ content }) => content)).toEqual([
      [text('a')],
      [text('b')],
    ]);
  });

  it('holds an answer that a cancel overtook', async () => {
    const reply = Promise.withResolvers<Record<string, unknown>>();
    const { controller, beforeDrain, submit } = setup(() => reply.promise);
    const abort = new AbortController();
    const done = beforeDrain({ signal: abort.signal });
    abort.abort();
    await done;
    reply.resolve(items('a'));
    await reply.promise;
    expect(submit).not.toHaveBeenCalled();
    expect(controller.takeHeld(S, PROMPT)).toEqual([text('a')]);
    expect(controller.takeHeld(S, PROMPT)).toEqual([]);
  });

  it('submits nothing once the user cancels', async () => {
    const replies = [Promise.resolve(items('a')), new Promise<never>(() => {})];
    const { controller, beforeDrain, submit } = setup(() => replies.shift()!);
    submit.mockRejectedValueOnce(new Error('busy'));
    await beforeDrain();
    submit.mockClear();
    const abort = new AbortController();
    const done = beforeDrain({ signal: abort.signal });
    abort.abort();
    await done;
    expect(submit).not.toHaveBeenCalled();
    expect(controller.takeHeld(S, PROMPT)).toEqual([text('a')]);
  });

  it.each([
    ['a result', { kind: 'threadMessage', message: { type: 'result' } }],
    ['a failure', { kind: 'turnFailed' }],
  ])('takes back what the turn did not read before %s', async (_name, end) => {
    const { controller, beforeDrain, submitted, recall } = setup(async () =>
      items('a', 'b'),
    );
    await beforeDrain();
    controller.onThreadEvent(S, {
      kind: 'threadMessage',
      message: {
        type: 'command_lifecycle',
        command_uuid: submitted[0]!.uuid,
        state: 'started',
      },
    });
    controller.onThreadEvent(S, end);
    expect(recall).toHaveBeenCalledExactlyOnceWith(S, submitted[1]!.uuid);
    expect(controller.takeHeld(S, PROMPT)).toEqual([text('b')]);
  });

  it('submits a message again under a new uuid', async () => {
    const replies = [items('a'), items()];
    const { controller, beforeDrain, submitted } = setup(
      async () => replies.shift()!,
    );
    await beforeDrain();
    controller.onThreadEvent(S, { kind: 'turnFailed' });
    await beforeDrain();
    expect(submitted.map(({ content }) => content)).toEqual([
      [text('a')],
      [text('a')],
    ]);
    // The kernel ignores a uuid it has seen.
    expect(submitted[1]!.uuid).not.toBe(submitted[0]!.uuid);
  });

  it('holds a message the kernel refuses', async () => {
    const { controller, beforeDrain, submit } = setup(async () => items('a'));
    submit.mockRejectedValueOnce(new Error('closed'));
    await beforeDrain();
    expect(controller.takeHeld(S, PROMPT)).toEqual([text('a')]);
  });

  it('asks again once a client that seemed silent answers', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<Record<string, unknown>>();
    const { beforeDrain, send, submitted } = setup(() => slow.promise);
    const batch = Promise.all([beforeDrain(), beforeDrain(), beforeDrain()]);
    await vi.advanceTimersByTimeAsync(2_000);
    await batch;
    await beforeDrain();
    expect(send).toHaveBeenCalledTimes(3);
    slow.resolve(items());
    await slow.promise;
    send.mockResolvedValueOnce(items('a'));
    await beforeDrain();
    expect(send).toHaveBeenCalledTimes(4);
    expect(submitted.map(({ content }) => content)).toEqual([[text('a')]]);
  });

  it('drops session state on clearSession and ignores late replies even if reopened', async () => {
    let live = true;
    const reply = Promise.withResolvers<Record<string, unknown>>();
    const { controller, beforeDrain } = setup(() => reply.promise, {
      live: () => live,
    });
    const abort = new AbortController();
    const pending = beforeDrain({ signal: abort.signal });
    live = false;
    controller.clearSession(S);
    abort.abort();
    await pending;
    // Reopening the same session id must not inherit the old generation's reply.
    live = true;
    reply.resolve(items('a'));
    await reply.promise;
    expect(controller.takeHeld(S, PROMPT)).toEqual([]);
  });

  it('does not resurrect held messages when a session closes mid-submit', async () => {
    let live = true;
    const gate = Promise.withResolvers<void>();
    const { controller, beforeDrain, submit } = setup(
      async () => items('a', 'b'),
      { live: () => live },
    );
    submit.mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error('session closed');
    });
    const draining = beforeDrain();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    live = false;
    controller.clearSession(S);
    gate.reject(new Error('session closed'));
    await draining;
    expect(submit).toHaveBeenCalledTimes(1);
    expect(controller.takeHeld(S, PROMPT)).toEqual([]);
  });

  it('preserves order when a cancel interrupts a multi-message submit alongside a late reply', async () => {
    vi.useFakeTimers();
    const late = Promise.withResolvers<Record<string, unknown>>();
    const replies = [late.promise, Promise.resolve(items('a', 'b'))];
    const { controller, beforeDrain, submit } = setup(() => replies.shift()!);
    const first = beforeDrain();
    await vi.advanceTimersByTimeAsync(2_000);
    await first;

    const abort = new AbortController();
    const submitGate = Promise.withResolvers<void>();
    submit.mockImplementationOnce(async () => {
      await submitGate.promise;
    });
    const second = beforeDrain({ signal: abort.signal });
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    // A late reply arrives while 'a' is being submitted, then the turn cancels
    // before 'b' is submitted. 'b' must stay ahead of the later reply 'c'.
    late.resolve(items('c'));
    await late.promise;
    abort.abort();
    submitGate.resolve();
    await second;

    expect(controller.takeHeld(S, PROMPT)).toEqual([text('b'), text('c')]);
  });

  describe('a message that travels in a prompt', () => {
    async function inPrompt() {
      const all = setup(async () => items('a'));
      all.submit.mockRejectedValueOnce(new Error('busy'));
      await all.beforeDrain();
      expect(all.controller.takeHeld(S, PROMPT)).toEqual([text('a')]);
      const report = (state: string) =>
        all.controller.onThreadEvent(S, {
          kind: 'commandLifecycle',
          commandUuid: PROMPT,
          state,
        });
      return { ...all, report };
    }

    it('is held again when the prompt never starts', async () => {
      const { controller, recall, report } = await inPrompt();
      report('queued');
      // The end of the previous turn must not take the prompt back.
      controller.onThreadEvent(S, { kind: 'turnFailed' });
      expect(recall).not.toHaveBeenCalled();
      report('cancelled');
      expect(controller.takeHeld(S, 'prompt-2')).toEqual([text('a')]);
    });

    it('is not sent twice once the prompt started', async () => {
      const { controller, report } = await inPrompt();
      report('started');
      report('cancelled');
      expect(controller.takeHeld(S, 'prompt-2')).toEqual([]);
    });
  });
});
