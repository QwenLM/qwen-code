/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DaemonCapabilityMissingError,
  DaemonHttpError,
} from '@qwen-code/sdk/daemon';
import { expect, it, vi } from 'vitest';
import { DaemonUnavailableError } from '../../daemon/availability.js';
import { sendFollowUpBatch } from './sub-session-follow-up-batch';

it('refills one slot at a time, preserves order and stops only queued sends', async () => {
  const targets = Array.from({ length: 7 }, (_, i) => ({
    row: { key: String(i), label: String(i) },
    request: { prompt: 'check', targetSessionId: String(i) },
  }));
  const pending = targets.map(() =>
    Promise.withResolvers<{ sessionId: string }>(),
  );
  const send = vi.fn(
    ({ targetSessionId }) => pending[Number(targetSessionId)]!.promise,
  );
  const controller = new AbortController();
  const progress: string[][] = [];
  const done = sendFollowUpBatch(targets, send, controller.signal, (items) =>
    progress.push(items.map((item) => item.status)),
  );
  expect(send).toHaveBeenCalledTimes(4);
  pending[2]!.resolve({ sessionId: '2' });
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(5);
  expect(progress.at(-1)).toEqual([
    'sending',
    'sending',
    'success',
    'sending',
    'sending',
    'queued',
    'queued',
  ]);
  controller.abort();
  expect(progress.at(-1)?.slice(5)).toEqual(['unsent', 'unsent']);
  pending[0]!.reject(new TypeError('offline'));
  pending[1]!.reject(
    new DaemonHttpError(
      409,
      { code: 'sub_session_send_refused' },
      'may have received the prompt',
    ),
  );
  pending[3]!.reject(new DaemonHttpError(403, {}, 'denied'));
  pending[4]!.resolve({ sessionId: 'wrong' });
  expect((await done).map((item) => item.status)).toEqual([
    'unknown',
    'unknown',
    'success',
    'failure',
    'unknown',
    'unsent',
    'unsent',
  ]);
  expect(send).toHaveBeenCalledTimes(5);
});

it('matches canonicalized UUID responses without hiding other spelling changes', async () => {
  const targetId = 'ABCDEF00-0000-4000-8000-000000000001';
  const target = {
    row: { key: 'uuid', label: 'UUID' },
    request: { prompt: 'check', targetSessionId: targetId },
  };
  const signal = new AbortController().signal;
  const [success] = await sendFollowUpBatch(
    [target],
    async () => ({ sessionId: targetId.toLowerCase() }),
    signal,
    () => {},
  );
  expect(success?.status).toBe('success');
  const [mismatch] = await sendFollowUpBatch(
    [target],
    async () => ({ sessionId: 'ABCDEF00-0000-4000-8000-000000000002' }),
    signal,
    () => {},
  );
  expect(mismatch?.status).toBe('unknown');
  const [legacy] = await sendFollowUpBatch(
    [
      {
        row: { key: 'legacy', label: 'Legacy' },
        request: { prompt: 'check', targetSessionId: 'Task-A' },
      },
    ],
    async () => ({ sessionId: 'task-a' }),
    signal,
    () => {},
  );
  expect(legacy?.status).toBe('unknown');
  const [internal] = await sendFollowUpBatch(
    [
      {
        row: { key: 'internal', label: 'Internal' },
        request: {
          prompt: 'check',
          targetSessionId: 'ABCDEF00-0000-4000-8000-000000000001-agent-X',
        },
      },
    ],
    async () => ({
      sessionId: 'abcdef00-0000-4000-8000-000000000001-agent-X',
    }),
    signal,
    () => {},
  );
  expect(internal?.status).toBe('unknown');
  const [malformed] = await sendFollowUpBatch(
    [target],
    async () => ({ sessionId: undefined as unknown as string }),
    signal,
    () => {},
  );
  expect(malformed?.status).toBe('unknown');
});

it('keeps preflight and explicit HTTP rejections retryable', async () => {
  const target = {
    row: { key: 'preflight', label: 'Preflight' },
    request: { prompt: 'check', targetSessionId: 'child' },
  };
  const signal = new AbortController().signal;
  const [capability] = await sendFollowUpBatch(
    [target],
    async () => {
      throw new DaemonCapabilityMissingError(
        'session_sub_session_send_daemon',
        'missing',
      );
    },
    signal,
    () => {},
  );
  expect(capability?.status).toBe('failure');
  const [unavailable] = await sendFollowUpBatch(
    [target],
    async () => {
      throw new DaemonUnavailableError();
    },
    signal,
    () => {},
  );
  expect(unavailable?.status).toBe('failure');
  const cases: [number, 'failure' | 'unknown'][] = [
    [401, 'failure'],
    [404, 'failure'],
    [429, 'failure'],
    [501, 'failure'],
    [408, 'unknown'],
    [500, 'unknown'],
    [502, 'unknown'],
    [503, 'unknown'],
  ];
  for (const [status, expected] of cases) {
    const [item] = await sendFollowUpBatch(
      [target],
      async () => {
        throw new DaemonHttpError(status, {}, 'rejected');
      },
      signal,
      () => {},
    );
    expect(item?.status, `HTTP ${status}`).toBe(expected);
  }
});

it('treats linked capability preflight HTTP failures as unknown', async () => {
  const target = {
    row: { key: 'linked', label: 'Linked' },
    request: {
      prompt: 'check',
      daemon: 'devbox',
      workspace: '/ws/remote',
      targetSessionId: 'remote-child',
    },
  };
  const signal = new AbortController().signal;
  for (const status of [400, 401, 403, 404, 429, 501]) {
    const [item] = await sendFollowUpBatch(
      [target],
      async () => {
        throw new DaemonHttpError(status, {}, 'preflight failed');
      },
      signal,
      () => {},
    );
    expect(item?.status, `linked HTTP ${status}`).toBe('unknown');
  }
  const [missing] = await sendFollowUpBatch(
    [target],
    async () => {
      throw new DaemonCapabilityMissingError(
        'session_sub_session_send_daemon',
        'missing',
      );
    },
    signal,
    () => {},
  );
  expect(missing?.status).toBe('failure');
});

it('marks queued targets unsent when the signal is already aborted', async () => {
  const targets = Array.from({ length: 3 }, (_, i) => ({
    row: { key: String(i), label: String(i) },
    request: { prompt: 'check', targetSessionId: String(i) },
  }));
  const send = vi.fn(async () => ({ sessionId: 'unused' }));
  const controller = new AbortController();
  controller.abort();
  const done = await sendFollowUpBatch(
    targets,
    send,
    controller.signal,
    () => {},
  );
  expect(send).not.toHaveBeenCalled();
  expect(done.map((item) => item.status)).toEqual([
    'unsent',
    'unsent',
    'unsent',
  ]);
});
