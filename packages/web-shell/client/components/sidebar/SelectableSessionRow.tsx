import {
  useEffect,
  useId,
  type FocusEvent,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { CheckIcon, GitBranchIcon } from 'lucide-react';
import { deriveSidebarRowStatus, SessionStatusIcon } from './SessionStatusIcon';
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

export function SelectionContext({
  session,
  current,
  workspace,
  blocked,
}: {
  session: DaemonSessionSummary;
  current: boolean;
  workspace?: string;
  blocked: boolean;
}) {
  const { t } = useI18n();
  const status = deriveSidebarRowStatus(session, false, false, t);
  const branch =
    session.worktree?.branch || session.worktree?.slug || session.branch?.name;
  const state =
    status.attention?.short ??
    status.retryingBadge?.short ??
    status.secondaryStatusBadge?.short ??
    (status.running ? status.busyLabel : undefined);
  const summary = [
    current && t('resume.current'),
    state,
    blocked && !status.running && t('sidebar.deleteUnavailable'),
    workspace,
  ]
    .filter(Boolean)
    .join(' · ');
  if (!summary && !branch) return null;
  return (
    <span className={styles.selectionContext}>
      {status.statusIconKind && (
        <SessionStatusIcon kind={status.statusIconKind} decorative />
      )}
      {summary && <span>{summary}</span>}
      {branch && (
        <span title={branch}>
          <GitBranchIcon size={12} aria-hidden="true" /> {branch}
        </span>
      )}
    </span>
  );
}

export function SelectableSessionRow({
  session,
  context,
  prBadge,
  workspaceRowKey,
  identity,
  checked,
  disabled,
  tree,
  onToggle,
  onRefresh,
}: {
  session: DaemonSessionSummary;
  identity: string;
  workspaceRowKey?: string;
  context: ReactNode;
  prBadge: ReactNode;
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
  const contextId = useId();
  const inner = (
    <>
      <span className={styles.selectionCircle} aria-hidden="true">
        {checked && <CheckIcon size={12} strokeWidth={2.5} />}
      </span>
      <span className={styles.selectionLabel}>
        <span data-web-shell-session-title title={label}>
          {label}
        </span>
        <span id={contextId}>{context}</span>
      </span>
    </>
  );
  return (
    <div
      className={cx(
        styles.sessionRow,
        styles.selectionRow,
        styles.selectionTreeParentRow,
        isChild && styles.sessionTreeRow,
        checked && styles.selectionRowChecked,
      )}
      data-workspace-row={workspaceRowKey}
      data-has-tree-toggle={hasChildren ? 'true' : undefined}
      {...treeAttrs}
      {...treeRowFocusHandlers<HTMLDivElement>(tree)}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-describedby={contextId}
        aria-label={t('sessionsOverview.selectSession', { name: label })}
        disabled={disabled}
        className={styles.selectionTreeParentToggle}
        onClick={onToggle}
      >
        {inner}
      </button>
      {prBadge}
      {hasChildren && (
        <SessionTreeToggleButton
          tree={tree}
          className={styles.sessionTreeToggle}
          dotClassName={styles.sessionTreeCountBadgeDot}
        />
      )}
    </div>
  );
}
