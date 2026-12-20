/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  autofixPrPaths,
  readStateAsync,
  sameRepository,
} from '@qwen-code/serve/support/commands/autofix-pr/state.js';
import { expectedAutofixTask } from '../routes/pr-link-lifecycle.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { PrWatchRecipient } from './pr-watch-drain.js';
import { prWatchIdentityFromUrl } from './pr-watch-observation.js';

export async function strictWatchCheckout(
  runtime: WorkspaceRuntime,
  recipient: PrWatchRecipient,
  root: string,
): Promise<string | undefined> {
  if (
    !runtime.trusted ||
    runtime.provenance === 'live-conversation' ||
    runtime.workspaceCwd !== recipient.workspaceCwd
  )
    return;
  const pr = prWatchIdentityFromUrl(recipient.url);
  if (!pr) return;
  const paths = autofixPrPaths(root, pr.number);
  try {
    const state = await readStateAsync(paths.statePath);
    if (
      state?.strict !== true ||
      !state.watch?.task ||
      state.ended ||
      state.authorCanPush !== true ||
      state.sessionId !== recipient.sessionId ||
      state.prNumber !== pr.number
    )
      return;
    const [owner, repo] = pr.repo.split('/');
    if (
      !sameRepository(state, {
        owner,
        repo,
        host: new URL(recipient.url).host.replace(/^www\./, ''),
      })
    )
      return;
    const expected = expectedAutofixTask(state, state.watch);
    if (!expected) return;
    const checkout = state.inPlace ? root : paths.worktreePath;
    const canonicalRoot = await realpath(root);
    const expectedCheckout = state.inPlace
      ? canonicalRoot
      : autofixPrPaths(canonicalRoot, pr.number).worktreePath;
    if (
      (await realpath(join(root, '.qwen', 'tmp'))) !==
        join(canonicalRoot, '.qwen', 'tmp') ||
      (await realpath(checkout)) !== expectedCheckout ||
      (await realpath(state.worktreePath)) !== expectedCheckout
    )
      return;
    const tasks = await Storage.runWithResolvedRuntimeBaseDir(
      runtime.sessionRuntimeBaseDir,
      () => readCronTasks(runtime.workspaceCwd),
    );
    runtime.generationGuard?.assertOpen();
    if (
      tasks.some(
        (task) =>
          task.sessionId === recipient.sessionId &&
          task.recurring &&
          task.enabled !== false &&
          !task.disabledByArchive &&
          task.sessionMode !== 'per_run' &&
          !task.delivery &&
          !task.deliveries?.length &&
          (!task.prLink || task.prLink.state === 'active') &&
          task.gate === expected.gate &&
          task.prompt === expected.prompt,
      )
    )
      return checkout;
    return undefined;
  } catch {
    return;
  }
}
