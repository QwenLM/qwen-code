/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { getTranslator } from '../../i18n';
import styles from './ShellHistoryQuickStrip.module.css';

export interface ShellHistoryQuickStripProps {
  commands: readonly string[];
  onSelect: (command: string) => void;
  t: ReturnType<typeof getTranslator>;
}

export function ShellHistoryQuickStrip({
  commands,
  onSelect,
  t,
}: ShellHistoryQuickStripProps) {
  if (commands.length === 0) return null;
  return (
    <div
      className={styles.strip}
      role="group"
      aria-label={t('shellHistory.quickLabel')}
      data-web-shell-shell-history-quick-strip
    >
      <div className={styles.scroller}>
        {commands.map((command) => (
          <button
            key={command}
            type="button"
            className={styles.item}
            title={t('shellHistory.quickHint')}
            onClick={() => onSelect(command)}
            data-web-shell-shell-history-quick-command
          >
            <span className={styles.prefix} aria-hidden="true">
              !
            </span>
            <span className={styles.text}>{command}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
