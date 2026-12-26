/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { buildPrConflictResolutionPrompt } from '@qwen-code/qwen-code-core/utils/pr-conflict-prompt.js';
import type { WebShellLanguage } from '../../i18n-language';
import {
  buildConflictPromptDetails,
  type PrConflictPreflightData,
} from '../status-actions/pr-conflict-preflight';
import type { SessionCard } from './overview-model';

export interface OverviewBatchConflictPromptInput {
  readonly pr: Pick<
    DaemonSessionPrInfo,
    'number' | 'url' | 'headRefName' | 'baseRefName'
  >;
  readonly preflight?: PrConflictPreflightData | null;
  readonly language?: WebShellLanguage;
}

export function selectOverviewBatchPr(
  card: SessionCard,
): DaemonSessionPrInfo | undefined {
  const prs = card.prs ?? [];
  if (prs.length === 0) return undefined;
  const open = prs.filter(
    (pr) =>
      pr.state !== 'merged' &&
      pr.state !== 'closed' &&
      pr.source !== 'review' &&
      pr.role !== 'review' &&
      pr.role !== 'verify',
  );
  if (open.length === 0) return undefined;
  const summary = card.prSummary;
  if (summary) {
    const match = open.find(
      (pr) => pr.number === summary.prNumber && pr.url === summary.prUrl,
    );
    if (match) return match;
  }
  return open[0];
}

export function buildOverviewBatchConflictPrompt({
  pr,
  preflight,
  language = 'en',
}: OverviewBatchConflictPromptInput): string {
  const details = buildConflictPromptDetails(
    { headRefName: pr.headRefName, baseRefName: pr.baseRefName },
    preflight,
  );
  return buildPrConflictResolutionPrompt(
    { number: pr.number, url: pr.url, ...details },
    language,
  );
}
