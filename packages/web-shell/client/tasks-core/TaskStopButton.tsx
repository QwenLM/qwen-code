import { useI18n } from '../i18n';
import styles from './tasks-core.module.css';

/**
 * Single-press stop entry shared by the Daemon monitor/shell/sub-agent
 * details. `busy` drives both the disabled state and the loading label.
 * Cancel semantics (permissions, two-step confirm, request/resume) stay with
 * the caller; this is presentation only.
 */
export function TaskStopButton({
  busy,
  onClick,
}: {
  busy: boolean;
  onClick: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={styles.stopButton}
      disabled={busy}
      onClick={onClick}
    >
      {t(busy ? 'common.loading' : 'tasks.action.stop')}
    </button>
  );
}
