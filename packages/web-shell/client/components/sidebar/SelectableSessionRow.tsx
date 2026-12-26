import { useEffect, type FocusEvent, type HTMLAttributes } from 'react';
import { CheckIcon } from 'lucide-react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { SessionTreeToggleButton } from './SessionTreeControls';
import type { SessionTreeRenderOptions } from './sessionTree';
import styles from './WebShellSidebar.module.css';

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(' ');
}

export function treeRowFocusHandlers<T extends HTMLElement>(
  tree?: SessionTreeRenderOptions,
): Pick<HTMLAttributes<T>, 'onFocus' | 'onBlur'> {
  if (!tree?.onRowFocus && !tree?.onRowBlur) return {};
  return {
    onFocus: tree.onRowFocus
      ? (event: FocusEvent<T>) => tree.onRowFocus?.(event.currentTarget)
      : undefined,
    onBlur: tree.onRowBlur
      ? (event: FocusEvent<T>) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
            tree.onRowBlur?.();
          }
        }
      : undefined,
  };
}

export function SelectableSessionRow({
  session,
  identity,
  checked,
  disabled,
  tree,
  onToggle,
  onRefresh,
}: {
  session: DaemonSessionSummary;
  identity: string;
  checked: boolean;
  disabled: boolean;
  tree?: SessionTreeRenderOptions;
  onToggle: () => void;
  onRefresh: (
    identity: string,
    state: Pick<
      DaemonSessionSummary,
      | 'isPinned'
      | 'hasActivePrompt'
      | 'activeWorkState'
      | 'hasRunningBackgroundTasks'
    >,
  ) => void;
}) {
  const { t } = useI18n();
  const {
    isPinned,
    hasActivePrompt,
    activeWorkState,
    hasRunningBackgroundTasks,
  } = session;
  useEffect(() => {
    onRefresh(identity, {
      isPinned,
      hasActivePrompt,
      activeWorkState,
      hasRunningBackgroundTasks,
    });
  }, [
    identity,
    isPinned,
    hasActivePrompt,
    activeWorkState,
    hasRunningBackgroundTasks,
    onRefresh,
  ]);
  // Matches getSessionLabel(session) with no untitled label: selection rows
  // never pass one, so the id prefix stays the fallback.
  const label = session.displayName?.trim() || session.sessionId.slice(0, 8);
  const isChild = Boolean(tree && tree.depth > 0);
  const hasChildren = Boolean(tree && tree.childCount > 0);
  const treeAttrs = isChild
    ? {
        'data-session-tree-depth': tree!.depth,
        'data-session-tree-last-child': tree!.isLastChild ? 'true' : undefined,
      }
    : {};
  const inner = (
    <>
      <span className={styles.selectionCircle} aria-hidden="true">
        {checked && <CheckIcon size={12} strokeWidth={2.5} />}
      </span>
      <span className={styles.sessionText} data-web-shell-session-title>
        <span className={styles.sessionTextInner}>{label}</span>
      </span>
      {!hasChildren && (
        <span className={styles.sessionMetaSlot} aria-hidden="true" />
      )}
    </>
  );
  if (hasChildren) {
    return (
      <div
        className={cx(
          styles.sessionRow,
          styles.selectionRow,
          styles.selectionTreeParentRow,
          isChild && styles.sessionTreeRow,
          checked && styles.selectionRowChecked,
        )}
        {...treeAttrs}
        {...treeRowFocusHandlers<HTMLDivElement>(tree)}
      >
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label={t('sessionsOverview.selectSession', { name: label })}
          disabled={disabled}
          className={styles.selectionTreeParentToggle}
          onClick={onToggle}
        >
          {inner}
        </button>
        <SessionTreeToggleButton
          tree={tree}
          className={styles.sessionTreeToggle}
          dotClassName={styles.sessionTreeCountBadgeDot}
        />
      </div>
    );
  }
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
        isChild && styles.sessionTreeRow,
        checked && styles.selectionRowChecked,
      )}
      onClick={onToggle}
      {...treeAttrs}
      {...treeRowFocusHandlers<HTMLButtonElement>(tree)}
    >
      {inner}
    </button>
  );
}
