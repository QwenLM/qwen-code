/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PlusIcon } from 'lucide-react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { workspaceLabelForCwd } from '../../utils/workspace';
import { Button } from '../ui/button';
import { PrLifecycleControls } from '../dialogs/PrLifecycleControls';
import type { VerifyLifecycleItem } from './pr-watch-lifecycle';
import { watchRefresh } from './watch-refresh-i18n';
import { watchReliability } from './watch-reliability-i18n';
import styles from '../dialogs/AutofixPrWatchesDialog.module.css';

export function PrWatchVerifyControlItem({
  item,
  standalone,
  isMultiWorkspace,
  workspaceList,
  reloadLifecycle,
  onOpenSession,
  onError,
}: {
  item: VerifyLifecycleItem;
  standalone: boolean;
  isMultiWorkspace: boolean;
  workspaceList: ReadonlyArray<DaemonWorkspaceCapability>;
  reloadLifecycle: () => void;
  onOpenSession: (sessionId: string, workspaceCwd?: string) => void;
  onError: (error: unknown, fallback: string) => void;
}) {
  const openVerifySession = item.task.sessionId
    ? () =>
        onOpenSession(
          item.task.sessionId!,
          ...(item.workspaceCwd !== undefined ? [item.workspaceCwd] : []),
        )
    : undefined;
  return (
    <div
      className={standalone ? styles.lifecycleCard : styles.lifecycleSlot}
      data-testid={
        standalone
          ? 'pr-verify-lifecycle-standalone'
          : 'pr-verify-lifecycle-inline'
      }
    >
      {standalone && isMultiWorkspace && item.workspaceCwd && (
        <div className={styles.lifecycleWorkspace} title={item.workspaceCwd}>
          {workspaceLabelForCwd(item.workspaceCwd, workspaceList)}
        </div>
      )}
      <PrLifecycleControls
        task={item.task}
        workspaceId={item.workspaceId}
        reload={reloadLifecycle}
        onError={onError}
        onOpenSession={openVerifySession}
      />
    </div>
  );
}

export function PrWatchesStatusBanners({
  failedTaskCount,
  isInitialLoading,
  isEmpty,
  unavailableReason,
  partial,
  canAddWatch,
  addWatchDisabled,
  addWatchTitle,
  onAddWatch,
}: {
  failedTaskCount: number;
  isInitialLoading: boolean;
  isEmpty: boolean;
  unavailableReason: 'not-git' | 'generic' | null;
  partial: boolean;
  canAddWatch: boolean;
  addWatchDisabled: boolean;
  addWatchTitle?: string;
  onAddWatch: () => void;
}) {
  const { t, language } = useI18n();
  const reliabilityText =
    watchReliability[language ?? 'en'] ?? watchReliability.en;
  const refreshText = watchRefresh[language ?? 'en'] ?? watchRefresh.en;

  return (
    <>
      {failedTaskCount > 0 && (
        <div
          role="alert"
          className={styles.loadError}
          data-testid="autofix-pr-tasks-error"
        >
          {reliabilityText.tasksLoadFailed.replace(
            '{count}',
            String(failedTaskCount),
          )}
        </div>
      )}
      {isInitialLoading && (
        <div
          role="status"
          className={styles.empty}
          data-testid="autofix-pr-loading"
        >
          {refreshText.statusPreparing}
        </div>
      )}
      {unavailableReason && (
        <div role="status" className={styles.empty}>
          <p
            className={styles.emptyMessage}
            data-testid="autofix-pr-unavailable-message"
          >
            {unavailableReason === 'not-git'
              ? reliabilityText.unavailableNotGit
              : reliabilityText.unavailable}
          </p>
        </div>
      )}
      {isEmpty && !unavailableReason && (
        <div className={styles.empty}>
          <p
            className={styles.emptyMessage}
            data-testid="autofix-pr-empty-message"
          >
            {t('autofixPrWatches.empty')
              .split(/(\/autofix-pr(?: <PR>)?)/g)
              .map((part, index) =>
                part.startsWith('/autofix-pr') ? (
                  <code key={index} dir="ltr" className={styles.emptyCommand}>
                    {part}
                  </code>
                ) : (
                  part
                ),
              )}
          </p>
          {canAddWatch && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={addWatchDisabled}
              title={addWatchTitle}
              onClick={onAddWatch}
              data-testid="autofix-pr-add-watch"
            >
              <PlusIcon className="size-3.5" aria-hidden="true" />
              {t('autofixPrWatches.addWatch')}
            </Button>
          )}
        </div>
      )}
      {partial && <div className={styles.hint}>{t('prLinks.partial')}</div>}
    </>
  );
}
