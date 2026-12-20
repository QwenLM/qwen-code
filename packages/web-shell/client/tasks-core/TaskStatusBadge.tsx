import { Badge } from '../components/ui/badge';
import { normalizeTaskStatus } from './task-status';
import styles from './tasks-core.module.css';

/**
 * Shared task status badge. The label is caller-owned (each surface keeps
 * its own i18n keys); the tone and dot come from the shared CSS keyed on the
 * normalized status, so Daemon and Managed render the same status language.
 */
export function TaskStatusBadge({
  status,
  label,
}: {
  status: string;
  label: string;
}) {
  return (
    <Badge
      variant="outline"
      className={styles.statusBadge}
      data-status={normalizeTaskStatus(status)}
    >
      {label}
    </Badge>
  );
}
