/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../../i18n';
import type { WorktreeGovernanceEntry } from './worktree-cleanup-model';
import styles from './WorktreeCleanup.module.css';

export function WorktreeFacts({ entry }: { entry: WorktreeGovernanceEntry }) {
  const { t } = useI18n();
  const unknown = t('worktreeOps.unknown');
  const summary = entry.worktree.sessionSummary;
  const activity =
    entry.lastActivityMs === null
      ? unknown
      : new Date(entry.lastActivityMs)
          .toISOString()
          .slice(0, 16)
          .replace('T', ' ') + ' UTC';
  const facts = [
    entry.blockReason
      ? t(`worktreeOps.block.${entry.blockReason}`)
      : t('worktreeOps.candidate'),
    entry.ahead === null
      ? t('worktreeOps.pushUnknown')
      : `${t('worktreeOps.filter.ahead')} ↑ ${entry.ahead}`,
    `${t('sidebar.overview.sessions')}: ${summary?.totalCount ?? unknown}`,
    summary?.primarySessionTitle ??
      summary?.primarySessionId ??
      entry.sessions[0]?.displayName ??
      entry.sessions[0]?.sessionId,
    `${t('worktreeOps.activity')}: ${activity}`,
    `Agent: ${entry.agentSources.join(', ') || unknown}`,
    summary?.hasOpenPr && t('worktreeOps.openPr'),
    entry.prRefs.length ? `PR: ${entry.prRefs.join(', ')}` : `PR #: ${unknown}`,
  ];
  return (
    <span className={styles.facts}>{facts.filter(Boolean).join(' · ')}</span>
  );
}
