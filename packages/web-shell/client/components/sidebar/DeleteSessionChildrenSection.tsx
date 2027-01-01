/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { DeleteHint } from './DeleteHint';
import type { DeleteChildrenImpact } from './session-delete-descendants';
import styles from './WebShellSidebar.module.css';

export interface DeleteSessionChildrenSectionProps {
  mode: 'single' | 'bulk';
  impact: DeleteChildrenImpact;
  includeChildren: boolean;
  onIncludeChildrenChange: (checked: boolean) => void;
  rootHasWorktree: boolean;
  rootIncludesCurrent: boolean;
}

export function DeleteSessionChildrenSection({
  mode,
  impact,
  includeChildren,
  onIncludeChildrenChange,
  rootHasWorktree,
  rootIncludesCurrent,
}: DeleteSessionChildrenSectionProps) {
  const { t } = useI18n();
  const hasDeletableChildren = impact.deletable.length > 0;
  const hasProtectedChildren = impact.protected.length > 0;
  const showChildrenOption = hasDeletableChildren || impact.truncated;
  const showWorktreeHint =
    rootHasWorktree || (includeChildren && impact.hasLiveWorktreeInDeletable);
  const showCurrentChildHint =
    includeChildren &&
    impact.includesCurrentInDeletable &&
    !rootIncludesCurrent;

  if (
    !showChildrenOption &&
    !hasProtectedChildren &&
    !showWorktreeHint &&
    !showCurrentChildHint
  ) {
    return null;
  }

  return (
    <div className={styles.deleteChildrenSection}>
      {showChildrenOption ? (
        <label className={styles.deleteChildrenOption}>
          <input
            type="checkbox"
            className={styles.deleteChildrenCheckbox}
            checked={includeChildren}
            onChange={(event) => onIncludeChildrenChange(event.target.checked)}
            data-testid="delete-include-children-checkbox"
          />
          <span>
            {hasDeletableChildren
              ? mode === 'bulk'
                ? t('sidebar.bulkDeleteConfirmIncludeChildren', {
                    count: impact.deletable.length,
                    atLeast: impact.truncated ? 1 : 0,
                  })
                : t('sidebar.deleteConfirmIncludeChildren', {
                    count: impact.deletable.length,
                    atLeast: impact.truncated ? 1 : 0,
                  })
              : t('sidebar.deleteConfirmIncludeChildrenUnknown')}
          </span>
        </label>
      ) : null}
      {showWorktreeHint ? (
        <DeleteHint label={t('sidebar.deleteConfirmWorktreeHint')} />
      ) : null}
      {hasProtectedChildren ? (
        <DeleteHint
          label={
            includeChildren
              ? t('sidebar.deleteConfirmProtectedChildrenSkipped', {
                  count: impact.protected.length,
                  atLeast: impact.truncated ? 1 : 0,
                })
              : t('sidebar.deleteConfirmActiveChildrenWarning', {
                  count: impact.protected.length,
                  atLeast: impact.truncated ? 1 : 0,
                })
          }
        />
      ) : null}
      {showCurrentChildHint ? (
        <DeleteHint
          label={t('sidebar.deleteConfirmIncludesCurrentChildHint')}
        />
      ) : null}
    </div>
  );
}
