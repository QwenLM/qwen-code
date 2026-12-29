/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonMidTurnPlugin } from './daemon-mid-turn.js';

const DRAIN = 'craft/drainMidTurnQueue';
const S = 'session-1';
const PROMPT = 'prompt-1';
const text = (value: string) => ({ type: 'text', text: value });
const items = (...texts: string[]) => ({
  items: texts.map((value) => ({ content: [text(value)] })),
});

function setup(drain: () => Promise<Record<string, unknown>>) {
  const plugin = new DaemonMidTurnPlugin();
  const send = vi.fn(drain);
  const submitted: Array<{ uuid: string; content: unknown }> = [];
  const submit = vi.fn(async (_id: string, uuid: string, content: unknown) => {
    submitted.push({ uuid, content });
  });
  const recall = vi.fn((sessionId: string, commandUuid: string) =>
    plugin.onThreadEvent(sessionId, {
      kind: 'commandLifecycle',
      commandUuid,
      state: 'cancelled',
    }),
  );
  plugin.connect({ extMethod: send }, { isLive: () => true, submit, recall });
  const hooks = plugin.getHooks();
  const afterTool = (
    options: { agent_id?: string; signal?: AbortSignal } = {},
  ) =>
    hooks[0]!.action(
      {
        hook_event_name: 'PostToolUse',
        session_id: S,
        transcript_path: '/t.jsonl',
        cwd: '/work',
        ...(options.agent_id ? { agent_id: options.agent_id } : {}),
      },
      { signal: options.signal ?? new AbortController().signal },
    );
  return { plugin, hooks, send, submit, submitted, recall, afterTool };
}

