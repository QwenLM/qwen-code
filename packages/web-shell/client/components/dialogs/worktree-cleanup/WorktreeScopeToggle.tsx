/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../../i18n';
import styles from '../GitWorktreesDialog.module.css';
import type { WorktreeScope } from './worktree-ownership-scope';

export function WorktreeScopeToggle({
  scope,
  thisWorkspaceCount,
  allInRepoCount,
  onChange,
}: {
  scope: WorktreeScope;
  thisWorkspaceCount: number;
  allInRepoCount: number;
  onChange: (scope: WorktreeScope) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className={styles.scopeToggle}
      role="group"
      aria-label={t('worktreeOps.scope.label')}
      data-testid="worktree-scope-toggle"
    >
      <button
        type="button"
        className={`${styles.scopeBtn}${scope === 'this_workspace' ? ` ${styles.scopeBtnActive}` : ''}`}
        aria-pressed={scope === 'this_workspace'}
        data-testid="worktree-scope-this"
        onClick={() => onChange('this_workspace')}
      >
        {t('worktreeOps.scope.thisWorkspace', { count: thisWorkspaceCount })}
      </button>
      <button
        type="button"
        className={`${styles.scopeBtn}${scope === 'all_in_repo' ? ` ${styles.scopeBtnActive}` : ''}`}
        aria-pressed={scope === 'all_in_repo'}
        data-testid="worktree-scope-all"
        onClick={() => onChange('all_in_repo')}
      >
        {t('worktreeOps.scope.allInRepo', { count: allInRepoCount })}
      </button>
    </div>
  );
}
