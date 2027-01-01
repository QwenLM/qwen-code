/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { Button } from '../ui/button';
import { useI18n } from '../../i18n';

export type SidebarRemovedWorktree = NonNullable<
  DaemonSessionSummary['worktree']
>;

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
    session.worktree?.worktreeRemoved
    ? session.worktree
    : undefined;
}

export function SidebarWorktreeSleepStatus({
  worktree,
  showRestoreShortcut,
  detailsReadOnly,
  label,
  onOpenOverview,
}: {
  worktree: SidebarRemovedWorktree | undefined;
  showRestoreShortcut: boolean;
  detailsReadOnly: boolean;
  label: string;
  onOpenOverview: () => void;
}) {
  const { t } = useI18n();
  if (!worktree) return null;
  return (
    <div className="col-span-full flex basis-full flex-wrap items-center gap-x-2 text-xs">
      <span>
        {worktree.canRestore === true
          ? t('sidebar.worktreeSleep.asleep')
          : worktree.canRestore === false
            ? t('sidebar.worktreeSleep.blocked')
            : t('sidebar.worktreeSleep.unknown')}
      </span>
      {worktree.canRestore === true &&
        showRestoreShortcut &&
        !detailsReadOnly && (
          <Button
            type="button"
            size="xs"
            variant="link"
            className="h-auto min-h-6 max-w-full px-0 whitespace-normal underline pointer-coarse:min-h-11"
            aria-label={`${t('sidebar.worktreeSleep.overview')} · ${t('sidebar.sessionsOverview')} · ${label}`}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.stopPropagation();
              }
            }}
            onClick={(event) => {
              event.stopPropagation();
              onOpenOverview();
            }}
          >
            {t('sidebar.worktreeSleep.overview')}
          </Button>
        )}
    </div>
  );
}
