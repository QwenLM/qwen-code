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
  prBadge: ReactNode;
  goalMarker: ReactNode;
  scheduledTaskMarker: ReactNode;
  attention?: { short: string; full: string } | null;
  needsUserInput: boolean;
  retryingBadge?: { short: string; full: string } | null;
  secondaryStatusBadge?: {
    kind: 'error' | 'background';
    short: string;
    full: string;
  } | null;
  needsContinuation: boolean;
  continuationLabel: string;
  continuationShortLabel: string;
  running: boolean;
  leftShowsRunningStatus: boolean;
  busyLabel: string;
  gitIcon: ReactNode;
  gitTitle?: string;
  worktreeLabel?: string;
  /**
   * Compact stack-position pill for a stacked row. Desktop keeps it in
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
    'hasPrBadge' | 'goalMarker' | 'scheduledTaskMarker' | 'worktreeLabel'
  >,
): boolean {
  // Only structural metadata opens a second line on touch/mobile rows; pure
  // status cues (approval, input, retry ratio, error, continuation) stay
  // inline in the trailing meta slot so rows keep a uniform single-line rhythm.
  return Boolean(
    props.hasPrBadge ||
      props.goalMarker ||
      props.scheduledTaskMarker ||
      props.worktreeLabel,
  );
}

export function SessionRowMeta({
  useActionSheet,
  details,
  reserveActionsWidth,
  actionsWidthPx,
  hasPrBadge,
  prBadge,
  goalMarker,
  scheduledTaskMarker,
  attention,
  needsUserInput,
  retryingBadge,
  secondaryStatusBadge,
  needsContinuation,
  continuationLabel,
  continuationShortLabel,
  running,
  leftShowsRunningStatus,
  busyLabel,
  gitIcon,
  gitTitle,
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

  const retryingNode = retryingBadge ? (
    <span
      className={styles.sessionRetryingBadge}
      aria-hidden="true"
      title={retryingBadge.full}
      data-web-shell-session-retrying-badge=""
    >
      {retryingBadge.short}
    </span>
  ) : null;

  const secondaryStatusNode = secondaryStatusBadge ? (
    <span
      className={
        secondaryStatusBadge.kind === 'error'
          ? styles.sessionErrorBadge
          : styles.sessionBackgroundBadge
      }
      aria-hidden="true"
      title={secondaryStatusBadge.full}
      data-web-shell-session-secondary-status={secondaryStatusBadge.kind}
    >
      {secondaryStatusBadge.short}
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
    !running &&
    !attention &&
    !retryingBadge &&
    !needsContinuation &&
    secondaryStatusBadge?.kind !== 'error' &&
    gitIcon ? (
      <span className={styles.sessionGitIcon} title={gitTitle}>
        {gitIcon}
      </span>
    ) : null;

  if (!useActionSheet && !details) {
    return (
      <>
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
          {retryingNode}
          {secondaryStatusBadge?.kind === 'error' ? secondaryStatusNode : null}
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
    worktreeLabel: branchLabel,
  });
  const showSecondary =
    Boolean(details) || (useActionSheet && hasSecondaryMeta);
  // PR and goal buttons are actions, not candidates for the single passive cue.
  const compactStatus =
    attentionNode ??
    continuationNode ??
    (secondaryStatusBadge?.kind === 'error' ? secondaryStatusNode : null) ??
    retryingNode ??
    loadingSpinner;
  const showStack = Boolean(stackMarker && (!useActionSheet || showSecondary));
  const showSchedule = Boolean(scheduledTaskMarker && !compactStatus);
  const showBranch = !compactStatus && !hasPrBadge && !goalMarker;
  const hasStatusSecondary = Boolean(
    attention ||
      retryingBadge ||
      secondaryStatusBadge?.kind === 'error' ||
      needsContinuation,
  );
  const shortTime =
    hasSecondaryMeta || hasStatusSecondary || Boolean(stackMarker)
      ? activity?.short
      : undefined;
  return (
    <>
      {!showSecondary && (
        <>
          {showStack && stackMarker}
          {prBadge}
          {goalMarker}
        </>
      )}
      <div
        className={cx(
          styles.sessionMetaSlot,
          reserveActionsWidth && styles.sessionMetaSlotReserved,
        )}
        style={metaStyle}
      >
        {!showSecondary && (
          <>
            {compactStatus}
            {showSchedule && scheduledTaskMarker}
            {showBranch && !running && gitIcon && (
              <span className={styles.sessionGitIcon} title={gitTitle}>
                {gitIcon}
              </span>
            )}
          </>
        )}
        {details && loadingSpinner}
        {actionsContent}
      </div>
      {showSecondary && (
        <div
          className={styles.sessionSecondaryMeta}
          data-web-shell-session-secondary-meta=""
        >
          {!details && compactStatus}
          {(details || showStack) && stackMarker}
          {prBadge}
          {(details || showBranch) && branchLabel && (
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
          {(details || showSchedule) && scheduledTaskMarker}
          {details && (
            <>
              {attentionNode}
              {retryingNode}
              {secondaryStatusNode}
              {continuationNode}
            </>
          )}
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