describe('DaemonMidTurnPlugin', () => {
  afterEach(() => vi.useRealTimers());

  it('runs after every tool, failed or not, with hooks disabled', () => {
    const { hooks } = setup(async () => items());
    expect(hooks).toMatchObject([
      { event: 'PostToolUse', internal: true },
      { event: 'PostToolUseFailure', internal: true },
    ]);
    // A matcher would leave tools out.
    for (const hook of hooks) expect(hook.matcher).toBeUndefined();
  });

  it('submits what the daemon hands over, in order', async () => {
    const { afterTool, send, submitted } = setup(async () => items('a', 'b'));
    await afterTool();
    expect(send).toHaveBeenCalledExactlyOnceWith(DRAIN, { sessionId: S });
    expect(submitted.map(({ content }) => content)).toEqual([
      [text('a')],
      [text('b')],
    ]);
  });

  it('reads the plain messages of an older host', async () => {
    const { afterTool, submitted } = setup(async () => ({
      messages: ['a', ' '],
    }));
    await afterTool();
    expect(submitted.map(({ content }) => content)).toEqual([[text('a')]]);
  });

  it('converts attachments', async () => {
    const { afterTool, submitted } = setup(async () => ({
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
    await afterTool();
    expect(submitted[0]!.content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' },
      },
      text('@a.md\nA'),
      text('[Attachment could not be processed]'),
    ]);
  });

  it('does not ask for a sub-agent', async () => {
    const { afterTool, send } = setup(async () => items('a'));
    await afterTool({ agent_id: 'agent-1' });
    expect(send).not.toHaveBeenCalled();
  });

  it('stops asking a client without the method', async () => {
    const { afterTool, send } = setup(() => Promise.reject({ code: -32601 }));
    await afterTool();
    await afterTool();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps asking after another error', async () => {
    const { afterTool, send } = setup(() => Promise.reject({ code: -32603 }));
    await afterTool();
    await afterTool();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('stops asking a client that never answers', async () => {
    vi.useFakeTimers();
    const { afterTool, send } = setup(() => new Promise(() => {}));
    for (let i = 0; i < 4; i++) {
      const done = afterTool();
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
    }
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('submits a late answer at the next tool', async () => {
    vi.useFakeTimers();
    const late = Promise.withResolvers<Record<string, unknown>>();
    const replies = [late.promise, Promise.resolve(items('b'))];
    const { afterTool, submitted } = setup(() => replies.shift()!);
    const first = afterTool();
    await vi.advanceTimersByTimeAsync(2_000);
    await first;
    expect(submitted).toEqual([]);
    late.resolve(items('a'));
    await afterTool();
    expect(submitted.map(({ content }) => content)).toEqual([
      [text('a')],
      [text('b')],
    ]);
  });

  it('holds an answer that a cancel overtook', async () => {
    const reply = Promise.withResolvers<Record<string, unknown>>();
    const { plugin, afterTool, submit } = setup(() => reply.promise);
    const controller = new AbortController();
    const done = afterTool({ signal: controller.signal });
    controller.abort();
    await done;
    reply.resolve(items('a'));
    await reply.promise;
    expect(submit).not.toHaveBeenCalled();
    expect(plugin.takeHeld(S, PROMPT)).toEqual([text('a')]);
    expect(plugin.takeHeld(S, PROMPT)).toEqual([]);
  });

  it('submits nothing once the user cancels', async () => {
    const replies = [Promise.resolve(items('a')), new Promise<never>(() => {})];
    const { plugin, afterTool, submit } = setup(() => replies.shift()!);
    submit.mockRejectedValueOnce(new Error('busy'));
    await afterTool();
    submit.mockClear();
    const controller = new AbortController();
    const done = afterTool({ signal: controller.signal });
    controller.abort();
    await done;
    expect(submit).not.toHaveBeenCalled();
    expect(plugin.takeHeld(S, PROMPT)).toEqual([text('a')]);
  });

  it.each([
    ['a result', { kind: 'threadMessage', message: { type: 'result' } }],
    ['a failure', { kind: 'turnFailed' }],
  ])('takes back what the turn did not read before %s', async (_name, end) => {
    const { plugin, afterTool, submitted, recall } = setup(async () =>
      items('a', 'b'),
    );
    await afterTool();
    plugin.onThreadEvent(S, {
      kind: 'threadMessage',
      message: {
        type: 'command_lifecycle',
        command_uuid: submitted[0]!.uuid,
        state: 'started',
      },
    });
    plugin.onThreadEvent(S, end);
    expect(recall).toHaveBeenCalledExactlyOnceWith(S, submitted[1]!.uuid);
    expect(plugin.takeHeld(S, PROMPT)).toEqual([text('b')]);
  });

  it('submits a message again under a new uuid', async () => {
    const replies = [items('a'), items()];
    const { plugin, afterTool, submitted } = setup(
      async () => replies.shift()!,
    );
    await afterTool();
    plugin.onThreadEvent(S, { kind: 'turnFailed' });
    await afterTool();
    expect(submitted.map(({ content }) => content)).toEqual([
      [text('a')],
      [text('a')],
    ]);
    // The kernel ignores a uuid it has seen.
    expect(submitted[1]!.uuid).not.toBe(submitted[0]!.uuid);
  });

  it('holds a message the kernel refuses', async () => {
    const { plugin, afterTool, submit } = setup(async () => items('a'));
    submit.mockRejectedValueOnce(new Error('closed'));
    await afterTool();
    expect(plugin.takeHeld(S, PROMPT)).toEqual([text('a')]);
  });

  it('asks again once a client that seemed silent answers', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<Record<string, unknown>>();
    const { afterTool, send, submitted } = setup(() => slow.promise);
    const batch = Promise.all([afterTool(), afterTool(), afterTool()]);
    await vi.advanceTimersByTimeAsync(2_000);
    await batch;
    await afterTool();
    expect(send).toHaveBeenCalledTimes(3);
    slow.resolve(items());
    await slow.promise;
    send.mockResolvedValueOnce(items('a'));
    await afterTool();
    expect(send).toHaveBeenCalledTimes(4);
    expect(submitted.map(({ content }) => content)).toEqual([[text('a')]]);
  });

  it('leaves the messages with the daemon after an interrupted skill', async () => {
    const { hooks, send } = setup(async () => items('a'));
    const input = {
      hook_event_name: 'PostToolUseFailure',
      session_id: S,
      transcript_path: '/t.jsonl',
      cwd: '/work',
      is_interrupt: true,
    };
    await hooks[1]!.action(input, { signal: new AbortController().signal });
    expect(send).not.toHaveBeenCalled();
  });

  describe('a message that travels in a prompt', () => {
    async function inPrompt() {
      const all = setup(async () => items('a'));
      all.submit.mockRejectedValueOnce(new Error('busy'));
      await all.afterTool();
      expect(all.plugin.takeHeld(S, PROMPT)).toEqual([text('a')]);
      const report = (state: string) =>
        all.plugin.onThreadEvent(S, {
          kind: 'commandLifecycle',
          commandUuid: PROMPT,
          state,
        });
      return { ...all, report };
    }

    it('is held again when the prompt never starts', async () => {
      const { plugin, recall, report } = await inPrompt();
      report('queued');
      // The end of the previous turn must not take the prompt back.
      plugin.onThreadEvent(S, { kind: 'turnFailed' });
      expect(recall).not.toHaveBeenCalled();
      report('cancelled');
      expect(plugin.takeHeld(S, 'prompt-2')).toEqual([text('a')]);
    });

    it('is not sent twice once the prompt started', async () => {
      const { plugin, report } = await inPrompt();
      report('started');
      report('cancelled');
      expect(plugin.takeHeld(S, 'prompt-2')).toEqual([]);
    });
  });
});
