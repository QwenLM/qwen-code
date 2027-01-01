import {
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { GitBranchIcon } from 'lucide-react';
import styles from './WebShellSidebar.module.css';

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(' ');
}

function px(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function useCompactPrRowLayout(active: boolean) {
  const wrapperRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (!active || !wrapper?.parentElement) return;
    const row = wrapper.parentElement;
    let resizeObserver: ResizeObserver | undefined;
    let disposed = false;

    const measure = () => {
      if (disposed) return;
      const title = row.querySelector<HTMLElement>(
        ':scope > [data-web-shell-session-title]',
      );
      const meta = wrapper.nextElementSibling;
      if (!title || !(meta instanceof HTMLElement)) return;
      const rowStyle = getComputedStyle(row);
      const contentWidth =
        row.getBoundingClientRect().width -
        px(rowStyle.paddingLeft) -
        px(rowStyle.paddingRight) -
        px(rowStyle.borderLeftWidth) -
        px(rowStyle.borderRightWidth);
      if (contentWidth <= 0) return;
      const titleStyle = getComputedStyle(title);
      const titleReserve =
        48 + px(titleStyle.marginLeft) + px(titleStyle.marginRight);
      let otherWidth = 0;
      let otherCount = 0;
      for (const child of Array.from(row.children)) {
        if (child === title || child === wrapper || child === meta) continue;
        const style = getComputedStyle(child);
        if (style.display === 'none' || style.position === 'absolute') continue;
        const rect = child.getBoundingClientRect();
        if (rect.width <= 0) continue;
        otherWidth += rect.width + px(style.marginLeft) + px(style.marginRight);
        otherCount++;
      }
      const markerGap = px(getComputedStyle(wrapper).columnGap);
      let markerWidth = 0;
      let markerCount = 0;
      for (const child of Array.from(wrapper.children)) {
        const style = getComputedStyle(child);
        if (style.display === 'none') continue;
        const rect = child.getBoundingClientRect();
        if (rect.width <= 0) continue;
        markerWidth +=
          rect.width + px(style.marginLeft) + px(style.marginRight);
        markerCount++;
      }
      if (markerCount > 1) markerWidth += markerGap * (markerCount - 1);
      const rowGap = px(rowStyle.columnGap);
      const inlineBorrow = otherCount === 0 ? 4 : 0;
      const available =
        contentWidth -
        titleReserve -
        otherWidth -
        meta.getBoundingClientRect().width -
        rowGap * (otherCount + 2) +
        inlineBorrow;
      const wrapped = markerWidth > available;
      wrapper.dataset.compactPrMode = wrapped ? 'wrapped' : 'inline';
      wrapper.style.setProperty(
        '--compact-pr-marker-limit',
        `${Math.max(0, available)}px`,
      );
      wrapper.style.setProperty(
        '--compact-pr-inline-margin',
        inlineBorrow ? '-4px' : '0px',
      );
    };

    const observed = new Set<Element>();
    const syncTargets = () => {
      if (!resizeObserver) return;
      const title = row.querySelector<HTMLElement>(
        ':scope > [data-web-shell-session-title]',
      );
      const meta = wrapper.nextElementSibling;
      const targets = new Set<Element>([row]);
      if (meta instanceof HTMLElement) targets.add(meta);
      for (const child of Array.from(row.children)) {
        if (child !== title && child !== wrapper && child !== meta) {
          targets.add(child);
        }
      }
      for (const child of Array.from(wrapper.children)) targets.add(child);
      for (const element of observed) {
        if (targets.has(element)) continue;
        resizeObserver.unobserve(element);
        observed.delete(element);
      }
      for (const target of targets) {
        if (observed.has(target)) continue;
        resizeObserver.observe(target);
        observed.add(target);
      }
    };

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        measure();
        syncTargets();
      });
      syncTargets();
    }
    measure();

    const mutationObserver =
      typeof MutationObserver === 'undefined'
        ? undefined
        : new MutationObserver(() => {
            syncTargets();
            measure();
          });
    mutationObserver?.observe(row, {
      childList: true,
      attributes: true,
      attributeFilter: ['dir'],
    });
    mutationObserver?.observe(wrapper, { childList: true });
    for (
      let ancestor = row.parentElement;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      mutationObserver?.observe(ancestor, {
        attributes: true,
        attributeFilter: ['dir'],
      });
    }
    if (document.fonts?.ready) {
      void document.fonts.ready
        .then(() => {
          if (!disposed) measure();
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      delete wrapper.dataset.compactPrMode;
      wrapper.style.removeProperty('--compact-pr-marker-limit');
      wrapper.style.removeProperty('--compact-pr-inline-margin');
    };
  }, [active]);

  return wrapperRef;
}

export interface SessionRowMetaProps {
  useActionSheet: boolean;
  details?: { activity: { full: string; short?: string }; branch?: string };
  reserveActionsWidth: boolean;
  actionsWidthPx: number;
  backgroundTag?: ReactNode;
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
   * Compact stack-position pill for a stacked row. Desktop keeps it beside
   * the tree toggle; compact desktop rows with a PR badge move it to the
   * wrapped marker line when crowded. Touch puts it on the secondary meta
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
  backgroundTag,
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
  const compactPrMarkersRef = useCompactPrRowLayout(
    !useActionSheet && !details && hasPrBadge,
  );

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
    const markers = (
      <>
        {backgroundTag}
        {stackMarker}
        {prBadge}
        {goalMarker}
      </>
    );
    return (
      <>
        {hasPrBadge ? (
          <div ref={compactPrMarkersRef} className={styles.compactPrMarkers}>
            {markers}
          </div>
        ) : (
          markers
        )}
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
  const showSecondary = Boolean(details) || hasSecondaryMeta;
  const inlineErrorNode =
    secondaryStatusBadge?.kind === 'error' ? secondaryStatusNode : null;

  return (
    <>
      {backgroundTag}
      <div
        className={cx(
          styles.sessionMetaSlot,
          reserveActionsWidth && styles.sessionMetaSlotReserved,
        )}
        style={metaStyle}
      >
        {!showSecondary && (
          <>
            {attentionNode}
            {retryingNode}
            {inlineErrorNode}
            {continuationNode}
          </>
        )}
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
          {retryingNode}
          {secondaryStatusNode}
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
