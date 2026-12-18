import type { CSSProperties, ReactNode } from 'react';
import { GitBranchIcon } from 'lucide-react';
import styles from './WebShellSidebar.module.css';

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(' ');
}

export interface SessionRowMetaProps {
  useActionSheet: boolean;
  details?: { activity: { full: string; short?: string }; branch?: string };
  reserveActionsWidth: boolean;
  actionsWidthPx: number;
  hasPrBadge: boolean;
  splitIndicator?: ReactNode;
  prBadge: ReactNode;
  goalMarker: ReactNode;
  scheduledTaskMarker: ReactNode;
  attention?: { short: string; full: string } | null;
  needsUserInput: boolean;
  needsContinuation: boolean;
  continuationLabel: string;
  continuationShortLabel: string;
  running: boolean;
  leftShowsRunningStatus: boolean;
  busyLabel: string;
  gitIcon: ReactNode;
  worktreeLabel?: string;
  /**
   * Compact stack-position pill for a stacked child row. Desktop keeps it in
   * the title line beside the tree toggle; touch puts it on the secondary meta
   * line, and only when that line already exists — a stack marker alone must
   * not turn a single-line phone row into two.
   */
  stackMarker?: ReactNode;
  actionsContent: ReactNode;
}

export function hasMobileSecondaryMeta(
  props: Pick<
    SessionRowMetaProps,
    | 'hasPrBadge'
    | 'goalMarker'
    | 'scheduledTaskMarker'
    | 'attention'
    | 'needsContinuation'
    | 'worktreeLabel'
  >,
): boolean {
  return Boolean(
    props.hasPrBadge ||
      props.goalMarker ||
      props.scheduledTaskMarker ||
      props.attention ||
      props.needsContinuation ||
      props.worktreeLabel,
  );
}

export function SessionRowMeta({
  useActionSheet,
  details,
  reserveActionsWidth,
  actionsWidthPx,
  hasPrBadge,
  splitIndicator,
  prBadge,
  goalMarker,
  scheduledTaskMarker,
  attention,
  needsUserInput,
  needsContinuation,
  continuationLabel,
  continuationShortLabel,
  running,
  leftShowsRunningStatus,
  busyLabel,
  gitIcon,
  worktreeLabel,
  stackMarker,
  actionsContent,
}: SessionRowMetaProps) {
  const loadingSpinner =
    running && !leftShowsRunningStatus ? (
      <span
        className={styles.sessionLoading}
        role="img"
        aria-label={busyLabel}
      />
    ) : null;

  const attentionNode = attention ? (
    <span
      className={cx(
        styles.sessionAttention,
        needsUserInput && styles.sessionAttentionUserInput,
      )}
      aria-label={attention.full}
    >
      {attention.short}
    </span>
  ) : null;

  const continuationNode = needsContinuation ? (
    <span
      className={styles.sessionContinuation}
      aria-label={continuationLabel}
      data-web-shell-session-continuation
    >
      {continuationShortLabel}
    </span>
  ) : null;

  const metaStyle = {
    '--session-actions-width': `${actionsWidthPx}px`,
  } as CSSProperties;

  // Shared by both layouts: the branch glyph stays on otherwise-quiet rows,
  // touch or desktop, and only yields to the running spinner.
  const branchIconNode =
    !running && !attention && !needsContinuation && gitIcon ? (
      <span className={styles.sessionGitIcon}>{gitIcon}</span>
    ) : null;

  if (!useActionSheet && !details) {
    return (
      <>
        {splitIndicator}
        {stackMarker}
        {prBadge}
        {goalMarker}
        <div
          className={cx(
            styles.sessionMetaSlot,
            reserveActionsWidth && styles.sessionMetaSlotReserved,
          )}
          style={metaStyle}
        >
          {scheduledTaskMarker}
          {attentionNode}
          {continuationNode}
          {loadingSpinner ?? branchIconNode}
          {actionsContent}
        </div>
      </>
    );
  }

  const branchLabel = worktreeLabel || details?.branch;
  const prefix =
    details && branchLabel?.match(/^[a-zA-Z0-9_-]{1,8}\/(?=.)/)?.[0];
  const activity = details?.activity;
  const hasSecondaryMeta = hasMobileSecondaryMeta({
    hasPrBadge,
    goalMarker,
    scheduledTaskMarker,
    attention,
    needsContinuation,
    worktreeLabel: branchLabel,
  });
  const shortTime =
    hasSecondaryMeta || Boolean(stackMarker) ? activity?.short : undefined;
  const showSecondary = Boolean(details) || hasSecondaryMeta;

  return (
    <>
      {splitIndicator ? (
        <span className={styles.sessionSplitIndicator}>{splitIndicator}</span>
      ) : null}
      <div
        className={cx(
          styles.sessionMetaSlot,
          reserveActionsWidth && styles.sessionMetaSlotReserved,
        )}
        style={metaStyle}
      >
        {loadingSpinner ?? (!details && branchIconNode)}
        {actionsContent}
      </div>
      {showSecondary && (
        <div
          className={styles.sessionSecondaryMeta}
          data-web-shell-session-secondary-meta=""
        >
          {stackMarker}
          {prBadge}
          {branchLabel && (
            <span
              className={styles.sessionWorktreeBadge}
              data-web-shell-session-worktree={worktreeLabel ? '' : undefined}
              title={branchLabel}
            >
              <GitBranchIcon aria-hidden="true" />
              <span className={styles.sessionWorktreeBadgeText}>
                {details ? (
                  <bdi dir="ltr">
                    {prefix}
                    <span className={styles.branchTail}>
                      <bdi dir="ltr">
                        {branchLabel.slice(prefix?.length ?? 0)}
                      </bdi>
                    </span>
                  </bdi>
                ) : (
                  branchLabel
                )}
              </span>
            </span>
          )}
          {goalMarker}
          {scheduledTaskMarker}
          {attentionNode}
          {continuationNode}
          {activity?.full && (
            <time
              title={shortTime ? activity.full : undefined}
              aria-label={shortTime ? activity.full : undefined}
            >
              {shortTime ?? activity.full}
            </time>
          )}
        </div>
      )}
    </>
  );
}
