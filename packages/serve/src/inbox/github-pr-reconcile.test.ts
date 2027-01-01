/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { GitHubPrObservation } from './github-pr-ingress.js';
import { createGitHubPrReconciler } from './github-pr-reconcile.js';

const identity = { host: 'github.com', repo: 'Org/Repo', number: 12 };
const repository = 'github.com/org/repo';
const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const push = {
  repository,
  prNumber: 12,
  kind: 'pr_push',
  headSha: a,
  deliveryId: randomUUID(),
} as const;
const close = { ...push, deliveryId: randomUUID(), kind: 'pr_closed' } as const;
const open = { state: 'open', headSha: a } as const;
const merged = { state: 'merged', headSha: b } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fixture() {
  const observe = vi
    .fn<(event: GitHubPrObservation) => Promise<void>>()
    .mockResolvedValue(undefined);
  const read = vi
    .fn<Parameters<typeof createGitHubPrReconciler>[0]['read']>()
    .mockResolvedValue(open);
  return {
    observe,
    read,
    ...createGitHubPrReconciler({ repositories: [repository], read, observe }),
  };
}

it('converges both sources and permits a return to a prior SHA only after authoritative confirmation', async () => {
  const { poll, webhook, read, observe } = fixture();
  await webhook(push);
  await poll(identity);
  read.mockResolvedValue({ ...open, headSha: b });
  await poll(identity);
  await webhook({ ...push, deliveryId: randomUUID() });
  await webhook(close);
  await poll(identity);
  read.mockResolvedValue(open);
  await poll(identity);
  expect(read).toHaveBeenCalledWith({ ...identity, repo: 'org/repo' });
  expect(observe.mock.calls.map(([event]) => event.headSha)).toEqual([a, b, a]);
});

it('rejects stale webhook candidates even without an in-memory baseline', async () => {
  const { webhook, read, observe } = fixture();
  read.mockResolvedValue({ ...open, headSha: b });
  await webhook(push);
  await webhook(close);
  expect(observe).not.toHaveBeenCalled();
});

it.each([b, 'c'.repeat(40)])(
  'keeps only a delayed push matching the newer authoritative head %s when rejecting stale A',
  async (headSha) => {
    const { webhook, read, observe } = fixture();
    const slow = deferred<{ state: 'open'; headSha: string }>();
    read
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue({ ...open, headSha });
    const latest = { ...push, deliveryId: randomUUID(), headSha: b };
    const pending = webhook(latest);
    await webhook(push);
    expect(observe).not.toHaveBeenCalled();
    slow.resolve({ ...open, headSha: b });
    await pending;
    expect(observe.mock.calls).toEqual(headSha === b ? [[latest]] : []);
  },
);

it('does not let a rejected hook undo an intervening close fence', async () => {
  const { webhook, read, observe } = fixture();
  const slow = deferred<typeof open>();
  read
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce({ ...open, state: 'closed' });
  const pending = webhook(push);
  await webhook(close);
  await webhook({ ...push, headSha: b, deliveryId: randomUUID() });
  slow.resolve(open);
  await pending;
  expect(observe.mock.calls).toEqual([[close]]);
});

it('repairs missed close and reopen, including the same SHA', async () => {
  const { poll, webhook, read, observe } = fixture();
  await poll(identity);
  read.mockResolvedValue({ ...open, state: 'closed' });
  await poll(identity);
  await webhook(close);
  read.mockResolvedValue(open);
  await poll(identity);
  expect(observe.mock.calls.map(([event]) => event.kind)).toEqual([
    'pr_push',
    'pr_closed',
    'pr_reopened',
  ]);
  expect(
    new Set(observe.mock.calls.map(([event]) => event.deliveryId)).size,
  ).toBe(3);
});

it('re-admits a push following a reopen even at the same SHA', async () => {
  const { poll, webhook, read, observe } = fixture();
  await poll(identity);
  read.mockResolvedValue({ ...open, state: 'closed' });
  await poll(identity);
  read.mockResolvedValue(open);
  await poll(identity);
  const followUp = { ...push, deliveryId: randomUUID() };
  await webhook(followUp);
  expect(observe.mock.calls.map(([event]) => event.kind)).toEqual([
    'pr_push',
    'pr_closed',
    'pr_reopened',
    'pr_push',
  ]);
  expect(observe).toHaveBeenLastCalledWith(followUp);
});

