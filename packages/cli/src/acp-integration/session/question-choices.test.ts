/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  interactionMetaFields,
  toPermissionOptions,
} from './permissionUtils.js';
import { SessionPermissionQueue } from './session-permission-queue.js';

const color = {
  question: 'Which color?',
  header: 'Color',
  multiSelect: false,
  options: [
    { label: 'Red', description: 'Warm' },
    { label: 'Blue', description: 'Cool' },
  ],
};
const drinks = {
  question: 'Which drinks?',
  header: 'Drinks',
  multiSelect: true,
  options: ['Tea', 'Water', 'Coffee'].map((label) => ({
    label,
    description: label,
  })),
};
const cancel = 'Cancel and reply in chat';

function setup(questions = [color, drinks], rich = false) {
  const details = {
    type: 'ask_user_question' as const,
    questions,
    title: 'Ask',
    onConfirm: vi.fn(),
  };
  const params: RequestPermissionRequest = {
    sessionId: 'session',
    _meta: { goalTurnId: 'turn' },
    toolCall: {
      toolCallId: 'question',
      rawInput: { questions },
      _meta: interactionMetaFields(details),
    },
    options: toPermissionOptions(details),
  };
  const queue = new SessionPermissionQueue(rich);
  const requestPermission = vi.fn<AgentSideConnection['requestPermission']>();
  const controller = new AbortController();
  const settled = vi.fn();
  const run = (request = params) =>
    queue.run({ requestPermission }, request, controller.signal, settled);
  return { run, requestPermission, controller, settled, params };
}

function select(
  params: RequestPermissionRequest,
  name: string,
): RequestPermissionResponse {
  const optionId = params.options.find(
    (option) => option.name === name,
  )!.optionId;
  return { outcome: { outcome: 'selected', optionId } };
}

