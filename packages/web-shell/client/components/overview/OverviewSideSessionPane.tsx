/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DaemonSessionProvider,
  useConnection,
  useSession,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  Maximize2Icon,
  MoreHorizontalIcon,
  PanelRightIcon,
  XIcon,
} from 'lucide-react';
import { AssistantTurnSettlementObserver } from '../../assistant-turn-settlement';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import { WebShellCustomizationProvider } from '../../customization';
import { useSuspendDaemonSessionEventStream } from '../../daemon/session/session-event-stream.js';
import { useI18n } from '../../i18n';
import { McpAppVisibilityContext } from '../../mcpAppHostContext';
import { useWebShellPortalRoot } from '../../portalRoot';
import {
  getShadowAwareActiveElement,
  hasOpenModalSurface,
  isEditableTarget,
} from '../../utils/dom';
import { randomUUID } from '../../utils/random-uuid.js';
import { workspaceLabelForCwd } from '../../utils/workspace';
import { ChatPane } from '../ChatPane';
import { ErrorBoundary } from '../ErrorBoundary';
import { openableSessionPrs, SessionPrBadge } from '../SessionPrBadge';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  isCurrentSession,
  openSessionContext,
  type SessionCard,
} from './overview-model';
import type { OverviewSideSessionNavigation } from './overview-side-session-model';
import type { OverviewSideSessionHost } from './overview-side-session-types';
import { OverviewSideStackBar } from './OverviewSideStackBar';
import styles from './OverviewSideSessionPane.module.css';

function SidePaneLiveReporter({
  identity,
  sessionId,
  onReport,
}: {
  identity: string;
  sessionId: string;
  onReport: (identity: string, live: boolean) => void;
}) {
  const { connection } = useSession();
  const live =
    connection.status === 'connected' && connection.sessionId === sessionId;
  useEffect(() => {
    onReport(identity, live);
    return () => onReport(identity, false);
  }, [identity, live, onReport]);
  return null;
}

function SidePaneArchivedReporter({
  identity,
  onArchived,
}: {
  identity: string;
  onArchived: (identity: string, archived: boolean) => void;
}) {
  const { connection } = useSession();
  const archived =
    connection.sessionArchived === true &&
    connection.status === 'disconnected' &&
    connection.sessionId === undefined;
  useEffect(() => {
    onArchived(identity, archived);
    return () => onArchived(identity, false);
  }, [archived, identity, onArchived]);
  return null;
}

const BLOCKED_KEYBOARD_SCOPE_SELECTOR =
  '[data-web-terminal], ' +
  '.xterm, ' +
  '[role="textbox"], ' +
  '[data-web-shell-permission-panel], ' +
  '[data-web-shell-ask-panel], ' +
  '[role="alertdialog"], ' +
  '[role="menu"], ' +
  '[role="listbox"], ' +
  '[data-slot="popover-content"][data-state="open"]';

function isBlockedKeyboardTarget(node: EventTarget | Element | null): boolean {
  if (!node) return false;
  if (isEditableTarget(node)) return true;
  return (
    node instanceof Element &&
    node.closest(BLOCKED_KEYBOARD_SCOPE_SELECTOR) !== null
  );
}

function deepActiveElement(root: Document | ShadowRoot): Element | null {
  let active = root.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function shouldIgnoreSidePaneShortcut(
  event: KeyboardEvent,
  portalRoot: HTMLElement | null,
): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return true;
  }
  if (hasOpenModalSurface(portalRoot)) return true;

  // Window keydown listeners in a shadow-dom host see the retargeted host as
  // event.target; read composedPath so inputs, terminals, and menus inside a
  // shadow root still keep their own keyboard handling.
  const target = event.composedPath?.()[0] ?? event.target;
  if (isBlockedKeyboardTarget(target)) return true;

  const docActive = deepActiveElement(document);
  if (docActive && docActive !== target && isBlockedKeyboardTarget(docActive)) {
    return true;
  }

  const portalActive = portalRoot
    ? getShadowAwareActiveElement(portalRoot)
    : null;
  if (
    portalActive &&
    portalActive !== target &&
    portalActive !== docActive &&
    isBlockedKeyboardTarget(portalActive)
  ) {
    return true;
  }
  return false;
}