it.each(['webhook', 'poll'])(
  'keeps a delayed push when a faster poll confirms a %s reopen',
  async (source) => {
    const { poll, webhook, read, observe } = fixture();
    read.mockResolvedValueOnce({ ...open, state: 'closed' });
    await webhook(close);
    const headSha = source === 'webhook' ? a : b;
    if (source === 'webhook') {
      await webhook({ ...push, kind: 'pr_reopened', deliveryId: randomUUID() });
    }
    const current = { ...open, headSha };
    const slow = deferred<typeof current>();
    read.mockReturnValueOnce(slow.promise).mockResolvedValue(current);
    const update = { ...push, headSha };
    const pending = webhook(update);
    await poll(identity);
    slow.resolve(current);
    await pending;
    expect(observe).toHaveBeenLastCalledWith(update);
    await webhook(update);
    await poll(identity);
    expect(observe.mock.calls).toEqual([
      [close],
      [expect.objectContaining({ kind: 'pr_reopened', headSha })],
      [update],
    ]);
  },
);

it.each([false, true])(
  'fences a push behind a different reopened head (later stale close: %s)',
  async (staleClose) => {
    const { poll, webhook, read, observe } = fixture();
    const slow = deferred<typeof open>();
    read
      .mockResolvedValueOnce({ ...open, state: 'closed' })
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ ...open, headSha: b });
    await webhook(close);
    const pending = webhook(push);
    await poll(identity);
    if (staleClose) await webhook({ ...close, deliveryId: randomUUID() });
    slow.resolve(open);
    await pending;
    expect(observe.mock.calls).toEqual([
      [close],
      [expect.objectContaining({ kind: 'pr_reopened', headSha: b })],
    ]);
  },
);

it('fences a push that started before a close even if the same head reopens', async () => {
  const { poll, webhook, read, observe } = fixture();
  const slow = deferred<typeof open>();
  read
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce({ ...open, state: 'closed' });
  const pending = webhook(push);
  await webhook(close);
  await poll(identity);
  slow.resolve(open);
  await pending;
  expect(observe.mock.calls.map(([event]) => event.kind)).toEqual([
    'pr_closed',
    'pr_reopened',
  ]);
});

it('fences a delayed open read after a newer terminal observation', async () => {
  const { poll, webhook, read, observe } = fixture();
  const slow = deferred<typeof open>();
  read.mockReturnValueOnce(slow.promise).mockResolvedValue(merged);
  const pending = poll(identity);
  await webhook(close);
  slow.resolve(open);
  await pending;
  expect(observe.mock.calls).toEqual([[{ ...close, headSha: b }]]);
});

it('does not queue a close behind an unresolved ordinary admission or another read', async () => {
  const { poll, webhook, read, observe } = fixture();
  const admission = deferred<void>();
  const started = deferred<void>();
  observe.mockImplementationOnce(() => {
    started.resolve();
    return admission.promise;
  });
  const pending = webhook(push);
  await started.promise;
  const slow = deferred<typeof merged>();
  read.mockResolvedValueOnce(merged).mockReturnValueOnce(slow.promise);
  const terminal = webhook(close);
  const later = poll(identity);
  await terminal;
  expect(observe).toHaveBeenLastCalledWith({ ...close, headSha: b });
  admission.resolve();
  slow.resolve(merged);
  await Promise.all([pending, later]);
  expect(observe).toHaveBeenCalledTimes(2);
});

it('restores the last admitted state when an observation fails and allows retry', async () => {
  const { poll, read, observe } = fixture();
  await poll(identity);
  read.mockResolvedValue({ ...open, state: 'closed' });
  await poll(identity);
  read.mockResolvedValue(open);
  observe.mockRejectedValueOnce(new Error('reopen failed'));
  await expect(poll(identity)).rejects.toThrow('reopen failed');
  read.mockResolvedValue({ ...open, state: 'closed' });
  await poll(identity);
  expect(observe).toHaveBeenCalledTimes(3);
  read.mockResolvedValue(open);
  await poll(identity);
  expect(observe).toHaveBeenCalledTimes(4);
  expect(observe.mock.calls.map(([event]) => event.kind)).toEqual([
    'pr_push',
    'pr_closed',
    'pr_reopened',
    'pr_reopened',
  ]);
});

