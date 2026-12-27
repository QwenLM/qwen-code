import { ChevronDownIcon } from 'lucide-react';
import { ModeIcon } from './ModeIcon';
import styles from './ChatEditor.module.css';

export function ApprovalModeContent({
  mode,
  label,
}: {
  mode: string;
  label?: string;
}) {
  return (
    <>
      <span className={styles.toolBtnModeIcon}>
        <ModeIcon mode={mode} />
      </span>
      {label && (
        <>
          <span className={styles.toolBtnText}>{label}</span>
          <span className={styles.toolBtnArrow}>
            <ChevronDownIcon />
          </span>
        </>
      )}
    </>
  );
}

export function ApprovalModeMeasurements({
  mode,
  label,
}: {
  mode: string;
  label: string;
}) {
  return (
    <>
      <span
        data-toolbar-measure="mode:collapsed"
        className={`${styles.toolBtn} ${styles.modeToolBtn} ${styles.toolBtnCompact}`}
      >
        <ApprovalModeContent mode={mode} />
      </span>
      <span
        data-toolbar-measure="mode:expanded"
        className={`${styles.toolBtn} ${styles.modeToolBtn}`}
      >
        <ApprovalModeContent mode={mode} label={label} />
      </span>
    </>
  );
}
