/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellLanguage } from '../../i18n-language';
import {
  probePrConflictPreflight,
  type PrConflictPreflightFetcher,
} from '../status-actions/pr-conflict-preflight';
import {
  resolvePrPromptLanguage,
  type PromptLanguageSettingsInput,
} from '../status-actions/pr-prompt-language';
import type {
  OverviewPrBatchCandidate,
  OverviewPrBatchDispatchClient,
} from './overview-pr-batch-dispatch';
import {
  buildOverviewBatchConflictPrompt,
  selectOverviewBatchPr,
} from './overview-pr-batch-conflict-prompt';

export {
  buildOverviewBatchConflictPrompt,
  selectOverviewBatchPr,
  type OverviewBatchConflictPromptInput,
} from './overview-pr-batch-conflict-prompt';

async function loadWorkspacePromptSettings(
  client: OverviewPrBatchDispatchClient,
  workspaceCwd: string,
  signal?: AbortSignal,
): Promise<PromptLanguageSettingsInput> {
  if (signal?.aborted) return undefined;
  try {
    const workspaceClient = client.workspaceByCwd?.(workspaceCwd);
    if (typeof workspaceClient?.workspaceSettings !== 'function') {
      return undefined;
    }
    const settingsPromise = workspaceClient.workspaceSettings();
    if (!signal) return await settingsPromise;
    return await new Promise<PromptLanguageSettingsInput>((resolve) => {
      const onAbort = () => resolve(undefined);
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      settingsPromise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve(undefined);
        },
      );
    });
  } catch {
    return undefined;
  }
}

export async function resolveOverviewBatchConflictPrompt(params: {
  readonly candidate: OverviewPrBatchCandidate;
  readonly uiLanguage: WebShellLanguage;
  readonly client: OverviewPrBatchDispatchClient;
  readonly preflightFetcher?: PrConflictPreflightFetcher;
  readonly signal?: AbortSignal;
}): Promise<string | undefined> {
  const { candidate, uiLanguage, client, preflightFetcher, signal } = params;
  const card = candidate.card;
  const pr = selectOverviewBatchPr(card);
  if (!pr || !card.workspaceCwd || signal?.aborted) return undefined;
  const settings = await loadWorkspacePromptSettings(
    client,
    card.workspaceCwd,
    signal,
  );
  if (signal?.aborted) return undefined;
  const language = resolvePrPromptLanguage({ uiLanguage, settings });
  const headSha = pr.activity?.headSha?.trim();
  const preflight =
    headSha && !signal?.aborted
      ? await probePrConflictPreflight(preflightFetcher, {
          workspaceCwd: card.workspaceCwd,
          sessionId: card.sessionId,
          prNumber: pr.number,
          prUrl: pr.url,
          ...(pr.baseRefName ? { baseRef: pr.baseRefName } : {}),
          ...(pr.headRefName ? { headRefName: pr.headRefName } : {}),
          headSha,
          ...(signal ? { signal } : {}),
        })
      : null;
  if (signal?.aborted) return undefined;
  return buildOverviewBatchConflictPrompt({ pr, preflight, language });
}
