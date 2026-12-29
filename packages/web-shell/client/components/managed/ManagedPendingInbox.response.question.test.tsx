// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  action,
  button,
  cleanup,
  click,
  decided,
  op,
  press,
  root,
  setup,
} from './managed-pending-inbox-test-harness';

afterEach(() => cleanup());

it.each(['forbidden', 'unknown', 'accepted', 'remount'])(
  'keeps structured answers visible after %s',
  async (failure) => {
    const { open, listPending, respond, confirmResponse, listSessions } =
      setup();
    const question = {
      kind: 'question' as const,
      sessionId: 'owner',
      actionId: 'a',
      functionCallId: 'ask',
      inputRevision: 1,
      policyRevision: 'hosted-user-question/1',
      toolName: 'ask_user_question',
      inboxResponseEligible: true,
      expiresAt: action.expiresAt,
      questions: [
        {
          id: 'q1',
          prompt: 'Which color?',
          multiple: false,
          required: true,
          allowText: true,
          options: [
            { id: 'q1o1', label: 'Red', description: 'Warm' },
            { id: 'q1o2', label: 'Blue', description: 'Cool' },
          ],
        },
      ],
    };
    listPending.mockResolvedValue([question]);
    respond
      .mockImplementationOnce(async (_, __, options) => {
        if (failure === 'forbidden') throw { status: 403 };
        if (failure === 'accepted') options.onAccepted?.(op);
        throw Error('offline');
      })
      .mockImplementationOnce(async (_, __, options) => {
        options.onAccepted?.(op);
        options.onSettlement?.(decided);
      });
    confirmResponse.mockImplementation(async (_, __, options) =>
      options.onSettlement?.(decided),
    );
    await open();
    await press('Blue');
    expect(respond).not.toHaveBeenCalled();
    await press('Submit');
    expect(document.body.textContent).toContain('Which color?');
    expect(
      document.querySelector('[data-web-shell-ask-option][aria-checked="true"]')
        ?.textContent,
    ).toContain('Blue');
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]?.[1]).toEqual({
      kind: 'question',
      answers: [{ questionId: 'q1', optionIds: ['q1o2'] }],
    });
    if (failure === 'forbidden') {
      expect(document.body.textContent).toContain('Workspace operator');
      expect(button('Submit').disabled).toBe(true);
      return;
    }
    if (failure === 'remount') {
      await act(async () => root.render(null));
      await open();
      expect(button('Try again')).toBeUndefined();
      expect(button('Submit').disabled).toBe(true);
      expect(document.body.textContent).toContain(
        'Open the session to retry or check its status.',
      );
      expect(document.body.textContent).not.toContain('Retry the same answers');
      await press('Submit');
      expect(respond).toHaveBeenCalledTimes(1);
      return;
    }
    if (failure === 'unknown') {
      await press('Try again');
      expect(respond).toHaveBeenCalledTimes(2);
      expect(respond.mock.calls[1]?.[2].idempotencyKey).toBe(
        respond.mock.calls[0]?.[2].idempotencyKey,
      );
    } else {
      await press('Check status');
      expect(respond).toHaveBeenCalledTimes(1);
      expect(confirmResponse).toHaveBeenCalledTimes(1);
    }
    expect(listSessions).toHaveBeenCalledTimes(2);
  },
);

it('preserves a typed free-text draft across a failed read and reopening', async () => {
  const { open, listPending } = setup();
  listPending.mockResolvedValue([
    {
      kind: 'question' as const,
      sessionId: 'owner',
      actionId: 'a',
      functionCallId: 'ask',
      inputRevision: 1,
      policyRevision: 'hosted-user-question/1',
      toolName: 'ask_user_question',
      inboxResponseEligible: true,
      expiresAt: action.expiresAt,
      questions: [
        {
          id: 'q1',
          prompt: 'Which color?',
          multiple: false,
          required: true,
          allowText: true,
          options: [
            { id: 'q1o1', label: 'Red', description: 'Warm' },
            { id: 'q1o2', label: 'Blue', description: 'Cool' },
          ],
        },
      ],
    },
  ]);
  const draftField = () =>
    document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'textarea, input[aria-label="Other answer"]',
    );
  await open();
  await press('Other answer');
  const input = draftField()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      'value',
    )?.set?.call(input, 'my long typed answer');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  listPending.mockRejectedValueOnce(Error('502'));
  await press('Submit');
  expect(document.body.textContent).toContain(
    'Pending requests could not be loaded.',
  );
  await press('Try again');
  expect(document.body.textContent).toContain('my long typed answer');
  await press('my long typed answer');
  expect(draftField()?.value).toBe('my long typed answer');
  await press('back');
  await click('[data-web-shell-managed-pending-open]');
  expect(document.body.textContent).toContain('my long typed answer');
  await press('my long typed answer');
  expect(draftField()?.value).toBe('my long typed answer');
});

