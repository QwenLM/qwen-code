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
  isClosed?: (repository: string, prNumber: number) => boolean;
  onMerged?: (event: GitHubPrObservation) => Promise<void>;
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
  order: number;
  state: z.infer<typeof snapshot>['state'];
  kind: GitHubPrObservation['kind'];
  sha: string;
  done: Promise<void>;
}

interface PrEntry {
  pending: Map<number, Admission>;
  accepted: Admission | undefined;
}

function latestAdmission(entry: PrEntry | undefined): Admission | undefined {
  let latest = entry?.accepted;
  if (entry) {
    for (const admission of entry.pending.values()) {
      if (!latest || admission.order > latest.order) latest = admission;
    }
  }
  return latest;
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
  isClosed,
  onMerged,
  revivable,
}: Dependencies) {
  const allowed = new Set<string>();
  for (const repository of repositories) {
    const key = repositoryKey.parse(repository.replace(/^www\./i, ''));
    if (allowed.has(key)) throw new Error('Ambiguous GitHub PR repository');
    allowed.add(key);
  }
  const deliveries = new Map<string, Promise<void>>();
  const last = new Map<string, PrEntry>();
  let nextOrder = 0;
  const reads = new Map<
    string,
    {
      started: number;
      completed: number;
      active: number;
      openHead: { sequence: number; headSha: string } | undefined;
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
      openHead: undefined,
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
      const resident = last.get(key);
      if (resident) remember(last, key, resident);
      const previous = latestAdmission(resident);
      const { openHead } = cursor;
      if (
        sequence < cursor.completed ||
        (openHead &&
          sequence < openHead.sequence &&
          (closed || openHead.headSha !== current.headSha))
      )
        return previous?.done;
      const staleHook =
        !closed &&
        hook &&
        (hook.kind === 'pr_closed' || current.headSha !== hook.headSha);
      const sameSnapshot =
        previous?.state === current.state && previous.sha === current.headSha;
      const wasClosed =
        isClosed?.(repository, prNumber) ?? previous?.state === 'closed';
      const reopened =
        !closed && (hook?.kind === 'pr_reopened' || (!hook && wasClosed));
      const confirmsReopen =
        !hook && sameSnapshot && previous.kind === 'pr_reopened';
      // These reads confirm the open head without consuming a matching push.
      if (staleHook || reopened || confirmsReopen) {
        if (!openHead || sequence > openHead.sequence) {
          if (openHead && openHead.headSha !== current.headSha)
            cursor.completed = Math.max(cursor.completed, openHead.sequence);
          cursor.openHead = { sequence, headSha: current.headSha };
        }
        if (staleHook) return;
      } else {
        cursor.completed = sequence;
      }
      if (previous?.state === 'merged') return previous.done;
      if (previous?.state === 'closed') {
        if (current.state === 'closed') return previous.done;
        const entry = last.get(key);
        if (
          current.state === 'merged' &&
          previous === entry?.accepted &&
          previous.state === 'closed'
        ) {
          const event: GitHubPrObservation = {
            repository,
            prNumber,
            kind: 'pr_closed',
            headSha: current.headSha,
            deliveryId: hook?.deliveryId ?? `poll:${randomUUID()}`,
          };
          const done = onMerged ? onMerged(event) : Promise.resolve();
          entry.accepted = {
            order: ++nextOrder,
            state: 'merged',
            kind: 'pr_closed',
            sha: current.headSha,
            done,
          };
          try {
            await done;
          } catch (error) {
            if (last.get(key)?.accepted?.done === done)
              last.get(key)!.accepted = previous;
            throw error;
          }
          return previous.done;
        }
      }
      const revive =
        !closed &&
        sameSnapshot &&
        (revivable?.(repository, prNumber, current.headSha) ?? false);
      if (
        !(wasClosed && !closed) &&
        sameSnapshot &&
        !(previous.kind === 'pr_reopened' && hook?.kind === 'pr_push') &&
        !revive
      ) {
        return previous.done;
      }
      const event: GitHubPrObservation = {
        repository,
        prNumber,
        kind: closed ? 'pr_closed' : reopened ? 'pr_reopened' : 'pr_push',
        headSha: current.headSha,
        deliveryId: hook?.deliveryId ?? `poll:${randomUUID()}`,
      };
      const admission: Admission = {
        order: ++nextOrder,
        state: current.state,
        kind: event.kind,
        sha: current.headSha,
        done:
          current.state === 'merged' && onMerged
            ? onMerged(event)
            : observe(event),
      };
      const entry = last.get(key) ?? {
        pending: new Map<number, Admission>(),
        accepted: undefined,
      };
      entry.pending.set(admission.order, admission);
      remember(last, key, entry);
      try {
        await admission.done;
        const currentEntry = last.get(key);
        if (currentEntry?.pending.delete(admission.order)) {
          if (
            !currentEntry.accepted ||
            admission.order > currentEntry.accepted.order
          ) {
            currentEntry.accepted = admission;
          }
        }
      } catch (error) {
        const currentEntry = last.get(key);
        if (
          currentEntry?.pending.delete(admission.order) &&
          currentEntry.pending.size === 0 &&
          !currentEntry.accepted
        ) {
          last.delete(key);
        }
        throw error;
      }
    } finally {
      if (--cursor.active === 0) reads.delete(key);
    }
  }

  return {
    async poll({ host, repo, number }: PrWatchIdentity) {
      const key = repositoryKey.safeParse(
        `${host.replace(/^www\./i, '')}/${repo}`,
      );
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
