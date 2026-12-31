/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ButtonHTMLAttributes } from 'react';
import { PlusIcon, SquarePenIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import styles from '../components/sidebar/WebShellSidebar.module.css';

export interface SidebarNewTaskButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
  label?: string;
  icon?: 'pen' | 'plus';
  showLabel: boolean;
}

export function SidebarNewTaskButton({
  label,
  icon = 'pen',
  showLabel,
  disabled,
  onClick,
  ...rest
}: SidebarNewTaskButtonProps) {
  const { t } = useI18n();
  const resolvedLabel = label || t('sidebar.newTask');
  return (
    <button
      {...rest}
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
