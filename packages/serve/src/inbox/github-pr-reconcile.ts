/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PrWatchObservation } from '../server/pr-watch-observation.js';
import type { PrWatchIdentity } from '../server/pr-watch-store.js';
import {
  headSha,
  repositoryKey,
  type GitHubPrObservation,
} from './github-pr-ingress.js';

interface Dependencies {
  repositories: Iterable<string>;
  read: (
    identity: PrWatchIdentity,
  ) => Promise<Pick<PrWatchObservation, 'state' | 'headSha'> | undefined>;
  observe: (event: GitHubPrObservation) => Promise<void>;
  onMerged?: (event: GitHubPrObservation) => Promise<void>;
  isClosed?: (repository: string, prNumber: number) => boolean;
  revivable?: (
    repository: string,
    prNumber: number,
    headSha: string,
  ) => boolean;
}

const snapshot = z.object({
  state: z.enum(['open', 'closed', 'merged']),
  headSha,
});

interface Admission {
  state: z.infer<typeof snapshot>['state'];
  kind: GitHubPrObservation['kind'];
  sha: string;
  done: Promise<void>;
}

function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > 4096) cache.delete(cache.keys().next().value!);
}

export function createGitHubPrReconciler({
  repositories,
  read,
  observe,
  onMerged = observe,
  isClosed,
  revivable,
}: Dependencies) {
  const allowed = new Set<string>();
  for (const repository of repositories) {
    const key = repositoryKey.parse(repository);
    if (allowed.has(key)) throw new Error('Ambiguous GitHub PR repository');
    allowed.add(key);
  }
  const deliveries = new Map<string, Promise<void>>();
  const last = new Map<string, Admission>();
  const reads = new Map<
    string,
    {
      started: number;
      completed: number;
      active: number;
      rejected: { sequence: number; headSha: string } | undefined;
    }
  >();

  async function reconcile(
    repository: string,
    prNumber: number,
    hook?: GitHubPrObservation,
  ) {
    const key = `${repository}#${prNumber}`;
    const cursor = reads.get(key) ?? {
      started: 0,
      completed: 0,
      active: 0,
      rejected: undefined,
    };
    reads.set(key, cursor);
    const sequence = ++cursor.started;
    cursor.active++;
    try {
      const slash = repository.indexOf('/');
      const current = snapshot.parse(
        await read({
          host: repository.slice(0, slash),
          repo: repository.slice(slash + 1),
          number: prNumber,
        }),
      );
      const closed = current.state !== 'open';
      const previous = last.get(key);
      // A rejected webhook still fences other heads, but cannot admit its own snapshot.
      if (
        sequence < cursor.completed ||
        (cursor.rejected &&
          sequence < cursor.rejected.sequence &&
          (closed || cursor.rejected.headSha !== current.headSha))
      )
        return previous?.done;
      if (
        !closed &&
        hook &&
        (hook.kind === 'pr_closed' || current.headSha !== hook.headSha)
      ) {
        if (!cursor.rejected || sequence > cursor.rejected.sequence)
          cursor.rejected = { sequence, headSha: current.headSha };
        return;
      }
      cursor.completed = sequence;
      const wasClosed =
        isClosed?.(repository, prNumber) ?? previous?.state === 'closed';
      const revive =
        !closed &&
        previous?.state === current.state &&
        previous.sha === current.headSha &&
        (revivable?.(repository, prNumber, current.headSha) ?? false);
      if (
        !(wasClosed && !closed) &&
        previous?.state === current.state &&
        previous.sha === current.headSha &&
        !(previous.kind === 'pr_reopened' && hook?.kind === 'pr_push') &&
        !revive
      ) {
        return previous.done;
      }
      const event: GitHubPrObservation = {
        repository,
        prNumber,
        kind: closed
          ? 'pr_closed'
          : (!hook && wasClosed) || hook?.kind === 'pr_reopened'
            ? 'pr_reopened'
            : 'pr_push',
        headSha: current.headSha,
        deliveryId: hook?.deliveryId ?? `poll:${randomUUID()}`,
      };
      const admission = {
        state: current.state,
        kind: event.kind,
        sha: current.headSha,
        done: current.state === 'merged' ? onMerged(event) : observe(event),
      };
      remember(last, key, admission);
      try {
        await admission.done;
      } catch (error) {
        if (last.get(key) === admission) last.delete(key);
        throw error;
      }
    } finally {
      if (--cursor.active === 0) reads.delete(key);
    }
  }

  return {
    async poll({ host, repo, number }: PrWatchIdentity) {
      const key = repositoryKey.safeParse(`${host}/${repo}`);
      if (
        !key.success ||
        !allowed.has(key.data) ||
        !Number.isSafeInteger(number) ||
        number <= 0
      )
        return;
      await reconcile(key.data, number);
    },
    async webhook(event: GitHubPrObservation) {
      if (!allowed.has(event.repository)) return false;
      const prior = deliveries.get(event.deliveryId);
      if (prior) {
        await prior;
        return true;
      }
      const pending = reconcile(event.repository, event.prNumber, event);
      remember(deliveries, event.deliveryId, pending);
      try {
        await pending;
        return true;
      } catch (error) {
        if (deliveries.get(event.deliveryId) === pending)
          deliveries.delete(event.deliveryId);
        throw error;
      }
    },
  };
}
