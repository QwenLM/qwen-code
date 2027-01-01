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

interface CompactPrLayoutResult {
  mode: 'inline' | 'wrapped';
  limit: number;
  inlineMargin: string;
}

interface CompactPrLayoutJob {
  id: symbol;
  compute: () => CompactPrLayoutResult | null;
  apply: (layout: CompactPrLayoutResult) => void;
}

const pendingCompactPrLayouts = new Map<symbol, CompactPrLayoutJob>();
let compactPrFlushQueued = false;

function flushCompactPrLayouts() {
  compactPrFlushQueued = false;
  const jobs = Array.from(pendingCompactPrLayouts.values());
  pendingCompactPrLayouts.clear();
  const results: Array<{
    job: CompactPrLayoutJob;
    layout: CompactPrLayoutResult;
  }> = [];
  for (const job of jobs) {
    const layout = job.compute();
    if (layout) results.push({ job, layout });
  }
  for (const { job, layout } of results) job.apply(layout);
}

function scheduleCompactPrLayout(job: CompactPrLayoutJob) {
  pendingCompactPrLayouts.set(job.id, job);
  if (compactPrFlushQueued) return;
  compactPrFlushQueued = true;
  queueMicrotask(flushCompactPrLayouts);
}

function unscheduleCompactPrLayout(id: symbol) {
  pendingCompactPrLayouts.delete(id);
}

type CompactPrResizeListener = () => void;
const compactPrResizeListeners = new Map<
  Element,
  Set<CompactPrResizeListener>
>();
let sharedCompactPrResizeObserver: ResizeObserver | null = null;

function observeCompactPrResize(
  target: Element,
  listener: CompactPrResizeListener,
) {
  if (typeof ResizeObserver === 'undefined') return;
  let listeners = compactPrResizeListeners.get(target);
  if (!listeners) {
    listeners = new Set();
    compactPrResizeListeners.set(target, listeners);
    if (!sharedCompactPrResizeObserver) {
      sharedCompactPrResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const current = compactPrResizeListeners.get(entry.target);
          if (!current) continue;
          for (const notify of Array.from(current)) notify();
        }
      });
    }
    sharedCompactPrResizeObserver.observe(target);
  }
  listeners.add(listener);
}

function unobserveCompactPrResize(
  target: Element,
  listener: CompactPrResizeListener,
) {
  const listeners = compactPrResizeListeners.get(target);
  if (!listeners) return;
  listeners.delete(listener);
  if (listeners.size > 0) return;
  compactPrResizeListeners.delete(target);
  sharedCompactPrResizeObserver?.unobserve(target);
  if (compactPrResizeListeners.size === 0) {
    sharedCompactPrResizeObserver?.disconnect();
    sharedCompactPrResizeObserver = null;
  }
}

const compactPrDirectionListeners = new Map<() => void, Element>();
let sharedCompactPrDirectionObserver: MutationObserver | null = null;

/* A dir flip changes resolved physical margins: compact PR badges keep a
   physical left margin alongside a logical start margin, so RTL can differ. */
function subscribeCompactPrDirection(listener: () => void, row: Element) {
  compactPrDirectionListeners.set(listener, row);
  if (
    !sharedCompactPrDirectionObserver &&
    typeof MutationObserver !== 'undefined' &&
    typeof document !== 'undefined' &&
    document.documentElement
  ) {
    sharedCompactPrDirectionObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const [notify, element] of compactPrDirectionListeners) {
          if (
            record.target === document.documentElement ||
            record.target.contains(element)
          ) {
            notify();
          }
        }
      }
    });
    sharedCompactPrDirectionObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['dir'],
      subtree: true,
    });
  }
  return () => {
    compactPrDirectionListeners.delete(listener);
    if (compactPrDirectionListeners.size === 0) {
      sharedCompactPrDirectionObserver?.disconnect();
      sharedCompactPrDirectionObserver = null;
    }
  };
}

