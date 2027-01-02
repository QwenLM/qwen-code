import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  Fragment,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionPrRetargetInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Clock3Icon,
  CopyIcon,
  CornerUpLeftIcon,
  ExternalLinkIcon,
  FolderClosedIcon,
  GitBranchIcon,
  ListTreeIcon,
  MessageSquareTextIcon,
  PanelRightIcon,
  RadioTowerIcon,
  RefreshCwIcon,
  TerminalIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  pickTooltipPriorTitle,
  useSessionTitleHistory,
  type SessionTitleHistoryLoader,
} from './sessionTitleHistory';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
import { syncSessionPrHandledInEventInbox } from '../event-inbox/event-inbox-pr-sync';
import { parseGitHubPrUrl, usePrLinkOpener } from '../pr-panel/pr-link';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import {
  classifySessionBackgroundState,
  resolveLastChatTimestamp,
} from '../../utils/session-background-status';
import type { SessionStackDetails } from './SessionTreeControls';
import { formatRetryStatusLabel } from './retry-status-label';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { formatDateTime } from '../../utils/formatDateTime';
import { writeClipboardText } from '../../utils/clipboard';
import { isExternalOpenUrl } from '../../utils/externalOpen';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from '../ui/popover';
import {
  SessionIssueStateIcon,
  SessionPrStateIcon,
  sessionIssueStateLabel,
  sessionPrStateLabel,
} from '../SessionPrStateIcon';
import {
  acknowledgePrAttention,
  derivePrAttention,
  ensurePrAttentionBaseline,
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
} from '../../utils/prAttention';
import {
  PrAttentionDetailList,
  PrBadgeInDetailsAnchor,
  describeCompactPrStatus,
  describeSessionWatch,
  PrAttentionSignalRow,
  describePrAttention,
  isTerminalSessionPr,
  openableSessionPrs,
  selectPrimaryPrAttentionItem,
  usePrConsoleOpener,
} from '../SessionPrBadge';
import { stackMemberSummary, StackPrSignal } from '../StackPrStatus';
import { isDelivery, selectStackMemberDeliveryPr } from './session-stack';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { useAutofixPrOptional } from '../autofixPr/AutofixPrContext';
import { usePrDiscussionOptional } from '../pr/PrDiscussionContext';
import { parseInspectableGitHubPr } from '../pr/pr-discussion-utils';
import { Button } from '../ui/button';
import { SessionProgress } from '../SessionProgress';
import { useSessionPrRowActions } from './SessionPrActionControls';
import { SessionPrStackHint } from './SessionPrStackHint';
import {
  STACK_DEFAULT_BRANCH_PREFETCH_SENTINEL,
  deriveSessionPrStackRetargetContext,
  hasStackRelationship,
  isFallbackFeatureBranchName,
  useStackCatalogSessions,
  useStackSyncFollowUpHandler,
  type SessionPrStackRetargetContext,
  type StackSyncFollowUpHandler,
} from './session-pr-stack-context';
import {
  SESSION_PR_RETARGET_FEATURE,
  type SessionPrActionHandlers,
} from './session-pr-actions';
import {
  SessionStatusIcon,
  resolveSidebarSessionStatus,
} from './SessionStatusIcon';
import styles from './WebShellSidebar.module.css';
import { resolveSessionDetailsCollisionBoundary } from './sessionDetailsCollisionBoundary';
import {
  SidebarHoverSuppressionContext,
  dismissPrBadgeTooltips,
  getSessionDetailsFocus,
  preemptSessionDetailsHover,
  subscribeSessionDetailsHoverDismiss,
  subscribeSessionDetailsHoverPreempt,
} from './sidebar-hover-suppression';

export interface SessionDetailsParentInfo {
  label: string;
  /** False when the label is the generic fallback rather than a resolved name. */
  hasResolvedName?: boolean;
  onOpen?: () => void;
}

export interface SessionDetailsContentProps {
  session: DaemonSessionSummary;
  label: string;
  time: string;
  completedUnread: boolean;
  statusLabel?: string;
  suppressStatusDot?: boolean;
  workspaceLabel?: string;
  parentSession?: SessionDetailsParentInfo;
  childSessionCount?: number;
  /** Full stacked-session chain, bottom → top; hidden when omitted. */
  stack?: SessionStackDetails;
  /** Optional catalog sessions for stack retarget derivation (defaults to passive catalog cache). */
  stackSessions?: readonly DaemonSessionSummary[];
  /** Optional follow-up sender for safe session-side rebase + retarget. */
  onSendSyncFollowUp?: StackSyncFollowUpHandler;
  details?: ReactNode;
  onLoadTitleHistory?: SessionTitleHistoryLoader;
  onOpenTitleHistory?: () => void;
  readOnly?: boolean;
  disablePrActions?: boolean;
  onRefreshPr?: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrInfo | void>;
  prActions?: SessionPrActionHandlers;
  /** Opens a bound PR in the in-app decision console; false falls back to GitHub. */
  onOpenPrConsole?: (pr: DaemonSessionPrInfo) => boolean | void;
  variant?: 'popover' | 'sheet' | 'sidebar';
  actionTabIndex?: number;
  copyButtonTabIndex?: number;
  copyButtonRef?: RefObject<HTMLButtonElement | null>;
  resetSignal?: boolean;
  onActionTriggered?: () => void;
}

function extractRefreshErrorMessage(error: unknown): string {
  const httpStatus =
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : undefined;
  const httpBody =
    typeof error === 'object' && error !== null && 'body' in error
      ? (error as { body?: unknown }).body
      : undefined;
  const bodyError =
    typeof httpBody === 'object' &&
    httpBody !== null &&
    'error' in httpBody &&
    typeof (httpBody as { error?: unknown }).error === 'string' &&
    (httpBody as { error: string }).error.trim()
      ? (httpBody as { error: string }).error
      : undefined;
  if (httpStatus !== undefined) {
    return bodyError ?? `HTTP ${httpStatus}`;
  }
  return error instanceof Error ? error.message : String(error);
}

interface RefreshedPrOverride {
  pr: DaemonSessionPrInfo;
  baseState?: DaemonSessionPrInfo['state'];
  baseObservedAt?: string;
}

function resolveDisplayedPr(
  catalogPr: DaemonSessionPrInfo,
  override: RefreshedPrOverride | undefined,
): DaemonSessionPrInfo {
  if (!override || override.pr.number !== catalogPr.number) {
    return catalogPr;
  }
  const catalogAdvancedFromBase =
    catalogPr.state !== override.baseState ||
    catalogPr.activity?.observedAt !== override.baseObservedAt;
  if (!catalogAdvancedFromBase) {
    return override.pr;
  }
  const overrideObservedAt = override.pr.activity?.observedAt;
  const catalogObservedAt = catalogPr.activity?.observedAt;
  if (overrideObservedAt && catalogObservedAt) {
    const overrideMs = Date.parse(overrideObservedAt);
    const catalogMs = Date.parse(catalogObservedAt);
    if (Number.isFinite(overrideMs) && Number.isFinite(catalogMs)) {
      return catalogMs >= overrideMs ? catalogPr : override.pr;
    }
  }
  return catalogPr;
}

