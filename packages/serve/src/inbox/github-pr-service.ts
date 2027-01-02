/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { normalizeGitHubPrTask } from './events.js';
import {
  createGitHubPrExecutor,
  type GitHubPrExecutorDeps,
} from './github-pr-executor.js';
import { pinPrGeneration } from './github-pr-generation.js';
import { repositoryKey } from './github-pr-ingress.js';
import { createGitHubPrReconciler } from './github-pr-reconcile.js';
import { GitHubPrScheduler } from './github-pr-scheduler.js';

export async function startGitHubPrService(
  deps: GitHubPrExecutorDeps & {
    file: string;
    secret: string;
    read: Parameters<typeof createGitHubPrReconciler>[0]['read'];
  },
) {
  const { settings, read, file, secret } = deps;
  if (settings.enabled !== true) return;
  const review = settings.actions?.review;
  const model = review?.modelServiceId;
  if (
    !secret.trim() ||
    !deps.prepareIsolation ||
    (settings.queuePolicy ?? 'latest-head-wins') !== 'latest-head-wins' ||
    settings.actions?.['verify-pr']?.enabled === true ||
    review?.enabled !== true ||
    typeof model !== 'string' ||
    !model ||
    model !== model.trim() ||
    model.length > 256
  )
    throw new Error('Invalid GitHub PR task configuration');
  const workspaces = new Map<string, string>();
  for (const [name, id] of Object.entries(settings.repositories ?? {})) {
    const parsed = repositoryKey.safeParse(name);
    if (
      !parsed.success ||
      !parsed.data.startsWith('github.com/') ||
      workspaces.has(parsed.data) ||
      typeof id !== 'string' ||
      !/^[\w.-]{1,160}$/.test(id)
    )
      throw new Error('Invalid GitHub PR workspace mapping');
    workspaces.set(parsed.data, id);
  }
  if (!workspaces.size) throw new Error('Missing GitHub PR repository');
  const executor = createGitHubPrExecutor(deps);
  const running = new Set<Promise<void>>();
  const sessions = new Map<string, () => boolean>();
  const scheduler = await GitHubPrScheduler.recover({
    file,
    maxConcurrentTasks: settings.maxConcurrentTasks ?? 1,
    async run(task, signal, onSession) {
      const { workspaceId } = task.payload;
      const lookup = () =>
        deps.workspaceRegistry.getEntryByWorkspaceId(workspaceId);
      const generation = lookup()?.current;
      const sameGeneration = generation && pinPrGeneration(generation);
      let sessionId: string | undefined;
      const worker = executor.run(task, signal, async (id) => {
        await onSession(id);
        sessionId = id;
        sessions.set(id, () => {
          const entry = lookup();
          return (
            scheduler.isCurrent(task.taskId) &&
            entry?.state === 'active' &&
            !entry.internal &&
            sameGeneration?.(entry.current) === true &&
            entry.current?.runtime.trusted === true
          );
        });
      });
      running.add(worker);
      try {
        await worker;
      } finally {
        if (sessionId) sessions.delete(sessionId);
        running.delete(worker);
      }
    },
    async recheck({ payload, modelServiceId }, signal) {
      const { repository, workspaceId, action, prNumber, headSha } = payload;
      if (
        action !== 'review' ||
        workspaces.get(repository) !== workspaceId ||
        model !== modelServiceId
      )
        return 'blocked';
      const current = await read({
        host: 'github.com',
        repo: repository.slice('github.com/'.length),
        number: prNumber,
      });
      signal.throwIfAborted();
      if (current?.state === 'closed' || current?.state === 'merged')
        return current.state;
      if (current?.state !== 'open' || !current.headSha) return 'blocked';
      return current.headSha === headSha ? 'current' : 'stale';
    },
  });
  const reconciler = createGitHubPrReconciler({
    repositories: workspaces.keys(),
    read,
    isClosed: (repository, prNumber) =>
      scheduler.isClosed(repository, prNumber),
    revivable: (repository, prNumber, headSha) =>
      scheduler.hasBlockedGuard(repository, prNumber, headSha),
    onMerged: ({ repository, prNumber }) =>
      scheduler.close(repository, prNumber, 'merged'),
    async observe(event) {
      const { repository, prNumber, kind } = event;
      if (kind === 'pr_closed') return scheduler.close(repository, prNumber);
      if (kind === 'pr_reopened') return scheduler.reopen(repository, prNumber);
      await scheduler.enqueue(
        normalizeGitHubPrTask({
          ...event,
          workspaceId: workspaces.get(repository)!,
          action: 'review',
        }),
        model,
        true,
      );
    },
  });
  let stopped = false;
  return {
    poll: reconciler.poll,
    secret,
    async webhook(event: Parameters<typeof reconciler.webhook>[0]) {
      if (stopped) throw new Error('GitHub PR service stopped');
      return reconciler.webhook(event);
    },
    snapshot: () => scheduler.snapshot(),
    workspaceFor: (repository: string) => workspaces.get(repository),
    ownsSession: (id: string) => sessions.get(id)?.() === true,
    async dispose() {
      stopped = true;
      try {
        await scheduler.dispose();
      } finally {
        await Promise.allSettled(running);
      }
    },
  };
}
