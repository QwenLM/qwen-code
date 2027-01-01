/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { ExternalLinkIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { useExternalLinkOpener } from '../hooks/useExternalLinkOpener';
import {
  acknowledgePrAttention,
  derivePrAttention,
  ensurePrAttentionBaseline,
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
} from '../utils/prAttention';
import {
  describePrAttention,
  describeSessionWatch,
  sessionWatchStatus,
  openableSessionPrs,
  orderSessionPrsForDisplay,
  PrAttentionSignals,
  selectPrimaryPrAttentionItem,
  usePrConsoleOpener,
  type PrAttentionTone,
} from './SessionPrBadge';
import { SessionPrStateIcon, sessionPrStateLabel } from './SessionPrStateIcon';
import {
  SessionActionSheet,
  type SessionActionSheetItem,
} from './sidebar/SessionActionSheet';
import {
  SessionDetailsTooltip,
  type SessionDetailsContentProps,
} from './sidebar/SessionDetailsTooltip';
import { dismissSessionDetailsHover } from './sidebar/sidebar-hover-suppression';
import { SessionStackSyncCard } from './sidebar/SessionStackSyncCard';
import {
  createSessionPrWorkspaceBindings,
  type SessionPrActionHandlers,
} from './sidebar/session-pr-actions';
import { useSessionCatalogController } from '../session-catalog/session-catalog-hooks';
import { useOptionalWorkspaceRuntime } from '../utils/workspace-context';
import type { DaemonWorkspaceContextValue } from '../daemon/workspace/types';
import {
  useAutofixPrOptional,
  type AutofixPrContextValue,
} from './autofixPr/AutofixPrContext';
import styles from './SessionPrHeaderStatus.module.css';

const NO_SESSION_ACTIONS: readonly SessionActionSheetItem[] = [];

const ATTENTION_DOT_CLASS = {
  danger: styles.attentionDotDanger,
  warning: styles.attentionDotWarning,
  success: styles.attentionDotSuccess,
  info: styles.attentionDotInfo,
  muted: styles.attentionDotMuted,
} as const satisfies Record<PrAttentionTone, string>;

/**
 * The left session list already shows the PR badge, so the conversation header
 * normally hides it unless there is a watch signal. In the rail layout the
 * Home and Channels sections both keep the session rows (Channels included,
 * see WebShellSidebar's `statusSurfaceHidden` comment); the Live section lists
 * no project sessions. In the single-column layout the Home column is always
 * on screen while expanded, whatever page the main area shows.
 */
export function isSessionSidebarVisible({
  compactShell,
  sidebarEnabled,
  sidebarCollapsed,
  sidebarRailLayout,
  sidebarPage,
}: {
  compactShell: boolean;
  sidebarEnabled: boolean;
  sidebarCollapsed: boolean;
  sidebarRailLayout: boolean;
  sidebarPage: string;
}): boolean {
  return (
    !compactShell &&
    sidebarEnabled &&
    !sidebarCollapsed &&
    (sidebarRailLayout
      ? sidebarPage === 'home' || sidebarPage === 'channels'
      : true)
  );
}

/**
 * The header block also renders for cockpit and split, but the built-in PR entry
 * belongs to an active chat conversation only.
 */
export function isHeaderPrEligible({
  mainView,
  isChatEmptyState,
  sessionPrHeaderItemVisible,
}: {
  mainView: string;
  isChatEmptyState: boolean;
  sessionPrHeaderItemVisible: boolean;
}): boolean {
  return mainView === 'chat' && !isChatEmptyState && sessionPrHeaderItemVisible;
}

export function resolveHeaderPrSession(
  summary: DaemonSessionSummary | undefined,
  sessionId: string | undefined,
  hasActivePrompt: boolean,
): DaemonSessionSummary | undefined {
  if (
    !summary ||
    !sessionId ||
    summary.sessionId !== sessionId ||
    openableSessionPrs(summary.prs ?? []).length === 0
  ) {
    return undefined;
  }
  return summary.hasActivePrompt === true || !hasActivePrompt
    ? summary
    : { ...summary, hasActivePrompt: true };
}

/**
 * Hands focus to a still-connected header control. A presentation destroyed
 * without an open→false transition runs neither vaul's finishClose nor the
 * popover's onCloseAutoFocus, and the tooltip's own restore needs a
 * `[data-web-shell-session-panel]` ancestor the chat header does not have.
 */
function focusFirstHeaderControl(): void {
  document
    .querySelector('[data-testid="chat-context-header"]')
    ?.querySelector<HTMLButtonElement>('button:not([disabled])')
    ?.focus();
}

/**
 * Resolves the header PR session once per summary change and derives its
 * openable bindings alongside it, so a streaming turn's per-token App renders
 * neither rebuild the session object nor re-filter the binding list.
 */
export function useHeaderPrSession({
  autofixPr,
  summary,
  sessionId,
  hasActivePrompt,
  mainView,
  isChatEmptyState,
  sessionPrHeaderItemVisible,
  compactShell,
  sidebarEnabled,
  sidebarCollapsed,
  sidebarRailLayout,
  sidebarPage,
}: {
  autofixPr?: AutofixPrContextValue | null;
  summary: DaemonSessionSummary | undefined;
  sessionId: string | undefined;
  hasActivePrompt: boolean;
  mainView: string;
  isChatEmptyState: boolean;
  sessionPrHeaderItemVisible: boolean;
  compactShell: boolean;
  sidebarEnabled: boolean;
  sidebarCollapsed: boolean;
  sidebarRailLayout: boolean;
  sidebarPage: string;
}): {
  activeSession: DaemonSessionSummary | undefined;
  retargetSession: DaemonSessionSummary | undefined;
  headerSession: DaemonSessionSummary | undefined;
  openable: readonly DaemonSessionPrInfo[];
} {
  const eligible = isHeaderPrEligible({
    mainView,
    isChatEmptyState,
    sessionPrHeaderItemVisible,
  });
  const retargetSession = useMemo(
    () =>
      (mainView === 'chat' || mainView === 'split') && !isChatEmptyState
        ? resolveHeaderPrSession(summary, sessionId, hasActivePrompt)
        : undefined,
    [mainView, isChatEmptyState, summary, sessionId, hasActivePrompt],
  );
  const activeSession = eligible ? retargetSession : undefined;
  const openable = useMemo(
    () => openableSessionPrs(activeSession?.prs ?? []),
    [activeSession],
  );
  const sidebarVisible = isSessionSidebarVisible({
    compactShell,
    sidebarEnabled,
    sidebarCollapsed,
    sidebarRailLayout,
    sidebarPage,
  });
  const watch = useMemo(
    () => sessionWatchStatus(autofixPr ?? null, openable),
    [autofixPr, openable],
  );
  return {
    activeSession,
    retargetSession,
    headerSession: sidebarVisible && !watch ? undefined : activeSession,
    openable,
  };
}

interface SessionPrHeaderStatusProps {
  session: DaemonSessionSummary;
  label: string;
  compact: boolean;
  hidePrSummary?: boolean;
  actionClassName?: string;
  standalone?: boolean;
  readOnly?: boolean;
  capabilityFeatures?: readonly string[];
  prActions?: SessionPrActionHandlers;
  prDetails?: SessionDetailsContentProps['details'];
  onOpen: () => void;
  /** Absent on hosts that cannot force a daemon-side PR re-read. */
  onRefreshPr?: SessionDetailsContentProps['onRefreshPr'];
  /** Absent on hosts that cannot send a follow-up; the stack card then stays out. */
  onSendSyncFollowUp?: (
    targetSessionId: string,
    prompt: string,
  ) => Promise<void>;
}

function SessionPrHeaderStatusWithWorkspace({
  workspace,
  ...props
}: SessionPrHeaderStatusProps & { workspace: DaemonWorkspaceContextValue }) {
  const { refreshWorkspace } = useSessionCatalogController(workspace.client);
  const { session, standalone = false, capabilityFeatures, onOpen } = props;
  const features = capabilityFeatures ?? workspace.capabilities?.features;
  const primaryWorkspaceCwd =
    workspace.capabilities?.workspaces?.find((entry) => entry.primary)?.cwd ??
    workspace.capabilities?.workspaceCwd ??
    workspace.workspaceCwd;

  const derived = useMemo(
    () =>
      createSessionPrWorkspaceBindings({
        sessionId: session.sessionId,
        sessionWorkspaceCwd: session.workspaceCwd,
        workspaces: workspace.capabilities?.workspaces,
        primaryWorkspaceCwd,
        features,
        standalone,
        client: workspace.client,
        refreshWorkspace: async (cwd) => {
          refreshWorkspace(cwd);
          onOpen();
        },
      }),
    [
      features,
      onOpen,
      primaryWorkspaceCwd,
      refreshWorkspace,
      session.sessionId,
      session.workspaceCwd,
      standalone,
      workspace.capabilities?.workspaces,
      workspace.client,
    ],
  );
  const derivedReadOnly =
    props.readOnly ??
    (standalone ||
      derived.scope.kind === 'untrusted' ||
      derived.scope.kind === 'unknown');
  const derivedRefreshPr =
    props.onRefreshPr !== undefined
      ? props.onRefreshPr
      : derivedReadOnly
        ? undefined
        : derived.onRefreshPr;
  const derivedPrActions =
    props.prActions !== undefined
      ? props.prActions
      : derivedReadOnly
        ? undefined
        : derived.prActions;

  return (
    <SessionPrHeaderStatusView
      {...props}
      readOnly={derivedReadOnly}
      onRefreshPr={derivedRefreshPr}
      prActions={derivedPrActions}
    />
  );
}

export const SessionPrHeaderStatus = memo(function SessionPrHeaderStatus(
  props: SessionPrHeaderStatusProps,
) {
  const workspace = useOptionalWorkspaceRuntime();
  if (
    workspace &&
    (props.onRefreshPr === undefined || props.prActions === undefined)
  ) {
    return (
      <SessionPrHeaderStatusWithWorkspace workspace={workspace} {...props} />
    );
  }
  return <SessionPrHeaderStatusView {...props} />;
});

export { SessionPrHeaderStatusView };

const SessionPrHeaderStatusView = memo(function SessionPrHeaderStatusView({
  session,
  label,
  compact,
  hidePrSummary = false,
  actionClassName,
  readOnly = false,
  onRefreshPr,
  prActions,
  onOpen,
  onSendSyncFollowUp,
  prDetails,
}: SessionPrHeaderStatusProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const contextOpenPrConsole = usePrConsoleOpener();
  const autofixPr = useAutofixPrOptional();
  const [openForCompact, setOpenForCompact] = useState<boolean | null>(null);
  const [summaryElement, setSummaryElement] =
    useState<HTMLButtonElement | null>(null);
  const presentationOpenRef = useRef(false);
  useEffect(
    () => () => {
      if (!presentationOpenRef.current) return;
      // Unmounting with a presentation open destroys it without an open→false
      // transition, so neither vaul's finishClose nor the popover's
      // onCloseAutoFocus runs and focus would fall to <body> (the tooltip's own
      // fallback needs a `[data-web-shell-session-panel]` ancestor the chat
      // header does not have); hand it to a still-connected header control.
      focusFirstHeaderControl();
    },
    [],
  );
  const openable = useMemo(
    () => openableSessionPrs(session.prs ?? []),
    [session.prs],
  );
  // Same primary rule as every other summary surface: active bindings outrank
  // terminal ones, so a merged newest binding cannot hide an older open PR.
  const primary = useMemo(
    () => orderSessionPrsForDisplay(openable)[0],
    [openable],
  );
  const ackVersion = useSyncExternalStore(
    subscribePrAttentionAck,
    getPrAttentionAckVersion,
    getPrAttentionAckVersion,
  );
  const attention = useMemo(
    () => (primary ? derivePrAttention(session.sessionId, primary) : undefined),
    // ackVersion is the acknowledgement store's change signal: derivePrAttention
    // reads it without taking it as an argument.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session.sessionId, primary, ackVersion],
  );
  const described = useMemo(
    () => (attention ? describePrAttention(attention, t) : undefined),
    [attention, t],
  );
  useEffect(() => {
    for (const pr of openable) {
      ensurePrAttentionBaseline(session.sessionId, pr);
    }
  }, [session.sessionId, openable]);
  useEffect(() => {
    if (openForCompact !== null && openForCompact !== compact) {
      setOpenForCompact(null);
    }
  }, [compact, openForCompact]);
  // Hiding the trigger unmounts the presentation without an open→false
  // transition. Leaving the open state set would re-open the popover by itself
  // the next time the trigger renders (collapse the sidebar, then expand it).
  useEffect(() => {
    if (!hidePrSummary || !presentationOpenRef.current) return;
    presentationOpenRef.current = false;
    setOpenForCompact(null);
    focusFirstHeaderControl();
  }, [hidePrSummary]);
  if (!primary || !attention || !described) return null;

  const detailsOpen = openForCompact === compact;
  presentationOpenRef.current = detailsOpen;
  const stateLabel = sessionPrStateLabel(t, primary.state, attention.isDraft);
  const primaryItem = selectPrimaryPrAttentionItem(described);
  const primaryLabel = compact ? undefined : (primaryItem?.label ?? stateLabel);
  const isTerminal =
    described.items.length === 0 &&
    (primary.state === 'merged' || primary.state === 'closed');
  const prLabel = t(
    openable.length > 1 ? 'sidebar.sessionPrMultiple' : 'sidebar.sessionPr',
    openable.length > 1
      ? { number: primary.number, count: openable.length }
      : { number: primary.number },
  );
  const statusLabels: string[] = [];
  for (const labelText of [
    stateLabel,
    ...described.items
      .filter(
        (item) =>
          item.kind !== 'latest_comment' &&
          !(item.kind === 'verification' && item.tone === 'muted'),
      )
      .map((item) => item.label),
    ...described.ariaLabels,
  ]) {
    if (labelText && !statusLabels.includes(labelText)) {
      statusLabels.push(labelText);
    }
  }
  const watch = describeSessionWatch(autofixPr, openable, t, compact);
  const ariaLabel = [prLabel, ...statusLabels, watch?.label]
    .filter(Boolean)
    .join(' · ');
  const titleLabel = [prLabel, ...statusLabels, watch?.detail]
    .filter(Boolean)
    .join(' · ');
  const handleOpenChange = (nextOpen: boolean) => {
    setOpenForCompact(nextOpen ? compact : null);
    if (nextOpen) onOpen();
  };
  const openPrExternally = () => {
    const openedByShell = openExternalLink(undefined, primary.url, {
      onOpened: () => acknowledgePrAttention(session.sessionId, primary),
    });
    if (openedByShell) return;
    window.open(primary.url, '_blank', 'noopener,noreferrer');
    acknowledgePrAttention(session.sessionId, primary);
  };
  const resolvedOpenPrConsole = contextOpenPrConsole
    ? (pr: DaemonSessionPrInfo) =>
        contextOpenPrConsole({
          number: pr.number,
          url: pr.url,
          workspaceCwd: session.workspaceCwd,
        })
    : undefined;
  const handleSummaryClick = (event: {
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
  }) => {
    if (!resolvedOpenPrConsole || compact) {
      handleOpenChange(!detailsOpen);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      openPrExternally();
      return;
    }
    const handled = resolvedOpenPrConsole(primary);
    if (handled === false) {
      openPrExternally();
      return;
    }
    dismissSessionDetailsHover();
    acknowledgePrAttention(session.sessionId, primary);
  };

  const compactDot =
    compact && primaryItem
      ? {
          tone: primaryItem.tone,
          pulse: primaryItem.kind === 'ci_pending',
        }
      : undefined;
  const trigger = compact ? (
    <button
      ref={setSummaryElement}
      type="button"
      className={[
        actionClassName,
        styles.compactAction,
        isTerminal ? styles.compactActionTerminal : undefined,
      ]
        .filter(Boolean)
        .join(' ')}
      data-web-shell-session-pr-summary=""
      data-has-autofix-badge={watch?.signal ? 'true' : undefined}
      data-pr-summary-terminal={isTerminal ? '' : undefined}
      data-pr-attention-tone={compactDot?.tone}
      aria-label={ariaLabel}
      title={titleLabel}
      aria-haspopup="dialog"
      aria-expanded={detailsOpen}
      onClick={handleSummaryClick}
      onAuxClick={(event) => {
        if (!resolvedOpenPrConsole || event.button !== 1) return;
        event.preventDefault();
        openPrExternally();
      }}
    >
      <SessionPrStateIcon state={primary.state} isDraft={attention.isDraft} />
      {watch?.signal}
      {compactDot ? (
        <span
          className={[
            styles.attentionDot,
            ATTENTION_DOT_CLASS[compactDot.tone],
            compactDot.pulse ? styles.attentionDotPulse : undefined,
          ]
            .filter(Boolean)
            .join(' ')}
          data-pr-attention-dot=""
          data-pr-attention-tone={compactDot.tone}
          data-pr-attention-pulse={compactDot.pulse ? '' : undefined}
          aria-hidden="true"
        />
      ) : null}
    </button>
  ) : resolvedOpenPrConsole ? (
    <SessionDetailsTooltip
      session={session}
      label={label}
      time=""
      completedUnread={false}
      readOnly={readOnly}
      onRefreshPr={onRefreshPr}
      prActions={prActions}
      onOpenPrConsole={resolvedOpenPrConsole}
      details={readOnly ? undefined : prDetails}
      open={detailsOpen}
      onOpenChange={handleOpenChange}
      side="bottom"
    >
      <span className="inline-flex items-center gap-1">
        <button
          type="button"
          className={[
            styles.summary,
            isTerminal ? styles.summaryTerminal : undefined,
          ]
            .filter(Boolean)
            .join(' ')}
          data-web-shell-session-pr-summary=""
          data-web-shell-pr-open-console=""
          data-pr-summary-terminal={isTerminal ? '' : undefined}
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={detailsOpen}
          onClick={handleSummaryClick}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            openPrExternally();
          }}
        >
          <SessionPrStateIcon
            state={primary.state}
            isDraft={attention.isDraft}
          />
          <span className={styles.number}>
            #{primary.number}
            {openable.length > 1 ? ` +${openable.length - 1}` : ''}
          </span>
          {watch?.signal}
          {primaryLabel ? (
            <span className={styles.primaryLabel} data-pr-summary-status="">
              {primaryLabel}
            </span>
          ) : null}
          <PrAttentionSignals attention={attention} />
        </button>
        <a
          className="inline-flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
          href={primary.url}
          target="_blank"
          rel="noreferrer"
          aria-label={t('sidebar.sessionPrOpenExternal', {
            number: primary.number,
          })}
          title={t('sidebar.sessionPrOpenExternal', {
            number: primary.number,
          })}
          data-web-shell-pr-open-external={primary.number}
          onClick={(event) => {
            event.stopPropagation();
            const openedByShell = openExternalLink(event, primary.url, {
              onOpened: () =>
                acknowledgePrAttention(session.sessionId, primary),
            });
            if (!openedByShell)
              acknowledgePrAttention(session.sessionId, primary);
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.stopPropagation();
            acknowledgePrAttention(session.sessionId, primary);
          }}
        >
          <ExternalLinkIcon size={13} aria-hidden="true" />
        </a>
      </span>
    </SessionDetailsTooltip>
  ) : (
    <SessionDetailsTooltip
      session={session}
      label={label}
      time=""
      completedUnread={false}
      readOnly={readOnly}
      onRefreshPr={onRefreshPr}
      prActions={prActions}
      details={readOnly ? undefined : prDetails}
      openOnClick
      open={detailsOpen}
      onOpenChange={handleOpenChange}
      side="bottom"
    >
      <button
        type="button"
        className={[
          styles.summary,
          isTerminal ? styles.summaryTerminal : undefined,
        ]
          .filter(Boolean)
          .join(' ')}
        data-web-shell-session-pr-summary=""
        data-pr-summary-terminal={isTerminal ? '' : undefined}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={detailsOpen}
      >
        <SessionPrStateIcon state={primary.state} isDraft={attention.isDraft} />
        <span className={styles.number}>
          #{primary.number}
          {openable.length > 1 ? ` +${openable.length - 1}` : ''}
        </span>
        {watch?.signal}
        {primaryLabel ? (
          <span className={styles.primaryLabel} data-pr-summary-status="">
            {primaryLabel}
          </span>
        ) : null}
        <PrAttentionSignals attention={attention} />
      </button>
    </SessionDetailsTooltip>
  );

  // Keeping the sheet outside the compact branch lets a caller that toggles
  // `compact` on the same instance close the drawer through a real open→false
  // transition (so vaul restores focus). In App.tsx the desktop and mobile
  // triggers sit in separate header slots (`secondaryContent` vs
  // `renderLeadingAction`), so crossing the breakpoint unmounts the old
  // instance instead and hands focus off via the `presentationOpenRef` cleanup.
  return (
    <>
      {hidePrSummary ? null : trigger}
      {onSendSyncFollowUp ? (
        <SessionStackSyncCard
          session={session}
          compact={compact}
          onSendSyncFollowUp={onSendSyncFollowUp}
        />
      ) : null}
      {hidePrSummary ? null : (
        <SessionActionSheet
          open={compact && detailsOpen}
          onOpenChange={handleOpenChange}
          session={session}
          label={label}
          time=""
          completedUnread={false}
          readOnly={readOnly}
          onRefreshPr={onRefreshPr}
          prActions={prActions}
          details={readOnly ? undefined : prDetails}
          showDetails
          actions={NO_SESSION_ACTIONS}
          returnFocusEl={summaryElement}
        />
      )}
    </>
  );
});