function canRefreshPr(pr: DaemonSessionPrInfo): boolean {
  if (pr.state === 'merged' || pr.state === 'closed') return false;
  let url: URL;
  try {
    url = new URL(pr.url);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  return new RegExp(
    `^/[^/]+/[^/]+/pull/${pr.number}(?:/|\\.diff$|\\.patch$|$)`,
  ).test(url.pathname);
}

function SessionPrDetailGroup({
  session,
  catalogPr,
  pr,
  variant,
  readOnly,
  disablePrActions,
  openPrLinks,
  onOpenPrConsole,
  onRefreshPr,
  prActions,
  stackContext,
  onSendSyncFollowUp,
  refreshing,
  refreshError,
  actionTabIndex,
  resetSignal,
  onActionTriggered,
  onRefreshClick,
  onPrUpdated,
}: {
  session: DaemonSessionSummary;
  catalogPr: DaemonSessionPrInfo;
  pr: DaemonSessionPrInfo;
  variant: SessionDetailsContentProps['variant'];
  readOnly: boolean;
  disablePrActions: boolean;
  openPrLinks?: (url: string) => void;
  onOpenPrConsole?: (pr: DaemonSessionPrInfo) => boolean | void;
  onRefreshPr?: SessionDetailsContentProps['onRefreshPr'];
  prActions?: SessionPrActionHandlers;
  stackContext?: SessionPrStackRetargetContext;
  onSendSyncFollowUp?: StackSyncFollowUpHandler;
  refreshing: boolean;
  refreshError?: { url: string; message: string };
  actionTabIndex?: number;
  resetSignal: boolean;
  onActionTriggered?: () => void;
  onRefreshClick: () => void;
  onPrUpdated: (
    catalogPr: DaemonSessionPrInfo,
    displayedPr: DaemonSessionPrInfo,
    updatedPr: DaemonSessionPrInfo,
  ) => void;
}) {
  const { t } = useI18n();
  const workspaceRuntime = useOptionalWorkspaceRuntime();
  const openExternalLink = useExternalLinkOpener();
  const prDiscussion = usePrDiscussionOptional();
  const openPrLink = usePrLinkOpener();
  const attention = derivePrAttention(session.sessionId, pr);
  const stateLabel = sessionPrStateLabel(t, pr.state, attention.isDraft);
  const autofix = useAutofixPrOptional();
  const isSheet = variant === 'sheet';
  const watch =
    !disablePrActions &&
    variant === 'sidebar' &&
    describeSessionWatch(autofix, [pr], t);
  const described = describePrAttention(attention, t);
  const primaryItem = isSheet
    ? selectPrimaryPrAttentionItem(described)
    : undefined;
  const detailDescribed = primaryItem
    ? {
        ...described,
        items: described.items.filter((item) => item.kind !== primaryItem.kind),
        // The promoted signal is already announced by the callout below, so
        // the link's sr-only suffix must not repeat it. Most kinds push the
        // same string into both lists, but `approved` pushes the bare title
        // as the item label and `title: approvers` as the aria label, so the
        // pair is reconstructed from the item's own detail rather than
        // relying on the two strings coinciding.
        ariaLabels: described.ariaLabels.filter(
          (label) =>
            label !== primaryItem.label &&
            label !==
              (primaryItem.detail
                ? `${primaryItem.label}: ${primaryItem.detail}`
                : primaryItem.label),
        ),
      }
    : described;
  const refreshable = Boolean(onRefreshPr && canRefreshPr(pr));
  const keepRefreshFocus = variant === 'sidebar';
  const groupRef = useRef<HTMLDivElement>(null);
  const refreshButtonHadFocusRef = useRef(false);
  const wasRefreshableRef = useRef(refreshable);
  useLayoutEffect(() => {
    const wasRefreshable = wasRefreshableRef.current;
    wasRefreshableRef.current = refreshable;
    if (
      !keepRefreshFocus ||
      !wasRefreshable ||
      refreshable ||
      !refreshButtonHadFocusRef.current
    ) {
      return;
    }
    refreshButtonHadFocusRef.current = false;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    groupRef.current
      ?.querySelector<HTMLElement>('a[href]')
      ?.focus({ preventScroll: true });
  }, [keepRefreshFocus, refreshable]);
  const srSuffix = [stateLabel, ...detailDescribed.ariaLabels]
    .filter(Boolean)
    .join(' · ');
  const inspectable =
    !readOnly &&
    parseInspectableGitHubPr(pr) !== null &&
    Boolean(prDiscussion?.canInspectPr(session, pr));
  const handleInspectPr = () => {
    onActionTriggered?.();
    prDiscussion?.openPrDiscussion(session, pr);
  };
  const rowActions = useSessionPrRowActions({
    sessionId: session.sessionId,
    workspaceCwd: session.workspaceCwd,
    catalogPr,
    pr,
    attention,
    prActions,
    stackContext,
    onSendSyncFollowUp,
    readOnly,
    actionTabIndex,
    resetSignal,
    onPrUpdated,
    onPrActionCompleted: (action, context) => {
      if (action === 'auto_merge_disabled') return;
      void syncSessionPrHandledInEventInbox({
        session,
        prUrl: context?.prUrl ?? pr.url,
        expectedHeadSha: context?.headSha ?? pr.activity?.headSha,
        includeMergeReady:
          action === 'merged' || action === 'auto_merge_enabled',
        client: workspaceRuntime?.client,
        workspaces: workspaceRuntime?.capabilities?.workspaces,
      });
    },
  });

  return (
    <div
      ref={groupRef}
      className={styles.sessionDetailsPrGroup}
      data-web-shell-session-pr-group={pr.number}
      data-web-shell-session-pr-action-open={
        rowActions.overlayOpen ? 'true' : undefined
      }
    >
      <div
        className={`${styles.sessionDetailsRow} ${styles.sessionDetailsPrRow}`}
      >
        <SessionPrStateIcon state={pr.state} isDraft={attention.isDraft} />
        <a
          className="inline-flex shrink-0 items-center gap-1"
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          title={pr.url}
          data-web-shell-session-pr-open-console={
            onOpenPrConsole ? pr.number : undefined
          }
          onClick={(event) => {
            event.stopPropagation();
            const plainClick = !(
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            );
            if (onOpenPrConsole && plainClick) {
              event.preventDefault();
              const handled = onOpenPrConsole(pr);
              if (handled !== false) {
                acknowledgePrAttention(session.sessionId, pr);
                onActionTriggered?.();
                return;
              }
              const openedByShell = openExternalLink(event, pr.url, {
                onOpened: () => acknowledgePrAttention(session.sessionId, pr),
              });
              if (openedByShell) return;
              window.open(pr.url, '_blank', 'noopener,noreferrer');
              acknowledgePrAttention(session.sessionId, pr);
              return;
            }
            // Same rule as the badge: acknowledge only once the PR really
            // opened, so a failed desktop open keeps the signal.
            const openedByShell = openExternalLink(event, pr.url, {
              onOpened: () => acknowledgePrAttention(session.sessionId, pr),
            });
            if (!openedByShell) acknowledgePrAttention(session.sessionId, pr);
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.stopPropagation();
            acknowledgePrAttention(session.sessionId, pr);
          }}
        >
          {t('sidebar.sessionPr', { number: pr.number })}
          {srSuffix ? (
            <span className="sr-only">{` · ${srSuffix}`}</span>
          ) : null}
        </a>
        {variant === 'sidebar' && stateLabel && (
          <span aria-hidden="true" className="text-xs text-muted-foreground">
            {stateLabel}
          </span>
        )}
        {watch && (
          <span
            className="text-xs text-muted-foreground"
            data-web-shell-pr-watch-summary=""
          >
            {watch.detail}
          </span>
        )}
        {((!readOnly && openPrLink) ||
          onOpenPrConsole ||
          refreshable ||
          inspectable) && (
          <div
            className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-0.5"
            data-web-shell-session-pr-tools={pr.number}
          >
            {inspectable && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                tabIndex={actionTabIndex}
                aria-label={t('prDiscussion.inspectAriaLabel', {
                  number: pr.number,
                })}
                title={t('prDiscussion.inspectHint', { number: pr.number })}
                className="shrink-0 gap-1.5 px-2 text-xs max-md:min-h-11"
                data-web-shell-session-pr-discussion={pr.url}
                onClick={handleInspectPr}
              >
                <MessageSquareTextIcon aria-hidden="true" />
                {t('prDiscussion.inspect')}
              </Button>
            )}
            {!readOnly && openPrLink && (
              <Button
                type="button"
                variant="ghost"
                size={isSheet ? 'sm' : 'icon-xs'}
                tabIndex={actionTabIndex}
                aria-label={t('prPanel.actions.openInPanelFor', {
                  number: pr.number,
                })}
                title={t('prPanel.actions.openInPanelFor', {
                  number: pr.number,
                })}
                className={
                  isSheet
                    ? 'shrink-0 gap-1 px-2 text-xs max-md:min-h-11 max-sm:min-w-10'
                    : 'shrink-0 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11'
                }
                data-web-shell-session-pr-open-panel={pr.number}
                onClick={(event) => {
                  event.stopPropagation();
                  const parsed = parseGitHubPrUrl(pr.url);
                  const opened = openPrLink({
                    prNumber: pr.number,
                    prUrl: parsed?.url ?? pr.url,
                    ...(parsed?.repoSlug ? { repo: parsed.repoSlug } : {}),
                    prState: attention.isDraft ? 'draft' : pr.state,
                    workspaceCwd: session.workspaceCwd,
                  });
                  if (opened) {
                    acknowledgePrAttention(session.sessionId, pr);
                    onActionTriggered?.();
                  }
                }}
              >
                <PanelRightIcon aria-hidden="true" />
                <span className={isSheet ? 'max-sm:sr-only' : 'sr-only'}>
                  {t('prPanel.actions.openInPanel')}
                </span>
              </Button>
            )}
            {onOpenPrConsole ? (
              <a
                className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                aria-label={t('sidebar.sessionPrOpenExternal', {
                  number: pr.number,
                })}
                title={t('sidebar.sessionPrOpenExternal', {
                  number: pr.number,
                })}
                data-web-shell-session-pr-open-external={pr.number}
                onClick={(event) => {
                  event.stopPropagation();
                  const openedByShell = openExternalLink(event, pr.url, {
                    onOpened: () =>
                      acknowledgePrAttention(session.sessionId, pr),
                  });
                  if (!openedByShell)
                    acknowledgePrAttention(session.sessionId, pr);
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.stopPropagation();
                  acknowledgePrAttention(session.sessionId, pr);
                }}
              >
                <ExternalLinkIcon size={12} aria-hidden="true" />
              </a>
            ) : null}
            {refreshable && (
              <Button
                type="button"
                variant="ghost"
                size={isSheet ? 'sm' : 'icon-xs'}
                tabIndex={actionTabIndex}
                {...(keepRefreshFocus
                  ? { 'aria-disabled': refreshing || undefined }
                  : { disabled: refreshing })}
                aria-busy={refreshing}
                onFocus={() => {
                  if (keepRefreshFocus) refreshButtonHadFocusRef.current = true;
                }}
                aria-label={t(
                  refreshing
                    ? 'sidebar.sessionPrRefreshingFor'
                    : 'sidebar.sessionPrRefreshFor',
                  { number: pr.number },
                )}
                title={t(
                  refreshing
                    ? 'sidebar.sessionPrRefreshingFor'
                    : 'sidebar.sessionPrRefreshFor',
                  { number: pr.number },
                )}
                className={
                  isSheet
                    ? 'shrink-0 gap-1.5 px-2 text-xs max-md:min-h-11 max-sm:min-w-10'
                    : 'shrink-0 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11'
                }
                data-web-shell-session-pr-refresh={pr.url}
                onClick={onRefreshClick}
              >
                <RefreshCwIcon
                  className={refreshing ? 'animate-spin' : undefined}
                  aria-hidden="true"
                />
                <span className={isSheet ? 'max-sm:sr-only' : 'sr-only'}>
                  {refreshing
                    ? t('sidebar.sessionPrRefreshing')
                    : t('sidebar.sessionPrRefresh')}
                </span>
              </Button>
            )}
          </div>
        )}
        {!readOnly && openPrLinks && !session.isArchived && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            tabIndex={actionTabIndex}
            onClick={(event) => {
              event.stopPropagation();
              onActionTriggered?.();
              openPrLinks(pr.url);
            }}
          >
            {t('autofixPrWatches.title')}
          </Button>
        )}
        {!readOnly && (
          <AutofixPrActionButton
            prNumber={pr.number}
            prUrl={pr.url}
            prState={pr.state}
            workspaceCwd={session.workspaceCwd}
            targetSession={{
              sessionId: session.sessionId,
              isArchived: session.isArchived === true,
              worktreeRemoved: session.worktree?.worktreeRemoved !== undefined,
            }}
            compact={!isSheet}
            tabIndex={actionTabIndex}
            onTriggered={onActionTriggered}
            onStarted={() => {
              void syncSessionPrHandledInEventInbox({
                session,
                prUrl: pr.url,
                expectedHeadSha: pr.activity?.headSha,
                client: workspaceRuntime?.client,
                workspaces: workspaceRuntime?.capabilities?.workspaces,
              });
            }}
          />
        )}
      </div>
      {primaryItem && (
        <div
          className="rounded-md border border-border/60 bg-background/70 px-2 py-1 text-sm text-foreground"
          data-web-shell-session-pr-primary={primaryItem.kind}
        >
          <PrAttentionSignalRow item={primaryItem} />
        </div>
      )}
      <SessionPrStackHint stackContext={stackContext} prNumber={pr.number} />
      <PrAttentionDetailList
        described={detailDescribed}
        className={styles.sessionDetailsPrAttention}
      />
      {rowActions.footer}
      {refreshError?.url === pr.url && (
        <div
          role="status"
          className="text-xs text-destructive [overflow-wrap:anywhere]"
          data-web-shell-session-pr-refresh-error={pr.url}
        >
          {t('sidebar.sessionPrRefreshFailed')} {refreshError.message}
        </div>
      )}
    </div>
  );
}

