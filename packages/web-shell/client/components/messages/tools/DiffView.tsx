import { memo } from 'react';
import { parseUnifiedDiff } from '../../../utils/unifiedDiff';
import { useI18n } from '../../../i18n';
import styles from './DiffView.module.css';

interface DiffViewProps {
  diff: string;
  /**
   * The surrounding region scrolls instead of the line list (floating
   * approval card): the list fills that region with its full height instead
   * of capping itself at 400px with a nested scrollbar.
   */
  fillScrollRegion?: boolean;
}

export const DiffView = memo(function DiffView({
  diff,
  fillScrollRegion = false,
}: DiffViewProps) {
  const { t } = useI18n();
  if (!diff) return null;

  const { lines, additions, deletions } = parseUnifiedDiff(diff);

  return (
    <div className={styles.view}>
      <div className={styles.stats}>
        {additions > 0 && <span className={styles.statAdd}>+{additions}</span>}
        {deletions > 0 && <span className={styles.statDel}>-{deletions}</span>}
      </div>
      <div
        className={
          fillScrollRegion
            ? `${styles.lines} ${styles.linesFill}`
            : styles.lines
        }
        tabIndex={0}
        aria-label={t('diff.fileDiff')}
      >
        {lines.map((line, i) => (
          <div
            key={i}
            data-diff-change={
              line.type === 'add' || line.type === 'del' ? '' : undefined
            }
            className={`${styles.line} ${styles[`line${line.type[0].toUpperCase()}${line.type.slice(1)}`]}`}
          >
            <span className={styles.lineNo}>
              {line.type === 'header' ? '' : (line.oldLine ?? line.newLine)}
            </span>
            <span className={styles.marker}>
              {line.type === 'add'
                ? '+'
                : line.type === 'del'
                  ? '-'
                  : line.type === 'header'
                    ? ''
                    : ' '}
            </span>
            <span className={styles.content}>{line.content}</span>
          </div>
        ))}
      </div>
    </div>
  );
});
