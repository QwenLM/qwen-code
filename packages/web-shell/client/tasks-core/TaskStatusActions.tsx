import type { ReactNode } from 'react';
import styles from './tasks-core.module.css';

/**
 * Status-actions cluster (status badge + optional stop entry). The caller
 * decides which controls render; the cluster only owns the shared layout.
 */
export function TaskStatusActions({ children }: { children: ReactNode }) {
  return <div className={styles.statusActions}>{children}</div>;
}
