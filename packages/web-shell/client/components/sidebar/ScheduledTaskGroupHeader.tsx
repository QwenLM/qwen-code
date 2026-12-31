/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { CalendarClockIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { getScheduledTaskSessionGroup } from './scheduled-task-session-groups';
import { deriveSidebarRowStatus } from './SessionStatusIcon';
import styles from './WebShellSidebar.module.css';

/** The rows' own "needs you" tags, counted: the group is usually folded. */
function ScheduledTaskWaiting({
  sessions,
}: {
  sessions: readonly DaemonSessionSummary[];
}) {
  const { t } = useI18n();
  let approvals = 0;
  let questions = 0;
  let continuations = 0;
  for (const session of sessions) {
    if (!getScheduledTaskSessionGroup(session)) continue;
    const status = deriveSidebarRowStatus(session, false, false, t);
    if (status.needsUserInput) questions += 1;
    else if (status.attention) approvals += 1;
    else if (status.needsContinuation) continuations += 1;
  }
  const count = approvals + questions + continuations;
  if (count === 0) return null;
  const label = t('sidebar.sessionsAttention', { count });
  return (
    <span
      className={styles.sessionGroupWaiting}
      role="img"
      aria-label={label}
      title={label}
      data-web-shell-group-waiting
    >
      {approvals > 0 && (
        <span style={{ color: 'var(--session-approval-color)' }}>
          {approvals} {t('sidebar.waitingForApprovalShort')}
        </span>
      )}
      {questions > 0 && (
        <span style={{ color: 'var(--session-question-color)' }}>
          {questions} {t('sidebar.userInputNeededShort')}
        </span>
      )}
      {continuations > 0 && (
        <span>
          {continuations} {t('sidebar.continuationNeededShort')}
        </span>
      )}
    </span>
  );
}

export function scheduledTaskGroupHeader(
  sessions: readonly DaemonSessionSummary[],
) {
  return {
    icon: <CalendarClockIcon data-web-shell-scheduled-task-group />,
    hint: <ScheduledTaskWaiting sessions={sessions} />,
  };
}
