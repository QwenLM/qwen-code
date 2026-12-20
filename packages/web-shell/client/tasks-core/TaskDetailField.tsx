import { useId } from 'react';
import styles from './tasks-core.module.css';

/**
 * Stacked label/content detail field shared by the Daemon task detail and
 * the Managed task detail. The value is caller-formatted; the field never
 * fabricates missing data. `machine` forces LTR for paths and commands.
 */
export function TaskDetailField({
  label,
  value,
  machine = false,
}: {
  label: string;
  value: string;
  machine?: boolean;
}) {
  const labelId = useId();
  return (
    <div className={styles.detailField} role="group" aria-labelledby={labelId}>
      <div id={labelId} className={styles.detailFieldLabel}>
        {label}
      </div>
      <div className={styles.detailContent} dir={machine ? 'ltr' : undefined}>
        {value}
      </div>
    </div>
  );
}
