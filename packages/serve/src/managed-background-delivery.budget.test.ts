/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  BackgroundDeliveryRun,
  WorkerOutboxBudget,
} from './managed-background-delivery.js';

const LINE = 'x'.repeat(1024 * 1024);

describe('the outbox budget that the runs of one worker share', () => {
  let budget: WorkerOutboxBudget;

  beforeEach(() => {
    budget = new WorkerOutboxBudget();
  });

  const newRun = (id: string) =>
    new BackgroundDeliveryRun(id, '1', 'monitor_run', budget);

  const write = (run: BackgroundDeliveryRun, sequence: number, line = LINE) =>
    run.enqueueObservation(sequence, [line], null, []);

  const settle = () => new Promise((resolve) => setImmediate(resolve));

  /** Runs nobody reads: 63 entries leave no room for another of 1 MiB. */
  async function fillWorker(): Promise<BackgroundDeliveryRun[]> {
    const runs = Array.from({ length: 9 }, (_, index) =>
      newRun(`full-${index}`),
    );
    for (const run of runs) {
      for (let sequence = 1; sequence <= 7; sequence++) {
        expect(await write(run, sequence)).toBe(true);
      }
    }
    expect(budget.hasRoom(1024 * 1024)).toBe(false);
    return runs;
  }

  it('takes one entry of a run while others fill the worker, and then waits for its reader', async () => {
    await fillWorker();
    const late = newRun('late');
    expect(await write(late, 1)).toBe(true);
    let taken = false;
    const second = write(late, 2).then((result) => (taken = result));
    await settle();
    expect(taken).toBe(false);

    // Its own reader is enough for it to go on, whatever the others hold.
    await late.pullForStage({ afterSeq: 1, ackThrough: 1 });
    await second;
    expect(taken).toBe(true);
  });

  it('lets a waiting run go on when another one is read', async () => {
    const runs = await fillWorker();
    const late = newRun('late');
    await write(late, 1);
    const waiting = [write(late, 2), write(late, 3)];
    await settle();
    expect(late.pendingCount).toBe(1);

    for (const run of runs) {
      await run.pullForStage({ afterSeq: 7, ackThrough: 7 });
    }
    expect(await Promise.all(waiting)).toEqual([true, true]);
  });

  it('gives freed room to one waiting run only', async () => {
    const [reader] = await fillWorker();
    const waiting = [newRun('first'), newRun('second')];
    for (const run of waiting) {
      await write(run, 1, 'small');
      void write(run, 2);
    }
    await settle();
    await reader!.pullForStage({ afterSeq: 1, ackThrough: 1 });
    await settle();
    expect(waiting.map((run) => run.pendingCount)).toEqual([2, 1]);
  });

  it('gives freed room to every waiting run that fits', async () => {
    const [reader] = await fillWorker();
    const waiting = [newRun('first'), newRun('second')];
    for (const run of waiting) {
      await write(run, 1, 'small');
      void write(run, 2);
    }
    await settle();
    expect(waiting.map((run) => run.pendingCount)).toEqual([1, 1]);
    await reader!.pullForStage({ afterSeq: 7, ackThrough: 7 });
    await settle();
    expect(waiting.map((run) => run.pendingCount)).toEqual([2, 2]);
  });

  it('keeps the last output of a stopped run while others fill the worker', async () => {
    await fillWorker();
    const stopped = newRun('stopped');
    await write(stopped, 1);
    const last = write(stopped, 2);
    stopped.requestStop();
    expect(await last).toBe(true);
    // Its own budget still holds.
    const more = await Promise.all(
      Array.from({ length: 7 }, (_, index) => write(stopped, index + 3)),
    );
    expect(more.filter((kept) => !kept)).toHaveLength(2);
  });

  it('gets the room of a closed run back', async () => {
    const runs = await fillWorker();
    for (const run of runs) run.close();
    expect(budget.hasRoom(64 * 1024 * 1024)).toBe(true);
  });
});
