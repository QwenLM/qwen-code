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
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