export function OverviewSidePanelToggle({
  enabled,
  onToggle,
  compact = false,
}: {
  enabled: boolean;
  onToggle: () => void;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const label = t('sessionsOverview.sidePanelToggle');
  return (
    <Button
      type="button"
      size="sm"
      variant={enabled ? 'secondary' : 'outline'}
      aria-pressed={enabled}
      aria-label={label}
      title={t('sessionsOverview.sidePanelToggleHint')}
      className={
        compact ? 'min-h-11 min-w-11 px-2 sm:min-h-7 sm:min-w-7' : undefined
      }
      data-web-shell-overview-side-toggle
      onClick={onToggle}
    >
      <PanelRightIcon data-icon="inline-start" />
      {compact ? <span className="hidden sm:inline">{label}</span> : label}
    </Button>
  );
}

export interface OverviewSideSessionPaneProps {
  card: SessionCard;
  identity: string;
  sessionSummary?: DaemonSessionSummary;
  cardsById: ReadonlyMap<string, SessionCard>;
  registeredWorkspaces?: readonly DaemonWorkspaceCapability[];
  scopeByWorkspace: boolean;
  overlay: boolean;
  host: OverviewSideSessionHost;
  navigation: OverviewSideSessionNavigation;
  canOpenInNewTab: boolean;
  onNavigate: (card: SessionCard) => void;
  onOpenFullScreen: (card: SessionCard) => void;
  onOpenInNewTab: (sessionId: string) => void;
  onClose: () => void;
}

export function OverviewSideSessionPane({
  card,
  identity,
  sessionSummary,
  cardsById,
  registeredWorkspaces,
  scopeByWorkspace,
  overlay,
  host,
  navigation,
  canOpenInNewTab,
  onNavigate,
  onOpenFullScreen,
  onOpenInNewTab,
  onClose,
}: OverviewSideSessionPaneProps) {
  const { t } = useI18n();
  const outerConnection = useConnection();
  const portalRoot = useWebShellPortalRoot();
  const paneRef = useRef<HTMLElement | null>(null);
  const [instanceId] = useState(() => randomUUID());
  const [liveIdentity, setLiveIdentity] = useState<string | null>(null);
  const [archivedIdentity, setArchivedIdentity] = useState<string | null>(null);

  const paneLive = liveIdentity === identity;
  const paneArchived = archivedIdentity === identity;

  const matchesOuterSession = isCurrentSession(
    card,
    outerConnection.sessionId,
    outerConnection.workspaceCwd,
    outerConnection.sessionContext?.kind,
  );

  // Suspend the outer main-chat SSE stream only while the side pane holds a
  // healthy live connection to the exact same session + context AND the outer
  // stream has already settled (not mid-connect or catching up).
  useSuspendDaemonSessionEventStream(
    paneLive &&
      matchesOuterSession &&
      outerConnection.status === 'connected' &&
      !outerConnection.loadingTranscript &&
      !outerConnection.catchingUp,
  );

  const handleReportLive = useCallback((reportedId: string, live: boolean) => {
    setLiveIdentity((current) => {
      if (live) return reportedId;
      return current === reportedId ? null : current;
    });
  }, []);

  const handleReportArchived = useCallback(
    (reportedId: string, archived: boolean) => {
      setArchivedIdentity((current) => {
        if (archived) return reportedId;
        return current === reportedId ? null : current;
      });
    },
    [],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreSidePaneShortcut(event, portalRoot)) {
        // Editable targets and open modal surfaces have already seen the
        // bubbling Escape; keep App's global activePanel Escape handler from
        // closing the overview underneath the side pane as well.
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
        }
        return;
      }
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      ) {
        const target =
          event.key === 'ArrowUp' ? navigation.previous : navigation.next;
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        onNavigate(target);
        return;
      }
      if (
        event.key === 'Escape' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    // Bubble on document (after the focused control, before App's window
    // Escape listener) so closing the side pane cannot also close the whole
    // overview panel.
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [navigation.next, navigation.previous, onClose, onNavigate, portalRoot]);

  const composerInteractionRef = useRef(false);

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    composerInteractionRef.current = false;
    const isComposerTarget = (node: EventTarget | null) =>
      node instanceof Element &&
      pane.contains(node) &&
      node.closest('[data-composer]') !== null;
    // ChatEditor focuses its composer when ChatPane (re)mounts. Hand focus to
    // the pane region so Escape and Alt+Arrow work immediately on open and
    // after stepping to another session instead of being swallowed by the
    // editable-target guard; the user can still tab or click into the composer.
    // Only the composer is handed off: an approval or question control that
    // takes focus belongs to the decision at hand.
    const handOffComposerFocus = () => {
      if (isComposerTarget(deepActiveElement(document))) {
        pane.focus({ preventScroll: true });
      }
    };
    handOffComposerFocus();
    // React StrictMode double-invokes a newly remounted ChatEditor's mount
    // effect after this parent effect, so a second programmatic composer focus
    // can land past the initial handoff. Keep re-handing programmatic composer
    // focus to the pane until the user interacts with the pane.
    const onFocusIn = (event: FocusEvent) => {
      if (composerInteractionRef.current) return;
      const target = event.composedPath()[0] ?? event.target;
      if (isComposerTarget(target)) {
        handOffComposerFocus();
      }
    };
    const onUserIntent = () => {
      composerInteractionRef.current = true;
    };
    pane.addEventListener('focusin', onFocusIn);
    pane.addEventListener('pointerdown', onUserIntent, true);
    pane.addEventListener('keydown', onUserIntent, true);
    return () => {
      pane.removeEventListener('focusin', onFocusIn);
      pane.removeEventListener('pointerdown', onUserIntent, true);
      pane.removeEventListener('keydown', onUserIntent, true);
    };
  }, [identity]);

  const sessionContext = openSessionContext(card);
  const providerWorkspaceCwd = sessionContext
    ? undefined
    : scopeByWorkspace
      ? card.workspaceCwd
      : undefined;
  const workspaceDisplayLabel = sessionContext
    ? t('sidebar.noWorkspace')
    : workspaceLabelForCwd(card.workspaceCwd, registeredWorkspaces);
  const hasOverlayPr = overlay && openableSessionPrs(card.prs ?? []).length > 0;
  const counterText = overlay
    ? navigation.position !== null
      ? `${navigation.position}/${navigation.total}`
      : `–/${navigation.total}`
    : navigation.position !== null
      ? `${navigation.position} / ${navigation.total}`
      : `– / ${navigation.total}`;

  const chatPane = (
    <ChatPane
      sessionId={card.sessionId}
      title={card.label}
      sessionSummary={sessionSummary}
      workspaceCwd={sessionContext ? undefined : card.workspaceCwd}
      embedded
      isActive
      reportCatalogTurnCompletion={!matchesOuterSession}
      onError={host.onError}
      onImageIngestionNotice={host.onImageIngestionNotice}
      onSlashCommand={host.onSlashCommand}
      modelManagement={host.modelManagement}
      unavailableModels={host.unavailableModels}
      mountUnavailableModelTooltip={host.mountUnavailableModelTooltip}
      onOpenGoals={host.onOpenGoals}
      onRightPanelOpen={host.onRightPanelOpen}
      onOpenMonitor={host.onOpenMonitor}
      onPaneArtifactsChange={host.onPaneArtifactsChange}
      registerContextUsageControls={host.registerContextUsageControls}
      onBeforeContextCompress={host.onBeforeContextCompress}
      onOpenContextUsage={host.onOpenContextUsage}
      messageTurnOutputs={host.messageTurnOutputs}
      sessionWorkflowEnabled={host.sessionWorkflowEnabled}
      showResponseTokensPerSecond={host.showResponseTokensPerSecond}
      planControlVisible={host.planControlVisible}
    />
  );

  return (
    <section
      ref={paneRef}
      tabIndex={-1}
      className={styles.pane}
      aria-label={t('sessionsOverview.sidePaneRegion')}
      data-web-shell-overview-side-pane
      data-web-shell-overview-side-session-id={card.sessionId}
      data-web-shell-overview-side-mode={overlay ? 'overlay' : 'split'}
    >
      <header
        className={
          overlay
            ? `${styles.paneHeader} ${styles.paneHeaderOverlay}`
            : styles.paneHeader
        }
      >
        {overlay && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onClose}
            aria-label={t('sessionsOverview.sidePaneBack')}
            title={t('sessionsOverview.sidePaneBack')}
            data-web-shell-overview-side-back
          >
            <ArrowLeftIcon className="size-4 rtl:-scale-x-100" />
          </Button>
        )}
        <div className={styles.paneIdentity}>
          <div className={styles.paneTitleRow}>
            <span
              className={styles.paneTitle}
              title={card.label}
              data-web-shell-overview-side-title
            >
              {card.label}
            </span>
            {!overlay && (
              <SessionPrBadge prs={card.prs ?? []} sessionId={card.sessionId} />
            )}
          </div>
          {overlay ? (
            <div className={`${styles.paneMeta} ${styles.paneMetaOverlay}`}>
              <span
                className={styles.paneMetaWorkspace}
                title={
                  sessionContext ? workspaceDisplayLabel : card.workspaceCwd
                }
              >
                {workspaceDisplayLabel}
              </span>
              {hasOverlayPr && (
                <span className={styles.paneMetaPr}>
                  <SessionPrBadge
                    prs={card.prs ?? []}
                    sessionId={card.sessionId}
                  />
                </span>
              )}
              {navigation.total > 0 && (
                <>
                  {!hasOverlayPr && (
                    <span className={styles.paneMetaSep} aria-hidden="true">
                      ·
                    </span>
                  )}
                  <span
                    className={styles.queueCounter}
                    data-web-shell-overview-side-counter
                  >
                    {counterText}
                  </span>
                </>
              )}
              {card.gitBranch && (
                <span
                  className={styles.paneMetaBranchGroup}
                  data-secondary={hasOverlayPr ? 'true' : undefined}
                  data-web-shell-overview-side-branch
                >
                  <span className={styles.paneMetaSep} aria-hidden="true">
                    ·
                  </span>
                  <span
                    className={styles.paneMetaBranch}
                    title={card.gitBranch}
                  >
                    {card.gitBranch}
                  </span>
                </span>
              )}
            </div>
          ) : (
            <div className={styles.paneMeta}>
              <span
                className={styles.paneMetaText}
                title={
                  sessionContext ? workspaceDisplayLabel : card.workspaceCwd
                }
              >
                {workspaceDisplayLabel}
              </span>
              {card.gitBranch && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className={styles.paneMetaText} title={card.gitBranch}>
                    {card.gitBranch}
                  </span>
                </>
              )}
            </div>
          )}
        </div>
        <div className={styles.paneActions}>
          {navigation.total > 0 && (
            <>
              {!overlay && (
                <span
                  className={styles.queueCounter}
                  data-web-shell-overview-side-counter
                >
                  {counterText}
                </span>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!navigation.previous}
                onClick={() => {
                  if (navigation.previous) onNavigate(navigation.previous);
                }}
                aria-label={t('sessionsOverview.sidePanePrevious')}
                title={t('sessionsOverview.sidePanePrevious')}
                data-web-shell-overview-side-prev
              >
                <ChevronUpIcon className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!navigation.next}
                onClick={() => {
                  if (navigation.next) onNavigate(navigation.next);
                }}
                aria-label={t('sessionsOverview.sidePaneNext')}
                title={t('sessionsOverview.sidePaneNext')}
                data-web-shell-overview-side-next
              >
                <ChevronDownIcon className="size-4" />
              </Button>
            </>
          )}
          {overlay ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('sessionsOverview.sidePaneMoreActions')}
                  title={t('sessionsOverview.sidePaneMoreActions')}
                  data-web-shell-overview-side-more
                >
                  <MoreHorizontalIcon className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto min-w-44">
                <DropdownMenuItem
                  data-web-shell-overview-side-open-full
                  onSelect={() => onOpenFullScreen(card)}
                >
                  <Maximize2Icon className="size-3.5" aria-hidden="true" />
                  {t('sessionsOverview.sidePaneOpenFull')}
                </DropdownMenuItem>
                {canOpenInNewTab && (
                  <DropdownMenuItem
                    data-web-shell-overview-side-open-tab
                    onSelect={() => onOpenInNewTab(card.sessionId)}
                  >
                    <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                    {t('sessionsOverview.sidePaneOpenNewTab')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => onOpenFullScreen(card)}
                aria-label={t('sessionsOverview.sidePaneOpenFull')}
                title={t('sessionsOverview.sidePaneOpenFull')}
                data-web-shell-overview-side-open-full
              >
                <Maximize2Icon className="size-3.5" />
              </Button>
              {canOpenInNewTab && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => onOpenInNewTab(card.sessionId)}
                  aria-label={t('sessionsOverview.sidePaneOpenNewTab')}
                  title={t('sessionsOverview.sidePaneOpenNewTab')}
                  data-web-shell-overview-side-open-tab
                >
                  <ExternalLinkIcon className="size-3.5" />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={onClose}
                aria-label={t('sessionsOverview.sidePaneClose')}
                title={t('sessionsOverview.sidePaneClose')}
                data-web-shell-overview-side-close
              >
                <XIcon className="size-4" />
              </Button>
            </>
          )}
        </div>
      </header>
      {paneArchived && (
        <div
          className={styles.archivedBanner}
          role="status"
          data-web-shell-overview-side-archived
        >
          {t('sessionsOverview.sidePaneArchivedNotice')}
        </div>
      )}
      <OverviewSideStackBar
        card={card}
        cardsById={cardsById}
        onNavigate={onNavigate}
        t={t}
      />
      {navigation.departed && navigation.total === 0 && (
        <div
          className={styles.queueDoneBanner}
          role="status"
          data-web-shell-overview-side-queue-done
        >
          <span className={styles.queueDoneText}>
            {t('sessionsOverview.sidePaneQueueDone')}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onClose}
            data-web-shell-overview-side-queue-done-back
          >
            {t('sessionsOverview.sidePaneBack')}
          </Button>
        </div>
      )}
      <div className={styles.paneBody}>
        <ErrorBoundary
          label={`overview-side-pane:${card.sessionId}`}
          resetKeys={[identity]}
          fallback={(error) => (
            <div className={styles.paneError} role="alert">
              <div className={styles.paneErrorTitle}>
                {t('sessionsOverview.sidePaneError')}
              </div>
              <div className={styles.paneErrorMessage}>{error.message}</div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onClose}
              >
                {t('sessionsOverview.sidePaneClose')}
              </Button>
            </div>
          )}
        >
          <DaemonSessionProvider
            key={identity}
            sessionId={card.sessionId}
            sessionContext={sessionContext}
            workspaceCwd={providerWorkspaceCwd}
            clientId={`overview-side:${instanceId}:${sessionContext ? 'standalone' : 'ws'}:${card.sessionId}`}
            autoConnect
            historyPageSize={
              host.historyPageSize ?? WEB_SHELL_HISTORY_PAGE_SIZE
            }
            subagentTranscriptMode="summary"
            maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
            suppressOwnUserEcho
            restartEventStreamOnPrompt={host.restartSseOnPrompt}
          >
            <SidePaneLiveReporter
              identity={identity}
              sessionId={card.sessionId}
              onReport={handleReportLive}
            />
            <SidePaneArchivedReporter
              identity={identity}
              onArchived={handleReportArchived}
            />
            {host.onAssistantTurnSettled ? (
              <AssistantTurnSettlementObserver
                onAssistantTurnSettled={host.onAssistantTurnSettled}
              />
            ) : null}
            <McpAppVisibilityContext.Provider
              value={host.mcpAppsVisible ?? true}
            >
              {host.customization ? (
                <WebShellCustomizationProvider value={host.customization}>
                  {chatPane}
                </WebShellCustomizationProvider>
              ) : (
                chatPane
              )}
            </McpAppVisibilityContext.Provider>
          </DaemonSessionProvider>
        </ErrorBoundary>
      </div>
    </section>
  );
}
