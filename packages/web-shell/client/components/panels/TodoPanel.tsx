import { memo } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent } from 'react';
import type { TodoItem } from '../../adapters/types';
import type { WebShellBottomStatusItem } from '../../customization';
import { getTodoStatusIcon } from '../../utils/todos';
import { useI18n } from '../../i18n';
import styles from './TodoPanel.module.css';

interface TodoPanelProps {
  todos: TodoItem[];
  title?: string;
  statusItems?: readonly WebShellBottomStatusItem[];
  hasLiveActivity?: boolean;
  onOpen?: () => void;
}

function getStatusClass(status: TodoItem['status']): string {
  switch (status) {
    case 'completed':
      return styles.completed;
    case 'in_progress':
      return styles.inProgress;
    case 'pending':
      return styles.pending;
  }
}

export const TodoPanel = memo(function TodoPanel({
  todos,
  title,
  statusItems = [],
  hasLiveActivity = true,
  onOpen,
}: TodoPanelProps) {
  const { t } = useI18n();
  if (todos.length === 0 && statusItems.length === 0) return null;

  const total = todos.length;
  const hasTodos = total > 0;
  const inProgressIdx = todos.findIndex((td) => td.status === 'in_progress');
  const currentIdx =
    inProgressIdx >= 0
      ? inProgressIdx
      : todos.findIndex((td) => td.status === 'pending');
  const stepIndex = hasTodos ? (currentIdx >= 0 ? currentIdx + 1 : total) : 0;
  const progress = hasTodos ? stepIndex / total : 0;
  const statusOnlyLabel =
    statusItems
      .map(
        (item) =>
          item.ariaLabel ??
          item.title ??
          (typeof item.label === 'string' ? item.label : undefined),
      )
      .filter(Boolean)
      .join(', ') || undefined;
  const summaryAriaLabel = hasTodos
    ? t('todo.stepProgress', {
        current: stepIndex,
        total,
      })
    : statusOnlyLabel;

  // The rows are selectable text, and `click` is dispatched on the nearest
  // common ancestor of mousedown and mouseup: the click that ends a
  // drag-selection — and the repeat clicks of a double-click — must not open
  // the panel. (The first click of a double-click still arrives before the
  // selection exists; that residual is accepted over adding a dedicated
  // control row to the card.)
  const openDetail = (event: MouseEvent<HTMLDivElement>) => {
    if (!onOpen) return;
    if (event.detail > 1) return;
    if (!window.getSelection()?.isCollapsed) return;
    onOpen();
  };

  const activateDetail = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!onOpen) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpen();
    }
  };

  // detailHost gates the ::after bridge band to panels that actually render
  // a card: a status-only panel must not grow the invisible 8px strip.
  return (
    <section
      className={
        hasTodos ? `${styles.panel} ${styles.detailHost}` : styles.panel
      }
      aria-label={title ?? (hasTodos ? t('todo.title') : statusOnlyLabel)}
      tabIndex={0}
    >
      <div className={styles.summary} aria-label={summaryAriaLabel}>
        {hasTodos && onOpen ? (
          <button
            type="button"
            className={styles.progressButton}
            aria-label={summaryAriaLabel}
            onClick={onOpen}
          >
            <span
              className={styles.progressRing}
              style={{ '--todo-progress': String(progress) } as CSSProperties}
              aria-hidden="true"
            />
            <span className={styles.stepText}>
              <span className={styles.fullText}>
                {t('todo.stepProgress', { current: stepIndex, total })}
              </span>
              <span className={styles.compactText}>
                {t('todo.stepFraction', { current: stepIndex, total })}
              </span>
            </span>
          </button>
        ) : hasTodos ? (
          <>
            <span
              className={styles.progressRing}
              style={{ '--todo-progress': String(progress) } as CSSProperties}
              aria-hidden="true"
            />
            <span className={styles.stepText}>
              <span className={styles.fullText}>
                {t('todo.stepProgress', { current: stepIndex, total })}
              </span>
              <span className={styles.compactText}>
                {t('todo.stepFraction', { current: stepIndex, total })}
              </span>
            </span>
          </>
        ) : null}
        {statusItems.map((item, index) => (
          <span key={item.id} className={styles.statusSegmentWrap}>
            {(total > 0 || index > 0) && (
              <span className={styles.separator} aria-hidden="true">
                ·
              </span>
            )}
            {item.onClick ? (
              <button
                type="button"
                className={styles.statusSegmentButton}
                title={item.title}
                aria-label={item.ariaLabel}
                onClick={item.onClick}
              >
                {item.label}
              </button>
            ) : (
              <span className={styles.statusSegment} title={item.title}>
                {item.label}
              </span>
            )}
          </span>
        ))}
      </div>

      {total > 0 && (
        <div
          className={
            onOpen
              ? `${styles.detail} ${styles.detailClickable}`
              : styles.detail
          }
          data-testid="todo-panel-detail"
          role={onOpen ? 'button' : 'tooltip'}
          tabIndex={onOpen ? 0 : undefined}
          // Its own name, not the pill's: two adjacent controls must not
          // announce identically, and todo.detail.show is the catalog string
          // TodoView/PlanExecutionView already use for this action.
          aria-label={onOpen ? t('todo.detail.show') : undefined}
          onClick={onOpen ? openDetail : undefined}
          onKeyDown={onOpen ? activateDetail : undefined}
        >
          {todos.map((todo, index) => (
            <div
              key={`${todo.id || index}:${todo.content}`}
              className={`${styles.item} ${getStatusClass(todo.status)}`}
            >
              <span className={styles.icon} aria-hidden="true">
                {todo.status === 'in_progress' && hasLiveActivity ? (
                  <span className={styles.loadingIcon} />
                ) : (
                  getTodoStatusIcon(todo.status)
                )}
              </span>
              <span className={styles.content} title={todo.content}>
                {todo.content}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
});