it('stops the open detail draft timer after a question expires', async () => {
  const { open, listPending } = setup();
  listPending.mockResolvedValue([
    {
      kind: 'question' as const,
      sessionId: 'owner',
      actionId: 'a',
      functionCallId: 'ask',
      inputRevision: 1,
      policyRevision: 'hosted-user-question/1',
      toolName: 'ask_user_question',
      inboxResponseEligible: true,
      expiresAt: action.expiresAt,
      questions: [
        {
          id: 'q1',
          prompt: 'Which color?',
          multiple: false,
          required: true,
          allowText: true,
          options: [
            { id: 'q1o1', label: 'Red', description: 'Warm' },
            { id: 'q1o2', label: 'Blue', description: 'Cool' },
          ],
        },
      ],
    },
  ]);
  vi.useFakeTimers({ now: Date.now() });
  await open();
  const set = vi.spyOn(globalThis, 'setTimeout');
  try {
    const longTimers = () =>
      set.mock.calls.filter(
        ([, delay]) => typeof delay === 'number' && delay > 1000,
      ).length;
    const beforeDraft = longTimers();
    await press('Other answer');
    const input = document.querySelector<
      HTMLInputElement | HTMLTextAreaElement
    >('textarea, input[aria-label="Other answer"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        input instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'draft text');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(longTimers()).toBeGreaterThan(beforeDraft);
    await act(async () => {
      vi.advanceTimersByTime(action.expiresAt - Date.now() + 10);
    });
    expect(document.body.textContent).toContain(
      'The request you opened is unavailable.',
    );
    const afterExpiry = set.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(set.mock.calls.length).toBe(afterExpiry);
  } finally {
    set.mockRestore();
  }
});

it('stops the retry-answer expiry timer after the detail closes', async () => {
  const { open, listPending, respond } = setup();
  listPending.mockResolvedValue([
    {
      kind: 'question' as const,
      sessionId: 'owner',
      actionId: 'a',
      functionCallId: 'ask',
      inputRevision: 1,
      policyRevision: 'hosted-user-question/1',
      toolName: 'ask_user_question',
      inboxResponseEligible: true,
      expiresAt: action.expiresAt,
      questions: [
        {
          id: 'q1',
          prompt: 'Which color?',
          multiple: false,
          required: true,
          allowText: true,
          options: [
            { id: 'q1o1', label: 'Red', description: 'Warm' },
            { id: 'q1o2', label: 'Blue', description: 'Cool' },
          ],
        },
      ],
    },
  ]);
  respond.mockRejectedValueOnce(Error('offline'));
  vi.useFakeTimers({ now: Date.now() });
  await open();
  const set = vi.spyOn(globalThis, 'setTimeout');
  try {
    const longTimers = () =>
      set.mock.calls.filter(
        ([, delay]) => typeof delay === 'number' && delay > 1000,
      ).length;
    await press('Red');
    const beforeRetry = longTimers();
    await press('Submit');
    expect(respond).toHaveBeenCalledTimes(1);
    expect(longTimers()).toBeGreaterThan(beforeRetry);
    await press('back');
    await act(async () => {
      vi.advanceTimersByTime(action.expiresAt - Date.now() + 10);
    });
    const afterExpiry = set.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(set.mock.calls.length).toBe(afterExpiry);
  } finally {
    set.mockRestore();
  }
});

it('stops the parent draft expiry timer after the detail closes', async () => {
  const { open, listPending } = setup();
  listPending.mockResolvedValue([
    {
      kind: 'question' as const,
      sessionId: 'owner',
      actionId: 'a',
      functionCallId: 'ask',
      inputRevision: 1,
      policyRevision: 'hosted-user-question/1',
      toolName: 'ask_user_question',
      inboxResponseEligible: true,
      expiresAt: action.expiresAt,
      questions: [
        {
          id: 'q1',
          prompt: 'Which color?',
          multiple: false,
          required: true,
          allowText: true,
          options: [
            { id: 'q1o1', label: 'Red', description: 'Warm' },
            { id: 'q1o2', label: 'Blue', description: 'Cool' },
          ],
        },
      ],
    },
  ]);
  vi.useFakeTimers({ now: Date.now() });
  await open();
  const set = vi.spyOn(globalThis, 'setTimeout');
  try {
    const longTimers = () =>
      set.mock.calls.filter(
        ([, delay]) => typeof delay === 'number' && delay > 1000,
      ).length;
    const beforeDraft = longTimers();
    await press('Other answer');
    const input = document.querySelector<
      HTMLInputElement | HTMLTextAreaElement
    >('textarea, input[aria-label="Other answer"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        input instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'draft text');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(longTimers()).toBeGreaterThan(beforeDraft);
    await press('back');
    await click('[data-web-shell-managed-pending-open]');
    expect(document.body.textContent).toContain('draft text');
    await press('back');
    await act(async () => {
      vi.advanceTimersByTime(action.expiresAt - Date.now() + 10);
    });
    const afterExpiry = set.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(set.mock.calls.length).toBe(afterExpiry);
  } finally {
    set.mockRestore();
  }
});
