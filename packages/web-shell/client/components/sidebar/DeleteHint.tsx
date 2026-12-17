import styles from './WebShellSidebar.module.css';

export function DeleteHint({ label }: { label: string }) {
  return <p className={styles.confirmDescription}>{label}</p>;
}