export function SessionDetailsContent({
  session,
  label,
  time,
  completedUnread,
  statusLabel,
  suppressStatusDot = false,
  workspaceLabel,
  parentSession,
  childSessionCount,
  stack,
  stackSessions,
  onSendSyncFollowUp,
  details,
  onLoadTitleHistory,
  onOpenTitleHistory,
  readOnly = false,
  disablePrActions = false,
  onRefreshPr,
  prActions,
  onOpenPrConsole,
  variant = 'popover',
  actionTabIndex,
  copyButtonTabIndex,
  copyButtonRef,
  resetSignal = true,
  onActionTriggered,
}: SessionDetailsContentProps) {
  const { t } = useI18n();
  const { result: titleHistory } = useSessionTitleHistory(
    onLoadTitleHistory,
    `${session.workspaceCwd ?? ''}:${session.sessionId}:${label}`,
    Boolean(onLoadTitleHistory && resetSignal),
  );
  const priorTitle = pickTooltipPriorTitle(titleHistory?.history ?? [], label);
  const openPrLinks = useAutofixPrOptional()?.openPrLinks;
  const openExternalLink = useExternalLinkOpener();
  const prConsoleContextOpener = usePrConsoleOpener();
  const contextSendSyncFollowUp = useStackSyncFollowUpHandler();
  // Managed surfaces disable local PR actions without being read-only, so both
  // flags must gate every local daemon context.
  const localDaemonPrContextDisabled = readOnly || disablePrActions;
  const resolvedSendSyncFollowUp =
    session.isArchived || localDaemonPrContextDisabled
      ? undefined
      : (onSendSyncFollowUp ?? contextSendSyncFollowUp);
  const cachedCatalogSessions = useStackCatalogSessions(
    session.workspaceCwd,
    !localDaemonPrContextDisabled &&
      stackSessions === undefined &&
      (session.prs?.length ?? 0) > 0,
  );
  const effectiveStackSessions = stackSessions ?? cachedCatalogSessions;
  const workspaceRuntime = useOptionalWorkspaceRuntime();
  const workspaceRetargetAvailable =
    !disablePrActions &&
    workspaceRuntime?.capabilities?.features?.includes(
      SESSION_PR_RETARGET_FEATURE,
    ) === true;
  const waitsForResolvedDefaultBranch =
    Boolean(prActions?.retarget?.getRetargetInfo) || workspaceRetargetAvailable;
  const [stackDefaultBranchByPrUrl, setStackDefaultBranchByPrUrl] = useState<
    Record<string, string>
  >({});
  const requestedDefaultBranches = useRef(new Set<string>());
  const openPrConsole = useMemo(() => {
    if (onOpenPrConsole) return onOpenPrConsole;
    if (!prConsoleContextOpener) return undefined;
    return (pr: DaemonSessionPrInfo) =>
      prConsoleContextOpener({
        number: pr.number,
        url: pr.url,
        workspaceCwd: session.workspaceCwd,
      });
  }, [onOpenPrConsole, prConsoleContextOpener, session.workspaceCwd]);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>(
    'idle',
  );
  const copyAttemptRef = useRef(0);
  const copyResetTimerRef = useRef<number | undefined>(undefined);
  const [refreshingPrUrls, setRefreshingPrUrls] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [refreshError, setRefreshError] = useState<{
    url: string;
    message: string;
  }>();
  const [refreshedPrOverrides, setRefreshedPrOverrides] = useState<
    Readonly<Record<string, RefreshedPrOverride>>
  >({});
  const [showTerminalPrs, setShowTerminalPrs] = useState(false);
  const sessionGenerationRef = useRef(0);
  useEffect(() => {
    sessionGenerationRef.current += 1;
    setRefreshingPrUrls(new Set());
    setRefreshError(undefined);
    setRefreshedPrOverrides({});
    setStackDefaultBranchByPrUrl({});
    requestedDefaultBranches.current = new Set();
  }, [session.sessionId]);
  useEffect(() => {
    const retargetGetter = prActions?.retarget?.getRetargetInfo;
    const workspaceClient = workspaceRuntime?.client;
    const requested = requestedDefaultBranches.current;
    const candidates = new Map<string, DaemonSessionPrInfo>();
    for (const candidate of session.prs ?? []) {
      candidates.set(candidate.url, candidate);
    }
    for (const override of Object.values(refreshedPrOverrides)) {
      candidates.set(override.pr.url, override.pr);
    }
    for (const candidate of candidates.values()) {
      if (
        candidate.state === 'merged' ||
        candidate.state === 'closed' ||
        requested.has(candidate.url)
      ) {
        continue;
      }
      const context = deriveSessionPrStackRetargetContext(
        effectiveStackSessions,
        session,
        candidate,
        { defaultBranch: STACK_DEFAULT_BRANCH_PREFETCH_SENTINEL },
      );
      if (
        !hasStackRelationship(context) &&
        !isFallbackFeatureBranchName(candidate.baseRefName)
      ) {
        continue;
      }
      let promise: Promise<DaemonSessionPrRetargetInfo> | undefined;
      if (retargetGetter) {
        promise = Promise.resolve(retargetGetter(candidate));
      } else if (workspaceClient && workspaceRetargetAvailable) {
        const scoped = workspaceClient.workspaceByCwd(session.workspaceCwd);
        if (typeof scoped.getSessionPrRetargetInfo === 'function') {
          promise = Promise.resolve(
            scoped.getSessionPrRetargetInfo(
              session.sessionId,
              candidate.number,
            ),
          );
        }
      }
      if (!promise) continue;
      requested.add(candidate.url);
      void promise
        .then((info) => {
          if (requested !== requestedDefaultBranches.current) return;
          const defaultBranch = info?.defaultBranch?.trim();
          if (!defaultBranch) return;
          setStackDefaultBranchByPrUrl((current) =>
            current[candidate.url] === defaultBranch
              ? current
              : { ...current, [candidate.url]: defaultBranch },
          );
        })
        .catch(() => requested.delete(candidate.url));
    }
  }, [
    effectiveStackSessions,
    prActions,
    refreshedPrOverrides,
    session,
    workspaceRetargetAvailable,
    workspaceRuntime,
  ]);

  const applyUpdatedPr = useCallback(
    (
      catalogPr: DaemonSessionPrInfo,
      displayedPr: DaemonSessionPrInfo,
      updatedPr: DaemonSessionPrInfo,
    ) => {
      const entry: RefreshedPrOverride = {
        pr: updatedPr,
        baseState: catalogPr.state,
        baseObservedAt: catalogPr.activity?.observedAt,
      };
      setRefreshedPrOverrides((current) => ({
        ...current,
        [catalogPr.url]: entry,
        ...(displayedPr.url !== catalogPr.url
          ? { [displayedPr.url]: entry }
          : {}),
        ...(updatedPr.url !== catalogPr.url ? { [updatedPr.url]: entry } : {}),
      }));
    },
    [],
  );
  const refreshPr = async (
    catalogPr: DaemonSessionPrInfo,
    displayedPr: DaemonSessionPrInfo,
  ): Promise<void> => {
    if (!onRefreshPr || refreshingPrUrls.has(displayedPr.url)) return;
    const generation = sessionGenerationRef.current;
    setRefreshingPrUrls((current) => new Set(current).add(displayedPr.url));
    setRefreshError(undefined);
    try {
      const refreshed = await onRefreshPr(displayedPr);
      if (sessionGenerationRef.current !== generation) return;
      if (refreshed && typeof refreshed === 'object') {
        applyUpdatedPr(catalogPr, displayedPr, refreshed);
      }
    } catch (error) {
      if (sessionGenerationRef.current !== generation) return;
      setRefreshError({
        url: displayedPr.url,
        message: extractRefreshErrorMessage(error),
      });
    } finally {
      if (sessionGenerationRef.current === generation) {
        setRefreshingPrUrls((current) => {
          const next = new Set(current);
          next.delete(displayedPr.url);
          return next;
        });
      }
    }
  };

  useEffect(() => {
    return () => {
      window.clearTimeout(copyResetTimerRef.current);
      copyAttemptRef.current += 1;
    };
  }, []);

  useEffect(() => {
    copyAttemptRef.current += 1;
    window.clearTimeout(copyResetTimerRef.current);
    setCopyStatus('idle');
    setRefreshError(undefined);
    setShowTerminalPrs(false);
  }, [session.sessionId, resetSignal]);

  const folderPath = session.workspaceCwd;
  const branch =
    session.worktree?.branch || session.worktree?.slug || session.branch?.name;
  const newestFirstEntries = useMemo(
    () =>
      // openableSessionPrs already collapses repeated binding URLs, so rows
      // keyed by URL stay unique without a second dedupe here.
      openableSessionPrs(session.prs ?? [])
        .reverse()
        .map((catalogPr) => ({
          catalogPr,
          pr: resolveDisplayedPr(
            catalogPr,
            refreshedPrOverrides[catalogPr.url],
          ),
        })),
    [session.prs, refreshedPrOverrides],
  );
  const { activeEntries, terminalEntries } = useMemo(() => {
    const active: typeof newestFirstEntries = [];
    const terminal: typeof newestFirstEntries = [];
    for (const entry of newestFirstEntries) {
      if (isTerminalSessionPr(entry.pr)) {
        terminal.push(entry);
      } else {
        active.push(entry);
      }
    }
    return { activeEntries: active, terminalEntries: terminal };
  }, [newestFirstEntries]);
  const isSheet = variant === 'sheet';
  const sidebarPreview = variant === 'sidebar' && newestFirstEntries.length > 0;
  // Keep a PR visible (and its focused control mounted) across live updates
  // until the preview closes, even after it merges or new PRs arrive.
  const [preview, setPreview] = useState({
    sessionId: session.sessionId,
    resetSignal,
    retainedUrls: [] as string[],
  });
  const previewReset =
    preview.sessionId !== session.sessionId ||
    preview.resetSignal !== resetSignal;
  const retainedUrls = previewReset ? [] : preview.retainedUrls;
  const retainedTerminalEntries = sidebarPreview
    ? terminalEntries.filter(({ catalogPr }) =>
        retainedUrls.includes(catalogPr.url),
      )
    : [];
  const fallbackTerminalEntries =
    sidebarPreview &&
    !showTerminalPrs &&
    activeEntries.length === 0 &&
    terminalEntries.length > 0 &&
    retainedTerminalEntries.length === 0
      ? [terminalEntries[0]]
      : [];
  const visibleTerminalEntries = terminalEntries.filter((entry) =>
    sidebarPreview
      ? retainedUrls.includes(entry.catalogPr.url) ||
        fallbackTerminalEntries.includes(entry)
      : !activeEntries.length || terminalEntries.length < 2,
  );
  const visibleEntries = [...activeEntries, ...visibleTerminalEntries];
  const visibleByUrl = new Map(
    visibleEntries.map((entry) => [entry.catalogPr.url, entry]),
  );
  const retainedVisibleEntries = retainedUrls.flatMap((url) => {
    const entry = visibleByUrl.get(url);
    return entry ? [entry] : [];
  });
  const newActiveEntries = activeEntries.filter(
    ({ catalogPr }) => !retainedUrls.includes(catalogPr.url),
  );
  const newActiveUrls = new Set(
    newActiveEntries.map(({ catalogPr }) => catalogPr.url),
  );
  const newlyVisibleEntries = visibleEntries.filter(
    ({ catalogPr }) =>
      !retainedUrls.includes(catalogPr.url) &&
      !newActiveUrls.has(catalogPr.url),
  );
  const visible = sidebarPreview
    ? [...newActiveEntries, ...retainedVisibleEntries, ...newlyVisibleEntries]
    : visibleEntries;
  const nextRetainedUrls = sidebarPreview
    ? visible.map(({ catalogPr }) => catalogPr.url)
    : [];
  if (
    previewReset ||
    (sidebarPreview &&
      (nextRetainedUrls.length !== preview.retainedUrls.length ||
        nextRetainedUrls.some(
          (url, index) => url !== preview.retainedUrls[index],
        )))
  ) {
    setPreview({
      sessionId: session.sessionId,
      resetSignal,
      retainedUrls: nextRetainedUrls,
    });
  }
  const visibleUrlSet = new Set(visible.map(({ catalogPr }) => catalogPr.url));
  const history = terminalEntries.filter(
    (entry) => !visibleUrlSet.has(entry.catalogPr.url),
  );
  useSyncExternalStore(
    subscribePrAttentionAck,
    getPrAttentionAckVersion,
    getPrAttentionAckVersion,
  );
  useEffect(() => {
    for (const { pr } of newestFirstEntries) {
      ensurePrAttentionBaseline(session.sessionId, pr);
    }
  }, [session.sessionId, newestFirstEntries]);
  // Stacked PRs can close the same issue; list it once, under its newest PR
  // regardless of active-first display grouping so a newer terminal PR's
  // completed issue state is not shadowed by an older active PR's stale copy.
  const seenIssueUrls = new Set<string>();
  const issues = newestFirstEntries
    .flatMap(({ pr }) => pr.issues ?? [])
    .filter(
      (issue) =>
        isExternalOpenUrl(issue.url) &&
        !seenIssueUrls.has(issue.url) &&
        seenIssueUrls.add(issue.url),
    );
  // The unread dot can refer to an earlier turn. Don't describe live
  // concurrent work as finished just because that dot still takes priority.
  const waiting =
    session.isWaitingForPermission || session.isWaitingForUserQuestion;
  const retryLabel = session.retryStatus
    ? formatRetryStatusLabel(session.retryStatus, t)
    : undefined;
  const retrying =
    Boolean(session.retryStatus) && session.hasActivePrompt && !waiting;
  const { backgroundOnly, concurrentBackground, hasBackgroundTasks } =
    classifySessionBackgroundState(session);
  const showMainChatIdle =
    backgroundOnly &&
    session.hasActivePrompt === false &&
    !waiting &&
    !statusLabel;
  const runningLabel = concurrentBackground
    ? t('bgStatus.details.mainChatRunning')
    : t('sidebar.running');
  const hasTurnError =
    !waiting &&
    !session.hasActivePrompt &&
    !session.hasRunningBackgroundTasks &&
    session.activeWorkState !== 'active' &&
    session.hasTurnError === true;
  const backgroundSuffix = session.hasRunningBackgroundTasks
    ? ` · ${t('background.running')}`
    : '';
  const status = session.isWaitingForPermission
    ? `${t('sessionsOverview.status.needsApproval')}${backgroundSuffix}`
    : session.isWaitingForUserQuestion
      ? `${t('sessionsOverview.status.askUserQuestion')}${backgroundSuffix}`
      : backgroundOnly
        ? t('background.running')
        : hasTurnError
          ? t('sessionsOverview.status.error')
          : completedUnread && !concurrentBackground
            ? t('sidebar.completedUnread')
            : session.hasActivePrompt
              ? `${retrying && retryLabel ? retryLabel : runningLabel}${backgroundSuffix}`
              : session.activeWorkState === 'active'
                ? t('sidebar.activeWork')
                : session.activeWorkState === 'unknown'
                  ? t('sidebar.activityUnknown')
                  : `${t('sessionsOverview.status.idle')} · ${t('sidebar.clients', { count: session.clientCount ?? 0 })}`;
  const statusIconKind = suppressStatusDot
    ? null
    : resolveSidebarSessionStatus(session, completedUnread);
  // The row time follows the selected sort order, not necessarily a chat.
  const lastChatStamp = hasBackgroundTasks
    ? resolveLastChatTimestamp(session)
    : undefined;
  const lastChatTimeText = lastChatStamp
    ? formatRelativeTime(lastChatStamp, t)
    : '';
  const showRowTime = !hasBackgroundTasks && time;
  const archivedAtText =
    session.archivedAt && Number.isFinite(Date.parse(session.archivedAt))
      ? formatDateTime(session.archivedAt)
      : '';
  const renderPrGroup = ({
    catalogPr,
    pr,
  }: {
    catalogPr: DaemonSessionPrInfo;
    pr: DaemonSessionPrInfo;
  }) => (
    // Keyed by the catalog URL, not by group or position: a background
    // refresh that flips a PR between the active and terminal groups must
    // not change its identity, or React unmounts the row and drops the
    // keyboard focus sitting on it. The URL is already this component's
    // unique binding identity (refreshedPrOverrides is keyed by it), so a
    // hand-edited sidecar carrying duplicate PR numbers stays distinct.
    <SessionPrDetailGroup
      key={catalogPr.url}
      session={session}
      catalogPr={catalogPr}
      pr={pr}
      variant={variant}
      readOnly={localDaemonPrContextDisabled}
      disablePrActions={disablePrActions}
      openPrLinks={openPrLinks}
      onOpenPrConsole={openPrConsole}
      onRefreshPr={onRefreshPr}
      prActions={prActions}
      stackContext={(() => {
        const defaultBranch =
          stackDefaultBranchByPrUrl[pr.url] ??
          stackDefaultBranchByPrUrl[catalogPr.url];
        if (!defaultBranch && waitsForResolvedDefaultBranch) return undefined;
        return deriveSessionPrStackRetargetContext(
          effectiveStackSessions,
          session,
          pr,
          defaultBranch ? { defaultBranch } : undefined,
        );
      })()}
      onSendSyncFollowUp={resolvedSendSyncFollowUp}
      refreshing={refreshingPrUrls.has(pr.url)}
      refreshError={refreshError}
      actionTabIndex={actionTabIndex}
      resetSignal={resetSignal}
      onActionTriggered={onActionTriggered}
      onRefreshClick={() => void refreshPr(catalogPr, pr)}
      onPrUpdated={applyUpdatedPr}
    />
  );

  const sessionStatus = (
    <>
      <div className={styles.sessionDetailsRow}>
        {statusIconKind ? (
          <span className={styles.sessionDetailsStatusDot} aria-hidden="true">
            <SessionStatusIcon kind={statusIconKind} decorative />
          </span>
        ) : (
          <RadioTowerIcon aria-hidden="true" />
        )}
        {/* An override replaces the line but must keep naming hidden
            background work: the row hides that dot in these states. */}
        <span
          className="!whitespace-normal wrap-anywhere"
          data-web-shell-session-details-concurrent-bg={
            concurrentBackground && !waiting ? '' : undefined
          }
        >
          {statusLabel ? `${statusLabel}${backgroundSuffix}` : status}
        </span>
      </div>
      {showMainChatIdle && !lastChatTimeText && (
        <div
          className={styles.sessionDetailsRow}
          data-web-shell-session-main-chat-idle=""
        >
          <TerminalIcon aria-hidden="true" />
          <span>{t('bgStatus.details.mainChatIdle')}</span>
        </div>
      )}
    </>
  );
  const prGroups = (
    <>
      {visible.map(renderPrGroup)}
      {history.length > 0 && (
        <div
          className={styles.sessionDetailsTerminalPrSection}
          data-web-shell-session-pr-terminal-section=""
        >
          <button
            type="button"
            tabIndex={actionTabIndex}
            aria-expanded={showTerminalPrs}
            data-web-shell-session-pr-terminal-toggle=""
            className={
              isSheet
                ? `${styles.sessionDetailsTerminalPrToggle} ${styles.sessionDetailsTerminalPrToggleSheet}`
                : styles.sessionDetailsTerminalPrToggle
            }
            onClick={(event) => {
              event.stopPropagation();
              setShowTerminalPrs((current) => !current);
            }}
          >
            {showTerminalPrs ? (
              <ChevronDownIcon aria-hidden="true" />
            ) : (
              <ChevronRightIcon
                className="rtl:-scale-x-100"
                aria-hidden="true"
              />
            )}
            <span>
              {t('sidebar.sessionPrCompletedCount', { count: history.length })}
            </span>
          </button>
          {showTerminalPrs && (
            <div
              className={styles.sessionDetailsTerminalPrList}
              data-web-shell-session-pr-terminal-list=""
            >
              {history.map(renderPrGroup)}
            </div>
          )}
        </div>
      )}
    </>
  );

  return (
    <div
      data-web-shell-sidebar-pr-preview={sidebarPreview ? '' : undefined}
      data-web-shell-session-details-scroll={isSheet ? undefined : ''}
      data-web-shell-session-details-sheet={isSheet ? '' : undefined}
      className={
        isSheet
          ? `${styles.sessionDetailsSheet} flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground`
          : 'flex min-h-0 flex-col gap-2.5 overflow-y-auto overscroll-contain [&>*]:shrink-0'
      }
    >
      {!isSheet && (
        <div className={styles.sessionDetailsHeader}>
          <span
            className={`${styles.sessionDetailsTitle} !whitespace-normal break-words`}
          >
            {label}
          </span>
          {(session.titleSource === 'auto' ||
            titleHistory?.current?.source === 'auto') && (
            <span
              className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground"
              data-session-title-source="auto"
            >
              {t('sidebar.titleHistorySourceAuto')}
            </span>
          )}
          {showRowTime && (
            <span className={styles.sessionDetailsTime}>
              {archivedAtText ? t('sidebar.updatedAtLabel', { time }) : time}
            </span>
          )}
        </div>
      )}
      {priorTitle &&
        (onOpenTitleHistory ? (
          <button
            type="button"
            tabIndex={actionTabIndex}
            className={`${styles.sessionDetailsRow} ${styles.sessionDetailsRowButton} w-full text-left`}
            data-web-shell-session-details-prior-title=""
            onClick={(event) => {
              event.stopPropagation();
              onActionTriggered?.();
              onOpenTitleHistory();
            }}
          >
            <span className="shrink-0 text-muted-foreground">
              {priorTitle.source === 'prompt'
                ? t('sidebar.titleHistoryOriginalPrompt')
                : t('sidebar.titleHistoryFormerTitle')}
              :
            </span>
            <span
              className="min-w-0 truncate underline-offset-2 hover:underline"
              title={priorTitle.displayName}
            >
              {priorTitle.displayName}
            </span>
          </button>
        ) : (
          <div
            className={styles.sessionDetailsRow}
            data-web-shell-session-details-prior-title=""
          >
            <span className="shrink-0 text-muted-foreground">
              {priorTitle.source === 'prompt'
                ? t('sidebar.titleHistoryOriginalPrompt')
                : t('sidebar.titleHistoryFormerTitle')}
              :
            </span>
            <span className="min-w-0 truncate" title={priorTitle.displayName}>
              {priorTitle.displayName}
            </span>
          </div>
        ))}
      {archivedAtText && (
        <div
          className={styles.sessionDetailsRow}
          data-web-shell-session-details-archived-at=""
        >
          <Clock3Icon aria-hidden="true" />
          <span>{t('sidebar.archivedAtLabel', { time: archivedAtText })}</span>
        </div>
      )}
      {!readOnly && <SessionProgress session={session} />}
      {lastChatTimeText ? (
        <div
          className={styles.sessionDetailsRow}
          data-web-shell-session-last-chat-time=""
        >
          <Clock3Icon aria-hidden="true" />
          <span className="!whitespace-normal wrap-anywhere">
            {t('bgStatus.details.lastChat', { time: lastChatTimeText })}
            {showMainChatIdle ? ` · ${t('bgStatus.details.mainChatIdle')}` : ''}
          </span>
        </div>
      ) : (
        isSheet &&
        showRowTime && (
          <div className={styles.sessionDetailsRow}>
            <Clock3Icon aria-hidden="true" />
            <span>
              {archivedAtText ? t('sidebar.updatedAtLabel', { time }) : time}
            </span>
          </div>
        )
      )}
      {sidebarPreview && sessionStatus}
      {sidebarPreview && prGroups}
      <div className={styles.sessionDetailsRow}>
        <FolderClosedIcon aria-hidden="true" />
        <span
          className="!whitespace-normal break-all"
          title={workspaceLabel ?? folderPath}
        >
          {workspaceLabel ?? folderPath}
        </span>
      </div>
      {branch && (
        <div className={styles.sessionDetailsRow}>
          <GitBranchIcon aria-hidden="true" />
          <span className="!whitespace-normal break-all" title={branch}>
            {branch}
          </span>
        </div>
      )}
      {parentSession &&
        (() => {
          const parentDisplayText =
            parentSession.hasResolvedName === false
              ? t('sidebar.parentSession')
              : t('sidebar.parentSessionNamed', { name: parentSession.label });
          return parentSession.onOpen ? (
            <button
              type="button"
              tabIndex={actionTabIndex}
              className={`${styles.sessionDetailsRow} ${styles.sessionDetailsRowButton}`}
              data-web-shell-session-details-parent=""
              title={parentDisplayText}
              onClick={(event) => {
                event.stopPropagation();
                onActionTriggered?.();
                parentSession.onOpen?.();
              }}
            >
              <CornerUpLeftIcon
                className="rtl:-scale-x-100"
                aria-hidden="true"
              />
              <span className="!whitespace-normal break-words">
                {parentDisplayText}
              </span>
              {parentSession.hasResolvedName !== false ? (
                <span className="sr-only">
                  {' · '}
                  {t('chatHeader.backToParentSession', {
                    name: parentSession.label,
                  })}
                </span>
              ) : null}
            </button>
          ) : (
            <div
              className={styles.sessionDetailsRow}
              data-web-shell-session-details-parent=""
            >
              <CornerUpLeftIcon
                className="rtl:-scale-x-100"
                aria-hidden="true"
              />
              <span
                className="!whitespace-normal break-words"
                title={parentDisplayText}
              >
                {parentDisplayText}
              </span>
            </div>
          );
        })()}
      {childSessionCount != null && childSessionCount > 0 && (
        <div
          className={styles.sessionDetailsRow}
          data-web-shell-session-details-children=""
        >
          <ListTreeIcon aria-hidden="true" />
          <span>{t('sidebar.subSessions', { count: childSessionCount })}</span>
        </div>
      )}
      {stack && stack.size >= 2 && (
        <div
          className={styles.sessionDetailsRow}
          data-web-shell-session-details-stack=""
        >
          <ListTreeIcon aria-hidden="true" />
          <span className="!whitespace-normal break-words">
            {t('sidebar.sessionStackPosition', {
              position: stack.position,
              count: stack.size,
            })}
            {': '}
            {stack.entries.map((entry, index) => {
              const pr =
                entry.current &&
                entry.pr &&
                Object.keys(refreshedPrOverrides).length > 0
                  ? (selectStackMemberDeliveryPr(
                      session.prs?.filter(isDelivery).map((binding) => {
                        const { state, activity } = resolveDisplayedPr(
                          binding,
                          refreshedPrOverrides[binding.url],
                        );
                        return { ...binding, state, activity };
                      }),
                    ) ?? entry.pr)
                  : entry.pr;
              const memberLabel =
                pr && pr.number !== entry.pr?.number
                  ? `#${pr.number}`
                  : entry.label;
              const prStatus = pr
                ? describeCompactPrStatus(entry.sessionId, pr, t)
                : undefined;
              const memberSummary = stackMemberSummary(memberLabel, prStatus);
              const icon = pr && (
                <SessionPrStateIcon
                  state={pr.state}
                  isDraft={prStatus?.isDraft}
                />
              );
              const signal = (
                <StackPrSignal
                  status={prStatus}
                  interactive={Boolean(entry.onOpen)}
                  className={styles.sessionDetailsStackSignalDot}
                />
              );
              return (
                <Fragment key={entry.sessionId}>
                  {index > 0 && (
                    <ArrowLeftIcon
                      className="mx-0.5 inline h-3 w-3 align-[-2px] rtl:-scale-x-100"
                      aria-hidden="true"
                    />
                  )}
                  {entry.onOpen ? (
                    <button
                      type="button"
                      tabIndex={actionTabIndex}
                      className={`${
                        entry.pr ? `${styles.sessionDetailsStackMember} ` : ''
                      }underline decoration-dotted underline-offset-2 hover:text-foreground`}
                      data-web-shell-session-details-stack-member=""
                      aria-label={t('sidebar.sessionStackMember', {
                        name: memberSummary,
                      })}
                      onClick={(event) => {
                        event.stopPropagation();
                        onActionTriggered?.();
                        entry.onOpen?.();
                      }}
                    >
                      {icon}
                      <span aria-hidden="true" title={memberSummary}>
                        {memberLabel}
                      </span>
                      {signal}
                    </button>
                  ) : (
                    <span
                      className={
                        [
                          entry.pr
                            ? styles.sessionDetailsStackMember
                            : undefined,
                          entry.current
                            ? 'font-medium text-foreground'
                            : undefined,
                        ]
                          .filter(Boolean)
                          .join(' ') || undefined
                      }
                      data-web-shell-session-details-stack-current={
                        entry.current ? '' : undefined
                      }
                      title={memberSummary}
                    >
                      {icon}
                      {memberLabel}
                      {entry.current
                        ? ` (${t('sidebar.sessionStackCurrent')})`
                        : ''}
                      {signal}
                    </span>
                  )}
                </Fragment>
              );
            })}
          </span>
        </div>
      )}
      {!sidebarPreview && prGroups}
      {issues.map((issue, index) => {
        const stateLabel = sessionIssueStateLabel(t, issue.state);
        return (
          <div
            className={styles.sessionDetailsRow}
            key={`issue-${index}-${issue.number}`}
          >
            <SessionIssueStateIcon state={issue.state} />
            <a
              href={issue.url}
              target="_blank"
              rel="noreferrer"
              title={issue.url}
              onClick={(event) => {
                event.stopPropagation();
                openExternalLink(event, issue.url);
              }}
            >
              {t('sidebar.sessionIssue', { number: issue.number })}
              {stateLabel ? (
                <span className="sr-only">{` · ${stateLabel}`}</span>
              ) : null}
            </a>
          </div>
        );
      })}
      {!sidebarPreview && sessionStatus}
      {details}
      <div className={styles.sessionDetailsIdRow}>
        <span
          className="!whitespace-normal break-all"
          data-web-shell-session-id
          title={session.sessionId}
        >
          {session.sessionId}
        </span>
        <button
          type="button"
          ref={copyButtonRef}
          tabIndex={copyButtonTabIndex}
          className={
            isSheet
              ? `${styles.sessionDetailsCopyButton} ${styles.sessionDetailsCopyButtonSheet}`
              : styles.sessionDetailsCopyButton
          }
          data-web-shell-session-id-copy
          aria-label={t('sidebar.copySessionId')}
          title={t('sidebar.copySessionId')}
          onClick={() => {
            const copyAttempt = ++copyAttemptRef.current;
            void writeClipboardText(session.sessionId)
              .then(() => {
                if (copyAttemptRef.current === copyAttempt) {
                  setCopyStatus('copied');
                  window.clearTimeout(copyResetTimerRef.current);
                  copyResetTimerRef.current = window.setTimeout(() => {
                    if (copyAttemptRef.current === copyAttempt) {
                      setCopyStatus('idle');
                    }
                  }, 2000);
                }
              })
              .catch(() => {
                if (copyAttemptRef.current === copyAttempt) {
                  setCopyStatus('failed');
                }
              });
          }}
        >
          {copyStatus === 'copied' ? (
            <CheckIcon aria-hidden="true" />
          ) : (
            <CopyIcon aria-hidden="true" />
          )}
        </button>
        <span
          className={
            copyStatus === 'copied' ? 'sr-only' : styles.sessionDetailsCopied
          }
          aria-live="polite"
        >
          {copyStatus === 'copied'
            ? t('sidebar.sessionIdCopied')
            : copyStatus === 'failed'
              ? t('sidebar.copySessionIdFailed')
              : ''}
        </span>
      </div>
    </div>
  );
}

