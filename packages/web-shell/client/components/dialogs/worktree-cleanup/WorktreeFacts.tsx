/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../../i18n';
import { formatRelativeTime } from '../../../utils/formatRelativeTime';
import type { WorktreeGovernanceEntry } from './worktree-cleanup-model';
import styles from './WorktreeCleanup.module.css';

export function WorktreeFacts({ entry }: { entry: WorktreeGovernanceEntry }) {
  const { t } = useI18n();
  const unknown = t('worktreeOps.unknown');
  const summary = entry.worktree.sessionSummary;
  const activity =
    entry.lastActivityMs === null
      ? unknown
      : formatRelativeTime(new Date(entry.lastActivityMs).toISOString(), t);
  const sessionCount =
    summary?.totalCount ??
    (entry.sessionTotalCount > 0 ? `${entry.sessionTotalCount}+` : unknown);
  const prRefs = new Set<string>();
  for (const session of entry.sessions) {
    for (const pr of session.prs ?? []) {
      const source =
        pr.source === 'review'
          ? t('prLinks.role.review')
          : pr.source === 'create' || pr.source === 'worktree'
            ? t('worktreeOps.ownedPr')
            : unknown;
      const state = pr.state ? t(`prDiscussion.state.${pr.state}`) : unknown;
      prRefs.add(`#${pr.number} (${source} · ${state})`);
    }
  }
  const facts = [
    entry.blockReason
      ? t(`worktreeOps.block.${entry.blockReason}`)
      : t('worktreeOps.candidate'),
    entry.ahead === null
      ? t('worktreeOps.pushUnknown')
      : `${t('worktreeOps.filter.ahead')} ↑ ${entry.ahead}`,
    `${t('sidebar.overview.sessions')}: ${sessionCount}`,
    summary?.primarySessionTitle ??
      summary?.primarySessionId ??
      entry.sessions[0]?.displayName ??
      entry.sessions[0]?.sessionId,
    `${t('worktreeOps.activity')}: ${activity}`,
    summary?.hasOpenPr && t('worktreeOps.openPr'),
    (prRefs.size > 0 ||
      (summary === undefined && !entry.hasMergedOrClosedPr)) &&
      `${t('sidebar.pullRequests')}: ${[...prRefs].join(', ') || unknown}`,
  ];
  return (
    <span className={styles.facts}>{facts.filter(Boolean).join(' · ')}</span>
  );
}
