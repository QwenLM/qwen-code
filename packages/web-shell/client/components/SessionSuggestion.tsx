/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { getTranslator } from '../i18n';
import type { NewSessionSuggestionState } from '../hooks/useNewSessionSuggestion';
import type { useLongSessionReminder } from '../hooks/useLongSessionReminder';
import styles from '../App.module.css';

interface Props {
  suggestion?: NewSessionSuggestionState['suggestion'];
  reminder: ReturnType<typeof useLongSessionReminder>;
  narrow: boolean;
  onBtw: () => void;
  onNewSession: () => void;
  t: ReturnType<typeof getTranslator>;
}

export function SessionSuggestion({
  suggestion,
  reminder,
  narrow,
  onBtw,
  onNewSession,
  t,
}: Props) {
  const btw = suggestion === 'btw';
  const hint = reminder
    ? t(narrow ? 'editor.longSessionHintShort' : 'editor.longSessionHint')
    : t(btw ? 'editor.btwSuggestionTitle' : 'editor.newSessionSuggestionTitle');

  return (
    <div
      className={styles.composerActionTip}
      role="status"
      data-testid={
        reminder
          ? 'long-session-reminder'
          : btw
            ? 'btw-suggestion'
            : 'new-session-suggestion'
      }
    >
      <span className={styles.composerActionTipIcon} aria-hidden="true">
        ✦
      </span>
      <span className={styles.composerActionTipText}>{hint}</span>
      <div className={styles.composerActionTipActions}>
        <button
          type="button"
          className={`${styles.composerActionTipButton} ${styles.composerActionTipButtonPrimary}`}
          data-testid={
            reminder
              ? undefined
              : btw
                ? 'btw-suggestion-send'
                : 'new-session-suggestion-start'
          }
          title={reminder ? t('editor.continuationTitle') : undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={reminder ? reminder.accept : btw ? onBtw : onNewSession}
        >
          {reminder
            ? t('localFiles.newSession')
            : t(
                btw
                  ? 'editor.btwSuggestionSend'
                  : 'editor.newSessionSuggestionStart',
              )}
        </button>
        {reminder && (
          <button
            type="button"
            className={styles.composerActionTipButton}
            aria-label={t('common.close')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={reminder.dismiss}
          >
            ×
          </button>
        )}
      </div>
    </div>
  );
}
