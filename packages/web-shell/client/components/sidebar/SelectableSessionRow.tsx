import { useEffect } from 'react';
import { CheckIcon } from 'lucide-react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import styles from './WebShellSidebar.module.css';

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(' ');
}

export function SelectableSessionRow({
  session,
  identity,
  checked,
  disabled,
  onToggle,
  onRefresh,
}: {
  session: DaemonSessionSummary;
  identity: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  onRefresh: (
    identity: string,
    state: Pick<
      DaemonSessionSummary,
      | 'isPinned'
      | 'hasActivePrompt'
      | 'activeWorkState'
      | 'hasRunningBackgroundTasks'
      | 'detachedBackgroundWork'
    >,
  ) => void;
}) {
  const { t } = useI18n();
  const {
    isPinned,
    hasActivePrompt,
    activeWorkState,
    hasRunningBackgroundTasks,
    detachedBackgroundWork,
  } = session;
  useEffect(() => {
    onRefresh(identity, {
      isPinned,
      hasActivePrompt,
      activeWorkState,
      hasRunningBackgroundTasks,
      detachedBackgroundWork,
    });
  }, [
    identity,
    isPinned,
    hasActivePrompt,
    activeWorkState,
    hasRunningBackgroundTasks,
    detachedBackgroundWork,
    onRefresh,
  ]);
  // Matches getSessionLabel(session) with no untitled label: selection rows
  // never pass one, so the id prefix stays the fallback.
  const label = session.displayName?.trim() || session.sessionId.slice(0, 8);
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={t('sessionsOverview.selectSession', { name: label })}
      disabled={disabled}
      className={cx(
        styles.sessionRow,
        styles.selectionRow,
        checked && styles.selectionRowChecked,
      )}
      onClick={onToggle}
    >
      <span className={styles.selectionCircle} aria-hidden="true">
        {checked && <CheckIcon size={12} strokeWidth={2.5} />}
      </span>
      <span className={styles.sessionText} data-web-shell-session-title>
        <span className={styles.sessionTextInner}>{label}</span>
      </span>
      <span className={styles.sessionMetaSlot} aria-hidden="true" />
    </button>
  );
}