it('restores only successful admissions after concurrent observation failures', async () => {
  let readCalls = 0;
  const read = vi.fn(async () => {
    readCalls += 1;
    if (readCalls === 2) return { ...open, state: 'closed' as const };
    return open;
  });
  const first = deferred<void>();
  const second = deferred<void>();
  let observeCalls = 0;
  const observe = vi.fn((_event: GitHubPrObservation) => {
    observeCalls += 1;
    if (observeCalls === 1) return first.promise;
    if (observeCalls === 2) return second.promise;
    return Promise.resolve();
  });
  const { poll, webhook } = createGitHubPrReconciler({
    repositories: [repository],
    read,
    observe,
  });
  const firstPoll = poll(identity);
  await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
  const closeWebhook = webhook(close);
  await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(2));
  first.reject(new Error('push observe failed'));
  await expect(firstPoll).rejects.toThrow('push observe failed');
  second.reject(new Error('close observe failed'));
  await expect(closeWebhook).rejects.toThrow('close observe failed');
  await poll(identity);
  expect(observe).toHaveBeenCalledTimes(3);
  expect(observe.mock.calls[2]![0]).toMatchObject({ kind: 'pr_push' });
});

it('falls back to a newer pending admission after a later observation fails', async () => {
  let readCalls = 0;
  const read = vi.fn<Parameters<typeof createGitHubPrReconciler>[0]['read']>(
    async () => {
      readCalls += 1;
      if (readCalls === 1) return open;
      if (readCalls === 2) return { ...open, state: 'closed' };
      if (readCalls === 3) return { state: 'merged', headSha: a };
      return { ...open, state: 'closed' };
    },
  );
  const pendingClose = deferred<void>();
  const pendingMerged = deferred<void>();
  let observeCalls = 0;
  const observe = vi.fn((_event: GitHubPrObservation) => {
    observeCalls += 1;
    if (observeCalls === 2) return pendingClose.promise;
    if (observeCalls === 3) return pendingMerged.promise;
    return Promise.resolve();
  });
  const { poll } = createGitHubPrReconciler({
    repositories: [repository],
    read,
    observe,
  });
  await poll(identity);
  const closePoll = poll(identity);
  await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(2));
  const mergedPoll = poll(identity);
  await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(3));
  pendingMerged.reject(new Error('merged observe failed'));
  await expect(mergedPoll).rejects.toThrow('merged observe failed');
  const duplicateClosePoll = poll(identity);
  await Promise.resolve();
  expect(observe).toHaveBeenCalledTimes(3);
  pendingClose.resolve();
  await Promise.all([closePoll, duplicateClosePoll]);
  expect(observe).toHaveBeenCalledTimes(3);
});

it('does not revive a pending admission after its cache entry was evicted', async () => {
  let prOneReads = 0;
  const read = vi.fn<Parameters<typeof createGitHubPrReconciler>[0]['read']>(
    async ({ number }) => {
      if (number !== 1) return open;
      prOneReads += 1;
      if (prOneReads === 1) return open;
      if (prOneReads === 2) return { state: 'merged', headSha: a };
      return open;
    },
  );
  const pendingOpen = deferred<void>();
  let prOneObserves = 0;
  const observe = vi.fn<(event: GitHubPrObservation) => Promise<void>>(
    (event) => {
      if (event.prNumber !== 1) return Promise.resolve();
      prOneObserves += 1;
      return prOneObserves === 1 ? pendingOpen.promise : Promise.resolve();
    },
  );
  const { poll } = createGitHubPrReconciler({
    repositories: [repository],
    read,
    observe,
  });
  const firstPoll = poll({ ...identity, number: 1 });
  await vi.waitFor(() => expect(prOneObserves).toBe(1));
  await poll({ ...identity, number: 1 });
  for (let number = 2; number <= 4097; number++) {
    await poll({ ...identity, number });
  }
  pendingOpen.resolve();
  await firstPoll;
  await poll({ ...identity, number: 1 });
  expect(prOneObserves).toBe(3);
});

it('accepts a SHA-256 64-hex head SHA from authoritative snapshots', async () => {
  const sha256 = 'd'.repeat(64);
  const { poll, read, observe } = fixture();
  read.mockResolvedValue({ ...open, headSha: sha256 });
  await poll(identity);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(observe.mock.calls[0]![0]).toMatchObject({
    kind: 'pr_push',
    headSha: sha256,
  });
});

it('refreshes recency on poll so an active PR survives cache pressure', async () => {
  const { poll, observe } = fixture();
  await poll(identity);
  for (let number = 1000; number < 5096; number++) {
    await poll({ ...identity, number });
    if ((number - 1000) % 512 === 511) await poll(identity);
  }
  await poll(identity);
  expect(
    observe.mock.calls.filter(([event]) => event.prNumber === identity.number),
  ).toHaveLength(1);
});

it('does not re-emit close when a closed PR head moves', async () => {
  const { poll, read, observe } = fixture();
  read.mockResolvedValue({ ...open, state: 'closed' });
  await poll(identity);
  read.mockResolvedValue({ ...open, state: 'closed', headSha: b });
  await poll(identity);
  expect(observe).toHaveBeenCalledTimes(1);
});

