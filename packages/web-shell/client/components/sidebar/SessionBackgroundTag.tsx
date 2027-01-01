/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { TerminalIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  getSidebarBackgroundTagKeys,
  type SidebarBackgroundTagVariant,
} from '../../utils/session-background-status';
import styles from './WebShellSidebar.module.css';

export function SessionBackgroundTag({
  variant,
  iconOnly,
}: {
  variant: SidebarBackgroundTagVariant;
  iconOnly: boolean;
}) {
  const { t } = useI18n();
  const keys = getSidebarBackgroundTagKeys(variant);
  return (
    <span
      className={`${styles.sessionBackgroundTag} ${
        variant === 'concurrent'
          ? styles.sessionBackgroundTagConcurrent
          : styles.sessionBackgroundRunning
      }`}
      data-web-shell-session-background-tag={variant}
      data-web-shell-session-background-running={
        variant === 'background-only' || undefined
      }
      role="img"
      aria-label={t(keys.ariaKey)}
      title={t(keys.ariaKey)}
    >
      <TerminalIcon size={iconOnly ? 12 : 10} aria-hidden="true" />
      {!iconOnly && <span>{t(keys.shortKey)}</span>}
    </span>
  );
}