describe('ACP question choices', () => {
  it('keeps one queue slot and returns indexed answers in option order', async () => {
    const { run, requestPermission, settled } = setup();
    const picks = ['Blue', 'Coffee', 'Tea', 'Done', 'Allow'];
    requestPermission.mockImplementation(async (params) =>
      select(params, picks.shift()!),
    );
    const result = run();
    const other = run({
      sessionId: 'session',
      toolCall: { toolCallId: 'other' },
      options: [
        { name: 'Allow', optionId: 'proceed_once', kind: 'allow_once' },
      ],
    });
    await expect(result).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      answers: { 0: 'Blue', 1: 'Tea, Coffee' },
    });
    await other;
    expect(settled).toHaveBeenCalledTimes(2);
    const calls: RequestPermissionRequest[] = requestPermission.mock.calls.map(
      ([request]) => request,
    );
    expect(calls.map((c) => c.toolCall.toolCallId)).toEqual([
      'question',
      'question',
      'question',
      'question',
      'other',
    ]);
    expect(calls[0]).toMatchObject({
      sessionId: 'session',
      _meta: { goalTurnId: 'turn' },
      toolCall: {
        title: color.question,
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: expect.stringContaining('Blue — Cool'),
            },
          },
        ],
      },
      options: [
        { name: 'Red', kind: 'allow_once' },
        { name: 'Blue', kind: 'allow_once' },
        { name: cancel, kind: 'reject_once' },
      ],
    });
    expect(calls[0].toolCall.rawInput).toBeUndefined();
    expect(calls[0].toolCall._meta?.['qwenQuestions']).toBeUndefined();
    expect(calls[1].options.map((o) => o.name)).toEqual([
      'Tea',
      'Water',
      'Coffee',
      cancel,
    ]);
    expect(calls[2].options.map((o) => o.name)).toEqual([
      'Tea',
      'Water',
      'Done',
      cancel,
    ]);
    expect(JSON.stringify(calls[2].toolCall.content)).toContain(
      'Selected: Coffee',
    );
  });

  it('finishes automatically on the last choice and ignores client-supplied answers', async () => {
    const { run, requestPermission } = setup([{ ...color, multiSelect: true }]);
    const picks = ['Blue', 'Red'];
    requestPermission.mockImplementation(async (params) => ({
      ...select(params, picks.shift()!),
      answers: { 0: 'spoof' },
    }));
    await expect(run()).resolves.toMatchObject({ answers: { 0: 'Red, Blue' } });
    expect(requestPermission).toHaveBeenCalledTimes(2);
  });

  it.each(['cancelled', 'selected'])(
    'drops partial answers on %s cancellation',
    async (kind) => {
      const { run, requestPermission } = setup();
      requestPermission
        .mockImplementationOnce(async (p) => select(p, 'Blue'))
        .mockImplementationOnce(async (p) =>
          kind === 'selected'
            ? select(p, cancel)
            : { outcome: { outcome: 'cancelled' } },
        );
      await expect(run()).resolves.toEqual({
        outcome: { outcome: 'cancelled' },
      });
      expect(requestPermission).toHaveBeenCalledTimes(2);
    },
  );

  it('distinguishes answer labels from questionnaire actions', async () => {
    const { run, requestPermission } = setup([
      {
        ...drinks,
        options: ['Tea', 'Done', cancel].map((label) => ({
          label,
          description: label,
        })),
      },
    ]);
    const picks = ['Tea', 'Answer “Done”', 'Done'];
    requestPermission.mockImplementation(async (p) =>
      select(p, picks.shift()!),
    );
    await expect(run()).resolves.toMatchObject({ answers: { 0: 'Tea, Done' } });
    expect(requestPermission.mock.calls[1][0].options).toMatchObject([
      { name: 'Answer “Done”' },
      { name: `Answer “${cancel}”` },
      { name: 'Done' },
      { name: cancel },
    ]);
  });

  it('rejects a permission approval in place of a choice', async () => {
    const { run, requestPermission } = setup();
    requestPermission.mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await expect(run()).rejects.toThrow('Unrecognized question option');
    expect(requestPermission).toHaveBeenCalledOnce();
  });

  it('rejects stale IDs even for a choice still offered', async () => {
    const { run, requestPermission } = setup([drinks]);
    requestPermission
      .mockImplementationOnce(async (p) => select(p, 'Water'))
      .mockImplementationOnce(async () =>
        select(requestPermission.mock.calls[0][0], 'Tea'),
      );
    await expect(run()).rejects.toThrow('Unrecognized question option');
    expect(requestPermission).toHaveBeenCalledTimes(2);
  });

  it('stops on transport failure and restarts a reissued call at the first question', async () => {
    const { run, requestPermission } = setup();
    requestPermission
      .mockImplementationOnce(async (p) => select(p, 'Red'))
      .mockRejectedValueOnce(new Error('disconnected'))
      .mockImplementationOnce(async (p) => select(p, cancel));
    await expect(run()).rejects.toThrow('disconnected');
    await run();
    expect(requestPermission.mock.calls.map(([p]) => p.toolCall.title)).toEqual(
      [color.question, drinks.question, color.question],
    );
  });

  it('ignores late selections after abort and settles only once', async () => {
    const { run, requestPermission, controller, settled } = setup();
    let reply!: (response: RequestPermissionResponse) => void;
    requestPermission.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    const result = run();
    await vi.waitFor(() => expect(requestPermission).toHaveBeenCalledOnce());
    controller.abort(new Error('stop'));
    await expect(result).rejects.toThrow('stop');
    reply(select(requestPermission.mock.calls[0][0], 'Red'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
  });

  it('passes the original form and custom answer through for rich clients', async () => {
    const { run, params, requestPermission } = setup([color], true);
    const response = { ...select(params, 'Submit'), answers: { 0: 'Violet' } };
    requestPermission.mockResolvedValue(response);
    await expect(run()).resolves.toBe(response);
    expect(requestPermission.mock.calls[0][0]).toBe(params);
    expect(params.toolCall._meta?.['qwenQuestions']).toEqual([color]);
  });
});
