/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';

type SidebarRemovedWorktree = NonNullable<DaemonSessionSummary['worktree']>;

export function getSidebarRemovedWorktree(
  session: DaemonSessionSummary,
  running: boolean,
  liveStarting: boolean,
  attention: unknown,
): SidebarRemovedWorktree | undefined {
  return !session.isArchived &&
    !running &&
    !liveStarting &&
    !attention &&
    session.worktree?.worktreeRemoved &&
    session.worktree.canRestore !== true
    ? session.worktree
    : undefined;
}

export function SidebarWorktreeSleepStatus({
  worktree,
}: {
  worktree: SidebarRemovedWorktree | undefined;
}) {
  const { t } = useI18n();
  if (!worktree) return null;
  return (
    <div className="col-span-full basis-full text-xs">
      {worktree.canRestore === false
        ? t('sidebar.worktreeSleep.blocked')
        : t('sidebar.worktreeSleep.unknown')}
    </div>
  );
}