function useCompactPrRowLayout(active: boolean) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const jobIdRef = useRef<symbol | null>(null);
  if (!jobIdRef.current) jobIdRef.current = Symbol('compact-pr-row');

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (!active || !wrapper?.parentElement) return;
    const row = wrapper.parentElement;
    const jobId = jobIdRef.current!;
    let disposed = false;
    let lastApplied: CompactPrLayoutResult | null = null;

    const measure = (): CompactPrLayoutResult | null => {
      if (disposed) return null;
      const title = row.querySelector<HTMLElement>(
        ':scope > [data-web-shell-session-title]',
      );
      const meta = wrapper.nextElementSibling;
      if (!title || !(meta instanceof HTMLElement)) return null;
      const rowStyle = getComputedStyle(row);
      const contentWidth =
        row.getBoundingClientRect().width -
        px(rowStyle.paddingLeft) -
        px(rowStyle.paddingRight) -
        px(rowStyle.borderLeftWidth) -
        px(rowStyle.borderRightWidth);
      if (contentWidth <= 0) return null;
      const titleStyle = getComputedStyle(title);
      const titleMin =
        px(rowStyle.getPropertyValue('--compact-pr-title-min')) || 48;
      const titleReserve =
        titleMin + px(titleStyle.marginLeft) + px(titleStyle.marginRight);
      let otherWidth = 0;
      let otherCount = 0;
      // The action slot follows the markers. Later siblings own separate lines.
      for (const child of Array.from(row.children)) {
        if (child === wrapper) break;
        if (child === title) continue;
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
      return {
        mode: markerWidth > available ? 'wrapped' : 'inline',
        limit: Math.max(0, available),
        inlineMargin: inlineBorrow ? '-4px' : '0px',
      };
    };

    const apply = (layout: CompactPrLayoutResult) => {
      if (disposed) return;
      if (
        lastApplied &&
        lastApplied.mode === layout.mode &&
        lastApplied.limit === layout.limit &&
        lastApplied.inlineMargin === layout.inlineMargin
      ) {
        return;
      }
      lastApplied = layout;
      if (wrapper.dataset.compactPrMode !== layout.mode) {
        wrapper.dataset.compactPrMode = layout.mode;
      }
      const limit = `${layout.limit}px`;
      if (
        wrapper.style.getPropertyValue('--compact-pr-marker-limit') !== limit
      ) {
        wrapper.style.setProperty('--compact-pr-marker-limit', limit);
      }
      if (
        wrapper.style.getPropertyValue('--compact-pr-inline-margin') !==
        layout.inlineMargin
      ) {
        wrapper.style.setProperty(
          '--compact-pr-inline-margin',
          layout.inlineMargin,
        );
      }
    };

    const job: CompactPrLayoutJob = { id: jobId, compute: measure, apply };
    const schedule = () => {
      if (!disposed) scheduleCompactPrLayout(job);
    };
    const observed = new Set<Element>();

    function onResize() {
      schedule();
    }

    function syncTargets() {
      if (!wrapper) return;
      const title = row.querySelector<HTMLElement>(
        ':scope > [data-web-shell-session-title]',
      );
      const meta = wrapper.nextElementSibling;
      const targets = new Set<Element>([row]);
      if (meta instanceof HTMLElement) targets.add(meta);
      for (const child of Array.from(row.children)) {
        if (child === wrapper) break;
        if (child !== title) targets.add(child);
      }
      for (const child of Array.from(wrapper.children)) targets.add(child);
      for (const element of observed) {
        if (targets.has(element)) continue;
        unobserveCompactPrResize(element, onResize);
        observed.delete(element);
      }
      for (const target of targets) {
        if (observed.has(target)) continue;
        observeCompactPrResize(target, onResize);
        observed.add(target);
      }
    }

    const mutationObserver =
      typeof MutationObserver === 'undefined'
        ? undefined
        : new MutationObserver(() => {
            syncTargets();
            schedule();
          });
    mutationObserver?.observe(row, { childList: true });
    mutationObserver?.observe(wrapper, { childList: true });
    const unsubscribeDirection = subscribeCompactPrDirection(schedule, row);
    syncTargets();
    schedule();

    if (document.fonts?.ready) {
      void document.fonts.ready
        .then(() => {
          if (!disposed) schedule();
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      unscheduleCompactPrLayout(jobId);
      for (const element of observed) {
        unobserveCompactPrResize(element, onResize);
      }
      observed.clear();
      mutationObserver?.disconnect();
      unsubscribeDirection();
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
  pluginTrailing?: ReactNode;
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
  pluginTrailing,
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
          {secondaryStatusBadge?.kind === 'error' ? secondaryStatusNode : null}
          {continuationNode}
          {loadingSpinner ?? branchIconNode}
          {pluginTrailing}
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
  const showBranch = !hasPrBadge && !goalMarker;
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
      {backgroundTag}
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
        {!showSecondary && (compactStatus ?? (showBranch && branchIconNode))}
        {details && loadingSpinner}
        {pluginTrailing}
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
          {scheduledTaskMarker}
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