it('admits a merged snapshot while a close observation is pending', async () => {
  const { poll, read, observe } = fixture();
  const pendingClose = deferred<void>();
  let observeCalls = 0;
  observe.mockImplementation(() => {
    observeCalls += 1;
    return observeCalls === 2 ? pendingClose.promise : Promise.resolve();
  });
  await poll(identity);
  read.mockResolvedValue({ ...open, state: 'closed' });
  const closing = poll(identity);
  await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(2));
  read.mockResolvedValue(merged);
  await poll(identity);
  expect(observe.mock.calls.map(([event]) => event.kind)).toEqual([
    'pr_push',
    'pr_closed',
    'pr_closed',
  ]);
  pendingClose.resolve();
  await closing;
});

it('does not synthesize merged terminal state behind newer pending admissions', async () => {
  const { poll, read, observe } = fixture();
  await poll(identity);
  read.mockResolvedValue({ ...open, state: 'closed' });
  await poll(identity);
  const pendingReopen = deferred<void>();
  const pendingClose = deferred<void>();
  observe
    .mockImplementationOnce(() => pendingReopen.promise)
    .mockImplementationOnce(() => pendingClose.promise);
  read.mockResolvedValue(open);
  const reopenPoll = poll(identity);
  await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(3));
  read.mockResolvedValue({ ...open, state: 'closed' });
  const closePoll = poll(identity);
  await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(4));
  read.mockResolvedValue({ ...merged, headSha: a });
  const mergedPoll = poll(identity);
  await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(5));
  await mergedPoll;
  pendingClose.reject(new Error('close failed'));
  await expect(closePoll).rejects.toThrow('close failed');
  pendingReopen.resolve();
  await reopenPoll;
});

it('records a closed-to-merged transition as terminal without a duplicate close', async () => {
  const { poll, read, observe } = fixture();
  read.mockResolvedValue({ ...open, state: 'closed' });
  await poll(identity);
  read.mockResolvedValue({ ...merged, headSha: a });
  await poll(identity);
  read.mockResolvedValue(open);
  await poll(identity);
  expect(observe).toHaveBeenCalledTimes(1);
});

it('keeps a merged observation terminal', async () => {
  const { poll, read, observe } = fixture();
  read.mockResolvedValue({ state: 'merged', headSha: a });
  await poll(identity);
  read.mockResolvedValue(open);
  await poll(identity);
  read.mockResolvedValue({ ...open, state: 'closed' });
  await poll(identity);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(observe.mock.calls[0]![0]).toMatchObject({
    kind: 'pr_closed',
    headSha: a,
  });
});

it('normalizes a leading www. on allowlist repositories', async () => {
  const read = vi.fn(async () => ({ state: 'open' as const, headSha: a }));
  const observe = vi.fn(async () => {});
  const { webhook, poll } = createGitHubPrReconciler({
    repositories: ['www.github.com/Org/Repo'],
    read,
    observe,
  });
  await expect(webhook(push)).resolves.toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledTimes(1);
  await poll(identity);
  expect(read).toHaveBeenCalledTimes(2);
  expect(observe).toHaveBeenCalledTimes(1);
  await poll({ ...identity, host: 'www.github.com' });
  expect(read).toHaveBeenCalledTimes(3);
  expect(observe).toHaveBeenCalledTimes(1);
});

it('keeps delivery deduplication bounded to 4096 entries', async () => {
  const { webhook, read, observe } = fixture();
  const deliveries = Array.from({ length: 4097 }, () => randomUUID());
  for (const deliveryId of deliveries) {
    await webhook({ ...push, deliveryId });
  }
  expect(read).toHaveBeenCalledTimes(4097);
  expect(observe).toHaveBeenCalledTimes(1);
  await webhook({ ...push, deliveryId: deliveries[0] });
  expect(read).toHaveBeenCalledTimes(4098);
  expect(observe).toHaveBeenCalledTimes(1);
});

it('fails closed on unavailable or malformed snapshots and allows retries', async () => {
  const { poll, webhook, read, observe } = fixture();
  await poll({ ...identity, host: 'other.example' });
  await poll({ ...identity, number: -1 });
  expect(read).not.toHaveBeenCalled();
  read
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({ ...open, headSha: 'bad' });
  await expect(webhook(push)).rejects.toThrow();
  await expect(poll(identity)).rejects.toThrow();
  expect(observe).not.toHaveBeenCalled();
  await Promise.all([webhook(push), webhook(push)]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(observe).toHaveBeenCalledExactlyOnceWith(push);
});
