/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PlusIcon, SquarePenIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import styles from '../components/sidebar/WebShellSidebar.module.css';

export interface SidebarNewTaskButtonProps {
  label?: string;
  icon?: 'pen' | 'plus';
  showLabel: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export function SidebarNewTaskButton({
  label,
  icon = 'pen',
  showLabel,
  disabled,
  onClick,
}: SidebarNewTaskButtonProps) {
  const { t } = useI18n();
  const resolvedLabel = label || t('sidebar.newTask');
  return (
    <button
      className={styles.newChatButton}
      type="button"
      title={resolvedLabel}
      aria-label={resolvedLabel}
      disabled={disabled}
      onClick={onClick}
    >
      <span className={styles.navIcon}>
        {icon === 'plus' ? (
          <PlusIcon size={16} strokeWidth={1.8} />
        ) : (
          <SquarePenIcon size={16} strokeWidth={1.2} />
        )}
      </span>
      {showLabel && <span>{resolvedLabel}</span>}
    </button>
  );
}
