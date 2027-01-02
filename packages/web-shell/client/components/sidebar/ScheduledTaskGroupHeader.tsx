/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { CalendarClockIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { scheduledRunTaskId } from './scheduled-task-session-groups';
import { deriveSidebarRowStatus } from './SessionStatusIcon';
import styles from './WebShellSidebar.module.css';

type Translate = ReturnType<typeof useI18n>['t'];

function summarizeWaiting(
  sessions: readonly DaemonSessionSummary[],
  t: Translate,
) {
  let approvals = 0;
  let questions = 0;
  const continuations: DaemonSessionSummary[] = [];
  for (const session of sessions) {
    const status = deriveSidebarRowStatus(session, false, false, t);
    if (status.needsUserInput) questions += 1;
    else if (status.attention) approvals += 1;
    else if (status.needsContinuation) continuations.push(session);
  }
  const count = approvals + questions + continuations.length;
  if (count === 0) return { hint: null, continuations };
  const label = t('sidebar.sessionsAttention', { count });
  const hint = (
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
      {continuations.length > 0 && (
        <span>
          {continuations.length} {t('sidebar.continuationNeededShort')}
        </span>
      )}
    </span>
  );
  return { hint, continuations };
}

function ScheduledTaskWaiting({
  sessions,
}: {
  sessions: readonly DaemonSessionSummary[];
}) {
  const { t } = useI18n();
  return summarizeWaiting(sessions, t).hint;
}

export function groupedScheduledTaskWaiting(
  sessions: readonly DaemonSessionSummary[],
  t: Translate,
) {
  const runIds = new Set(
    sessions
      .filter((session) => scheduledRunTaskId(session))
      .map((run) => run.sessionId),
  );
  const children = sessions.filter(
    ({ sessionId, parentSessionId }) =>
      parentSessionId && runIds.has(parentSessionId) && !runIds.has(sessionId),
  );
  const { hint, continuations } = summarizeWaiting(children, t);
  const continuationByRun = new Map<string, Set<string>>();
  for (const { parentSessionId, sessionId } of continuations) {
    if (parentSessionId) {
      let ids = continuationByRun.get(parentSessionId);
      if (!ids) {
        ids = new Set<string>();
        continuationByRun.set(parentSessionId, ids);
      }
      ids.add(sessionId);
    }
  }
  return { hint, continuationByRun };
}

export function scheduledTaskGroupHeader(
  sessions: readonly DaemonSessionSummary[],
) {
  return {
    icon: <CalendarClockIcon data-web-shell-scheduled-task-group />,
    hint: <ScheduledTaskWaiting sessions={sessions} />,
  };
}
