/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { expect, it, vi } from 'vitest';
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