function getTriggerSideOffset(anchor: HTMLElement | null): number {
  if (!anchor) return 0;
  const anchorRect = anchor.getBoundingClientRect();
  let offset = 0;
  for (const button of anchor.querySelectorAll('button')) {
    const rect = button.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    // Leave a pixel for arrow hit testing, even when the button is flush.
    offset = Math.max(
      offset,
      rect.right - anchorRect.right + 1,
      anchorRect.left - rect.left + 1,
    );
  }
  return Math.ceil(offset);
}

interface SessionDetailsTooltipProps {
  session: DaemonSessionSummary;
  label: string;
  time: string;
  completedUnread: boolean;
  statusLabel?: string;
  suppressStatusDot?: boolean;
  workspaceLabel?: string;
  parentSession?: SessionDetailsParentInfo;
  childSessionCount?: number;
  stack?: SessionStackDetails;
  stackSessions?: readonly DaemonSessionSummary[];
  onSendSyncFollowUp?: StackSyncFollowUpHandler;
  details?: ReactNode;
  onLoadTitleHistory?: SessionTitleHistoryLoader;
  onOpenTitleHistory?: () => void;
  readOnly?: boolean;
  disablePrActions?: boolean;
  onRefreshPr?: SessionDetailsContentProps['onRefreshPr'];
  prActions?: SessionPrActionHandlers;
  onOpenPrConsole?: SessionDetailsContentProps['onOpenPrConsole'];
  sidebarRow?: boolean;
  openOnClick?: boolean;
  ownerToken?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: 'right' | 'bottom';
  children: ReactElement;
}

