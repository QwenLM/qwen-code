/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { AutofixPrCommand } from './autofix-pr-command';
import { autofixPrCommandMessages } from './autofix-pr-command-i18n';
import styles from './AutofixPrCommandMessage.module.css';

export function AutofixPrCommandMessage({
  command,
  expanded,
  documentMode,
  onToggle,
  children,
}: {
  command: AutofixPrCommand;
  expanded: boolean;
  documentMode: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const { language } = useI18n();
  const labels = autofixPrCommandMessages[language];
  const summary = (
    <>
      <span className={styles.action}>{labels.actions[command.action]}</span>
      {command.pr !== undefined && (
        <>
          {' '}
          <span className={styles.pr}>PR #{command.pr}</span>
        </>
      )}
    </>
  );
  return (
    <div
      className={styles.root}
      data-web-shell-autofix-pr-command
      data-autofix-pr-action={command.action}
      {...(command.pr !== undefined
        ? { 'data-autofix-pr-pr': command.pr }
        : {})}
    >
      {documentMode ? (
        <div className={styles.summary} dir="auto">
          {summary}
        </div>
      ) : (
        <button
          type="button"
          className={styles.summaryButton}
          dir="auto"
          aria-expanded={expanded}
          title={expanded ? labels.hideRaw : labels.showRaw}
          onClick={onToggle}
        >
          {summary}
          <ChevronDownIcon
            className={`${styles.chevron}${
              expanded ? ` ${styles.chevronExpanded}` : ''
            }`}
            aria-hidden="true"
          />
        </button>
      )}
      {expanded && (
        <div
          className={styles.raw}
          dir="ltr"
          data-web-shell-autofix-pr-command-raw
        >
          {children}
        </div>
      )}
    </div>
  );
}
