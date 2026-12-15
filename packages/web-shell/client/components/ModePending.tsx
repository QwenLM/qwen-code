import styles from './ChatEditor.module.css';

export function ModePendingBadge({ label }: { label: string }) {
  return (
    <span className={styles.modePendingBadge} data-web-shell-mode-pending-badge>
      {label}
    </span>
  );
}

export function ModePendingHint({ label }: { label: string }) {
  return (
    <div className={styles.modePendingHeader} data-web-shell-mode-pending-hint>
      {label}
    </div>
  );
}
