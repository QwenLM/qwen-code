/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_CHANNEL_DELIVERY_TEXT_LENGTH } from '../../runtime/channel-delivery.js';
import { SessionChannelDeliveries } from './session-channel-deliveries.js';

const CHAIN = 'session########cron1';
const target = { channelName: 'dingtalk', type: 'chat' as const, id: 'chat-1' };
const delivery = { taskId: 'task-1', firedAt: 2_000, targets: [target] };
const fire = { source: 'scheduled', target, taskId: 'task-1', firedAt: 2_000 };

describe('SessionChannelDeliveries', () => {
  const submit = vi.fn();
  const pending = new Set<string>();
  let cronTurnActive = false;
  let deliveries: SessionChannelDeliveries;

  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const settle = async () => {
    deliveries.settleRuns();
    await flush();
  };

  beforeEach(() => {
    submit.mockReset().mockResolvedValue({});
    pending.clear();
    cronTurnActive = false;
    deliveries = new SessionChannelDeliveries({
      submit,
      hasPendingWork: (chain) => pending.has(chain),
      isCronTurnActive: () => cronTurnActive,
    });
  });

  it('sends one message when nothing outlives the first turn', async () => {
    deliveries.submitScheduledRun(CHAIN, delivery, 'all done');
    await settle();

    expect(submit).toHaveBeenCalledExactlyOnceWith({
      ...fire,
      deliveryId: 'task-1:2000',
      text: 'all done',
    });
    expect(deliveries.owesLastReply(CHAIN)).toBe(false);
  });

  it('sends the first reply at once and the later ones after the work settles', async () => {
    pending.add(CHAIN);
    deliveries.submitScheduledRun(CHAIN, delivery, 'waiting for the batch');
    await flush();
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      ...fire,
      deliveryId: 'task-1:2000',
      text: 'waiting for the batch',
      stage: 'interim',
    });

    deliveries.recordReply(CHAIN, 'one of two finished');
    await settle();
    expect(submit).toHaveBeenCalledTimes(1);

    deliveries.recordReply(CHAIN, '72 rows verified');
    pending.clear();
    await settle();
    await settle();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith({
      ...fire,
      deliveryId: 'task-1:2000:final',
      text: 'one of two finished\n\n72 rows verified',
      stage: 'final',
      replyStarts: ['one of two finished\n\n'.length],
    });
  });

  it("keeps only the latest progress of each recurring job's checks", async () => {
    pending.add(CHAIN);
    deliveries.submitScheduledRun(CHAIN, delivery, 'waiting');
    deliveries.recordReply(CHAIN, 'a: 10%', 'job-a');
    deliveries.recordReply(CHAIN, 'b: 20%', 'job-b');
    deliveries.recordReply(CHAIN, 'upload finished');
    deliveries.recordReply(CHAIN, 'a: 72 rows verified', 'job-a');
    deliveries.recordReply(CHAIN, 'a: already reported, loop stopped');
    pending.clear();
    await settle();

    const { text, replyStarts } = submit.mock.calls[1]![0];
    const replies = [
      'b: 20%',
      'upload finished',
      'a: 72 rows verified',
      'a: already reported, loop stopped',
    ];
    expect(text).toBe(replies.join('\n\n'));
    expect(replyStarts.map((start: number) => text.slice(start))).toEqual(
      [1, 2, 3].map((first) => replies.slice(first).join('\n\n')),
    );
  });

  it('drops the oldest text when the later replies exceed the limit', async () => {
    pending.add(CHAIN);
    deliveries.submitScheduledRun(CHAIN, delivery, 'waiting');
    deliveries.recordReply(
      CHAIN,
      'x'.repeat(MAX_CHANNEL_DELIVERY_TEXT_LENGTH - 10),
    );
    deliveries.recordReply(CHAIN, '72 rows verified');
    deliveries.recordReply(CHAIN, 'timer stopped');
    pending.clear();
    await settle();

    const { text, replyStarts } = submit.mock.calls[1]![0];
    expect(text).toHaveLength(MAX_CHANNEL_DELIVERY_TEXT_LENGTH);
    expect(text.endsWith('x\n\n72 rows verified\n\ntimer stopped')).toBe(true);
    expect(replyStarts.map((start: number) => text.slice(start))).toEqual([
      '72 rows verified\n\ntimer stopped',
      'timer stopped',
    ]);
  });

  it.each([
    { name: 'drops a split emoji', prefix: '😀', retained: '' },
    { name: 'keeps an intact emoji', prefix: 'x😀', retained: '😀' },
  ])(
    '$name at the limit and keeps the reply offsets valid',
    async ({ prefix, retained }) => {
      const report = 'Verified 13 rows.';
      const remark = 'Timer has ended.';
      const suffix = `\n\n${report}\n\n${remark}`;
      const padding = 'x'.repeat(
        MAX_CHANNEL_DELIVERY_TEXT_LENGTH + 1 - prefix.length - suffix.length,
      );
      pending.add(CHAIN);
      deliveries.submitScheduledRun(CHAIN, delivery, 'waiting');
      deliveries.recordReply(CHAIN, prefix + padding);
      deliveries.recordReply(CHAIN, report);
      deliveries.recordReply(CHAIN, remark);
      pending.clear();
      deliveries.settleRuns();
      await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));

      const { text, replyStarts } = submit.mock.calls[1]![0];
      const expected = retained + padding + suffix;
      expect(text).toHaveLength(expected.length);
      expect(text).toBe(expected);
      expect(replyStarts.map((start: number) => text.slice(start))).toEqual([
        `${report}\n\n${remark}`,
        remark,
      ]);
    },
  );

  it('waits for the interim batch before submitting its final batch', async () => {
    let release!: () => void;
    submit.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    pending.add(CHAIN);
    const targets = [target, { ...target, channelName: 'feishu' }];
    deliveries.submitScheduledRun(CHAIN, { ...delivery, targets }, 'waiting');
    await flush();
    deliveries.recordReply(CHAIN, 'verified');
    pending.clear();
    await settle();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(deliveries.owesLastReply(CHAIN)).toBe(false);

    release();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ targets, stage: 'final', text: 'verified' }),
    );
  });

  it('sends nothing more when no later turn replied', async () => {
    pending.add(CHAIN);
    deliveries.submitScheduledRun(CHAIN, delivery, 'started a server');
    deliveries.recordReply(CHAIN, '  \n');
    pending.clear();
    await settle();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(deliveries.owesLastReply(CHAIN)).toBe(false);
  });

  it('waits for a cron turn, which may be the wakeup of the run', async () => {
    pending.add(CHAIN);
    deliveries.submitScheduledRun(CHAIN, delivery, 'checking again later');
    pending.clear();
    cronTurnActive = true;
    await settle();
    expect(deliveries.owesLastReply(CHAIN)).toBe(true);

    deliveries.recordReply(CHAIN, 'the check passed');
    cronTurnActive = false;
    await settle();
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: 'the check passed', stage: 'final' }),
    );
  });

  it('leaves work queued in the same tick as a completion time to be seen', async () => {
    pending.add(CHAIN);
    deliveries.submitScheduledRun(CHAIN, delivery, 'waiting');
    deliveries.recordReply(CHAIN, 'half done');
    pending.clear();
    deliveries.settleRuns();
    pending.add(CHAIN);
    await flush();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(deliveries.owesLastReply(CHAIN)).toBe(true);
  });

  it('keeps overlapping runs of one task apart', async () => {
    const later = 'session########cron2';
    pending.add(CHAIN).add(later);
    deliveries.submitScheduledRun(CHAIN, delivery, 'first waiting');
    deliveries.submitScheduledRun(
      later,
      { ...delivery, firedAt: 3_000 },
      'second waiting',
    );
    deliveries.recordReply(later, 'second done');
    pending.delete(later);
    await settle();
    deliveries.recordReply(CHAIN, 'first done');
    pending.delete(CHAIN);
    await settle();

    expect(
      submit.mock.calls.slice(2).map(([p]) => [p.deliveryId, p.text]),
    ).toEqual([
      ['task-1:3000:final', 'second done'],
      ['task-1:2000:final', 'first done'],
    ]);
  });

  it('ignores replies from work no scheduled run owns', async () => {
    deliveries.recordReply(undefined, 'chat');
    deliveries.recordReply('session########prompt', 'chat');
    await settle();
    expect(submit).not.toHaveBeenCalled();
  });
});