export function SessionDetailsTooltip({
  session,
  label,
  time,
  completedUnread,
  statusLabel,
  suppressStatusDot,
  workspaceLabel,
  parentSession,
  childSessionCount,
  stack,
  stackSessions,
  onSendSyncFollowUp,
  details,
  onLoadTitleHistory,
  onOpenTitleHistory,
  readOnly = false,
  disablePrActions = false,
  onRefreshPr,
  prActions,
  onOpenPrConsole,
  sidebarRow = false,
  openOnClick = false,
  ownerToken,
  open: controlledOpen,
  onOpenChange,
  side = 'right',
  children,
}: SessionDetailsTooltipProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [popoverSideOffset, setPopoverSideOffset] = useState(0);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;
  const openTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const pointerInsideRef = useRef(false);
  const anchorRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const setPopoverContentRef = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    setContentNode(node);
  }, []);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const keyboardOwnedRef = useRef(false);
  const hoverSuppressionActive = useContext(SidebarHoverSuppressionContext);
  const hoverSuppressedRef = useRef(hoverSuppressionActive);
  hoverSuppressedRef.current = hoverSuppressionActive;
  // The overview shares one token so its own entry points replace each
  // other; every other instance keeps its own, so a hover elsewhere (e.g.
  // the sidebar) never moves focus out of this popover.
  const selfOwnerToken = useId();
  const detailsOwner = ownerToken ?? selfOwnerToken;
  const collisionBoundary = open
    ? side === 'bottom'
      ? [
          anchorRef.current?.closest<HTMLElement>('[data-pane-session-id]'),
          anchorRef.current?.closest<HTMLElement>('[data-web-shell-root]'),
        ].filter((element): element is HTMLElement => Boolean(element))
      : resolveSessionDetailsCollisionBoundary(anchorRef.current)
    : null;

  const cancelOpenTimer = useCallback(() => {
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = undefined;
  }, []);

  const cancelClose = useCallback(() => {
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = undefined;
  }, []);

  useEffect(() => {
    return () => {
      cancelOpenTimer();
      cancelClose();
    };
  }, [cancelOpenTimer, cancelClose]);

  // A click-pinned popover unmounts together with its anchor row (e.g. live
  // state re-sorts the row off the page). Layout cleanups run before the
  // row's DOM is removed, so if the popover still holds focus, hand it to
  // the panel root here — otherwise the browser drops it to <body>.
  useLayoutEffect(() => {
    return () => {
      // Read at unmount; a mount-time copy would always be null.
      const content = contentRef.current;
      if (!content) return;
      let active: Element | null = content.ownerDocument.activeElement;
      while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
      }
      if (!active || !content.contains(active)) return;
      anchorRef.current
        ?.closest<HTMLElement>('[data-web-shell-session-panel]')
        ?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (!open) {
      cancelOpenTimer();
      cancelClose();
      keyboardOwnedRef.current = false;
    }
  }, [session.sessionId, open, cancelOpenTimer, cancelClose]);

  const openAfterDelay = () => {
    cancelClose();
    if (hoverSuppressedRef.current || open) return;
    cancelOpenTimer();
    // An older focus timer must not cancel a newer hover when it fires.
    preemptSessionDetailsHover();
    const desktop = anchorRef.current?.querySelector('[data-desktop-title]');
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = undefined;
      if (hoverSuppressedRef.current) return;
      const anchor = anchorRef.current;
      const focus = getSessionDetailsFocus(anchor);
      if (focus.owner === detailsOwner) {
        // Move focus before replacing its owner so the new hover stays open.
        anchor?.focus({ preventScroll: true });
      } else if (sidebarRow && focus.keyboardOwned) {
        return;
      }
      dismissPrBadgeTooltips();
      keyboardOwnedRef.current = false;
      setPopoverSideOffset(desktop ? getTriggerSideOffset(anchor) : 0);
      setOpen(true);
    }, 300);
  };
  const close = useCallback(() => {
    cancelOpenTimer();
    cancelClose();
    restoreFocusRef.current = true;
    setOpen(false);
  }, [cancelOpenTimer, cancelClose, setOpen]);
  const dismissForNavigation = useCallback(() => {
    cancelOpenTimer();
    cancelClose();
    restoreFocusRef.current = false;
    setOpen(false);
  }, [cancelOpenTimer, cancelClose, setOpen]);

  useEffect(() => {
    if (openOnClick) return undefined;
    return subscribeSessionDetailsHoverDismiss(dismissForNavigation);
  }, [openOnClick, dismissForNavigation]);

  const hasOpenPrActionOverlay = useCallback(
    () =>
      Boolean(
        contentRef.current?.querySelector(
          '[data-web-shell-session-pr-action-open="true"]',
        ),
      ),
    [],
  );
  const hasActiveSubOverlay = useCallback(
    () =>
      Boolean(
        contentRef.current?.querySelector(
          '[data-autofix-pr-state][aria-expanded="true"], [data-web-shell-session-pr-action-open="true"]',
        ),
      ),
    [],
  );

  useEffect(() => {
    if (openOnClick) return undefined;
    return subscribeSessionDetailsHoverPreempt(() => {
      cancelOpenTimer();
      if (keyboardOwnedRef.current) return;
      if (hasActiveSubOverlay()) return;
      if (sidebarRow && contentRef.current?.querySelector(':focus-visible'))
        return;
      dismissForNavigation();
    });
  }, [
    cancelOpenTimer,
    dismissForNavigation,
    hasActiveSubOverlay,
    openOnClick,
    sidebarRow,
  ]);

  useEffect(() => {
    if (hoverSuppressionActive) {
      cancelOpenTimer();
    }
    if (!hoverSuppressionActive || openOnClick || !open) return;
    close();
  }, [cancelOpenTimer, close, hoverSuppressionActive, open, openOnClick]);

  const closeAfterDelay = useCallback(() => {
    cancelOpenTimer();
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      // Moving into the portaled watch details or a PR action menu/dialog
      // leaves the parent hover box; keep the card mounted until it closes.
      if (hasActiveSubOverlay()) return;
      if (
        sidebarRow &&
        (contentRef.current?.querySelector(':focus-visible') ||
          anchorRef.current?.matches(':focus-visible') ||
          (keyboardOwnedRef.current &&
            anchorRef.current?.querySelector(
              '[data-web-shell-pr-badge]:focus-visible',
            )))
      )
        return;
      close();
    }, 100);
  }, [cancelClose, cancelOpenTimer, close, hasActiveSubOverlay, sidebarRow]);

  useEffect(() => {
    if (openOnClick || !open || !contentNode) return undefined;
    if (typeof MutationObserver === 'undefined') return undefined;

    let overlayActive = hasOpenPrActionOverlay();
    let lastPointer: { x: number; y: number } | null = null;
    let trackingWindowPointer = false;

    const recordPointer = (event: PointerEvent) => {
      lastPointer = { x: event.clientX, y: event.clientY };
    };
    const startPointerTracking = () => {
      if (trackingWindowPointer) return;
      trackingWindowPointer = true;
      lastPointer = null;
      window.addEventListener('pointermove', recordPointer, true);
      window.addEventListener('pointerdown', recordPointer, true);
    };
    const stopPointerTracking = () => {
      if (!trackingWindowPointer) return;
      trackingWindowPointer = false;
      window.removeEventListener('pointermove', recordPointer, true);
      window.removeEventListener('pointerdown', recordPointer, true);
    };
    const isPointInside = (
      el: HTMLElement | null,
      pt: { x: number; y: number },
    ) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      return (
        pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom
      );
    };

    if (overlayActive) startPointerTracking();

    // Modal PR action menus/dialogs set `body { pointer-events: none }`, which
    // suppresses `pointerleave` on the hover card while the pointer moves into
    // the dialog. Track PR action overlay open -> close transitions only (never
    // altering the non-modal watch-details Escape-to-trigger contract) and
    // re-arm hover close when the pointer is already outside both anchor and card.
    const observer = new MutationObserver(() => {
      const nextActive = hasOpenPrActionOverlay();
      if (nextActive && !overlayActive) {
        overlayActive = true;
        startPointerTracking();
        return;
      }
      if (!nextActive && overlayActive) {
        overlayActive = false;
        const pointerSnapshot = lastPointer;
        stopPointerTracking();
        const pointerStillInside = pointerSnapshot
          ? isPointInside(anchorRef.current, pointerSnapshot) ||
            isPointInside(contentRef.current, pointerSnapshot)
          : pointerInsideRef.current;
        if (!pointerStillInside) {
          pointerInsideRef.current = false;
          closeAfterDelay();
        }
      }
    });
    observer.observe(contentNode, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-web-shell-session-pr-action-open'],
    });
    return () => {
      observer.disconnect();
      stopPointerTracking();
    };
  }, [closeAfterDelay, contentNode, hasOpenPrActionOverlay, open, openOnClick]);
  const isPrBadge = (target: EventTarget | null) =>
    sidebarRow &&
    target instanceof Element &&
    target.closest('[data-web-shell-pr-badge]');
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      restoreFocusRef.current = false;
      dismissPrBadgeTooltips();
      const anchor = anchorRef.current;
      setPopoverSideOffset(
        anchor?.querySelector('[data-desktop-title]')
          ? getTriggerSideOffset(anchor)
          : 0,
      );
      setOpen(true);
    } else if (!hasOpenPrActionOverlay()) {
      close();
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      {openOnClick ? (
        <PopoverTrigger
          ref={(node) => {
            anchorRef.current = node;
          }}
          asChild
        >
          {children}
        </PopoverTrigger>
      ) : (
        <PrBadgeInDetailsAnchor.Provider value={sidebarRow}>
          <PopoverAnchor
            data-web-shell-session-details-open={
              sidebarRow && open ? '' : undefined
            }
            ref={(node) => {
              anchorRef.current = node;
            }}
            asChild
            onFocus={(event) => {
              if (
                event.target === event.currentTarget &&
                event.currentTarget.matches(':focus-visible') &&
                event.currentTarget.querySelector('[data-desktop-title]')
              ) {
                openAfterDelay();
              }
            }}
            onBlur={(event) => {
              if (
                event.target === event.currentTarget &&
                !pointerInsideRef.current &&
                event.currentTarget.querySelector('[data-desktop-title]')
              ) {
                dismissForNavigation();
              }
            }}
            onPointerEnter={(event) => {
              if (event.pointerType === 'touch') return;
              pointerInsideRef.current = true;
              if (event.currentTarget.contains(event.target as Node)) {
                openAfterDelay();
              }
            }}
            onFocusCapture={(event) => {
              if (
                isPrBadge(event.target) &&
                event.target.matches(':focus-visible') &&
                !hoverSuppressedRef.current
              ) {
                cancelOpenTimer();
                cancelClose();
                keyboardOwnedRef.current = true;
                handleOpenChange(true);
              }
            }}
            onKeyDownCapture={(event) => {
              if (
                event.key !== 'Tab' ||
                event.ctrlKey ||
                event.metaKey ||
                event.altKey ||
                event.shiftKey ||
                !open ||
                !isPrBadge(event.target)
              )
                return;
              const link = contentRef.current?.querySelector<HTMLAnchorElement>(
                '[data-web-shell-session-pr-group] a',
              );
              if (!link) return;
              event.preventDefault();
              event.stopPropagation();
              cancelClose();
              link.focus();
            }}
            onPointerLeave={(event) => {
              if (event.pointerType === 'touch') return;
              pointerInsideRef.current = false;
              closeAfterDelay();
            }}
            onPointerDownCapture={(event) => {
              // Let the touch badge toggle its own preview on click.
              if (event.pointerType === 'touch' && isPrBadge(event.target))
                return;
              close();
            }}
            onClick={() => handleOpenChange(false)}
          >
            {children}
          </PopoverAnchor>
        </PrBadgeInDetailsAnchor.Provider>
      )}
      <PopoverContent
        ref={setPopoverContentRef}
        side={side}
        align="start"
        sideOffset={popoverSideOffset}
        collisionBoundary={collisionBoundary ?? undefined}
        collisionPadding={8}
        updatePositionStrategy="always"
        showArrow
        role="dialog"
        data-web-shell-session-details-content={detailsOwner}
        aria-label={label}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (!openOnClick) return;
          copyButtonRef.current?.focus({ preventScroll: true });
          requestAnimationFrame(() => {
            copyButtonRef.current?.scrollIntoView({ block: 'nearest' });
          });
        }}
        onPointerEnter={
          openOnClick
            ? undefined
            : (event) => {
                if (event.pointerType === 'touch') return;
                pointerInsideRef.current = true;
                cancelClose();
              }
        }
        onKeyDownCapture={(event) => {
          if (
            !sidebarRow ||
            event.key !== 'Tab' ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            !event.shiftKey ||
            !contentRef.current
          )
            return;
          const firstFocusable = Array.from(
            contentRef.current.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]',
            ),
          ).find((element) => element.tabIndex >= 0);
          if (!firstFocusable || event.target !== firstFocusable) return;
          const returnTarget =
            anchorRef.current?.querySelector<HTMLElement>(
              '[data-web-shell-pr-badge]',
            ) ?? anchorRef.current;
          if (!returnTarget) return;
          event.preventDefault();
          event.stopPropagation();
          cancelClose();
          returnTarget.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => {
          // Radix listens on the document, where a shadow host retargets keydown.
          const target = (event.composedPath()[0] ??
            event.target) as Node | null;
          const insideContent =
            !!target && !!contentRef.current?.contains(target);
          const active = document.activeElement;
          const focusIsNeutral =
            !active ||
            active === document.body ||
            active === document.documentElement;
          if (
            !sidebarRow ||
            hasActiveSubOverlay() ||
            (!insideContent && !isPrBadge(target) && !focusIsNeutral)
          ) {
            return;
          }
          event.preventDefault();
          anchorRef.current
            ?.querySelector<HTMLElement>('[data-web-shell-pr-badge]')
            ?.focus({ preventScroll: true });
          dismissForNavigation();
        }}
        onCloseAutoFocus={(event) => {
          if (sidebarRow || !restoreFocusRef.current) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (
            hasOpenPrActionOverlay() ||
            (!openOnClick &&
              event.detail.originalEvent.type === 'focusin' &&
              isPrBadge(event.target) &&
              anchorRef.current?.contains(event.target as Node))
          ) {
            event.preventDefault();
          }
        }}
        onPointerLeave={
          openOnClick
            ? undefined
            : (event) => {
                if (event.pointerType === 'touch') return;
                pointerInsideRef.current = false;
                closeAfterDelay();
              }
        }
        onClick={(event) => event.stopPropagation()}
        data-trigger-overhang={popoverSideOffset ? '' : undefined}
        className={`${styles.sessionDetailsTooltip} max-h-(--radix-popover-content-available-height)`}
      >
        <SessionDetailsContent
          variant={sidebarRow ? 'sidebar' : 'popover'}
          session={session}
          label={label}
          time={time}
          completedUnread={completedUnread}
          statusLabel={statusLabel}
          suppressStatusDot={suppressStatusDot}
          workspaceLabel={workspaceLabel}
          parentSession={parentSession}
          childSessionCount={childSessionCount}
          stack={stack}
          stackSessions={stackSessions}
          onSendSyncFollowUp={onSendSyncFollowUp}
          details={details}
          onLoadTitleHistory={onLoadTitleHistory}
          onOpenTitleHistory={onOpenTitleHistory}
          readOnly={readOnly}
          disablePrActions={disablePrActions}
          onRefreshPr={onRefreshPr}
          prActions={prActions}
          onOpenPrConsole={onOpenPrConsole}
          actionTabIndex={openOnClick || sidebarRow ? undefined : -1}
          copyButtonTabIndex={openOnClick || sidebarRow ? undefined : -1}
          copyButtonRef={copyButtonRef}
          resetSignal={open}
          onActionTriggered={dismissForNavigation}
        />
      </PopoverContent>
    </Popover>
  );
}