export function renderSessionPrHeaderStatus(
  session: DaemonSessionSummary | null | undefined,
  label: string,
  compact: boolean,
  onOpen: () => void,
  actionClassName?: string,
  extras?: {
    hidePrSummary?: boolean;
    standalone?: boolean;
    readOnly?: boolean;
    capabilityFeatures?: readonly string[];
    prActions?: SessionPrActionHandlers;
    prDetails?: SessionDetailsContentProps['details'];
    onRefreshPr?: SessionDetailsContentProps['onRefreshPr'];
    onSendSyncFollowUp?: (
      targetSessionId: string,
      prompt: string,
    ) => Promise<void>;
  },
) {
  if (!session) return undefined;
  return (
    <SessionPrHeaderStatus
      key={session.sessionId}
      session={session}
      label={label}
      compact={compact}
      actionClassName={actionClassName}
      standalone={extras?.standalone}
      readOnly={extras?.readOnly}
      capabilityFeatures={extras?.capabilityFeatures}
      prActions={extras?.prActions}
      onOpen={onOpen}
      onRefreshPr={extras?.onRefreshPr}
      prDetails={extras?.prDetails}
      hidePrSummary={extras?.hidePrSummary}
      onSendSyncFollowUp={extras?.onSendSyncFollowUp}
    />
  );
}
