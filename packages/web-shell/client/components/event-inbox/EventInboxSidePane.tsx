/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useId, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  GitBranchIcon,
  PowerOffIcon,
  SquareIcon,
  XIcon,
} from 'lucide-react';
import {
  DaemonSessionProvider,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonProductSessionContext } from '../../daemon/session/types';
import { AssistantTurnSettlementObserver } from '../../assistant-turn-settlement';
import { WebShellCustomizationProvider } from '../../customization';
import { useI18n } from '../../i18n';
import { McpAppVisibilityContext } from '../../mcpAppHostContext';
import { workspaceLabelForCwd } from '../../utils/workspace';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { ChatPane } from '../ChatPane';
import { ErrorBoundary } from '../ErrorBoundary';
import { SessionPrBadge } from '../SessionPrBadge';
import { EventInboxPrActions, type InboxPrProps } from './EventInboxPrActions';
import { openSessionContext } from '../overview/overview-model';
import { Badge } from '../ui/badge';
import { InboxDeleteMenu } from './InboxBatch';
import { Button } from '../ui/button';
import {
  SidePaneArchivedReporter,
  SidePaneLiveReporter,
} from '../side-session/SidePaneSessionReporters';
import {
  canEmbedCardInSidePane,
  resolveSidePaneHistoryPageSize,
  SIDE_PANE_EMBEDDED_SESSION_DEFAULTS,
} from '../side-session/side-pane-shared';
import { type InboxQueueNavigation } from './event-inbox-model';
import {
  formatEventDetailChip,
  formatEventHeadline,
} from './event-inbox-presentation';
import type {
  EventInboxSessionActionCapabilities,
  EventInboxSessionMutation,
} from './event-inbox-actions';
import type {
  EventInboxItem,
  EventInboxSideSessionHost,
} from './event-inbox-types';
import {
  InboxParent,
  InboxPrCounts,
  type InboxRelations,
} from './InboxRelations';
import { InboxRetry } from './InboxRetry';
import styles from './EventInboxSidePane.module.css';

export interface SidePaneLiveSessionReport {
  sessionId: string;
  workspaceCwd?: string;
  isStandalone: boolean;
}

export interface EventInboxSidePaneProps extends InboxPrProps {
  relations: InboxRelations;
  item: EventInboxItem;
  isResolved: boolean;
  resolvedReason?: 'auto_resolved' | 'acked';
  narrow: boolean;
  navigation: InboxQueueNavigation;
  actionCapabilities?: EventInboxSessionActionCapabilities;
  actionBusy: boolean;
  actionError: string | null;
  banner?: ReactNode;
  sideSessionHost?: EventInboxSideSessionHost;
  onSelectEventId: (eventId: string) => void;
  onDoneAndNext: (item: EventInboxItem) => void;
  onAck: (item: EventInboxItem) => void;
  onPrHandled?: (item: EventInboxItem, meta?: { headSha?: string }) => void;
  onSessionMutation: (
    item: EventInboxItem,
    mutation: EventInboxSessionMutation,
  ) => void;
  onOpenSessionFull: (
    sessionId: string,
    workspaceCwd?: string,
    sessionContext?: DaemonProductSessionContext,
  ) => void;
  onOpenDaemonStatus?: () => void;
  onClose: () => void;
  onLiveSessionChange: (report: SidePaneLiveSessionReport | null) => void;
  onTerminalArchived: (sessionId: string) => void;
}

export function EventInboxSidePane({
  relations,
  item,
  prOwner,
  onPrChange,
  isResolved,
  resolvedReason,
  narrow,
  navigation,
  actionCapabilities,
  actionBusy,
  actionError,
  banner,
  sideSessionHost,
  onSelectEventId,
  onDoneAndNext,
  onAck,
  onPrHandled,
  onSessionMutation,
  onOpenSessionFull,
  onOpenDaemonStatus,
  onClose,
  onLiveSessionChange,
  onTerminalArchived,
}: EventInboxSidePaneProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const instanceId = useId();
  const [prSlot, setPrSlot] = useState<HTMLSpanElement | null>(null);
  const outerConnection = useConnection();
  const workspace = useWorkspace();
  const card = item.card;
  const registeredWorkspaces =
    outerConnection.capabilities?.workspaces ??
    workspace.capabilities?.workspaces;
  const multiWorkspace = (registeredWorkspaces?.length ?? 0) > 1;
  const isStandalone = card?.sourceType === 'standalone';
  const sessionContext = card ? openSessionContext(card) : undefined;
  const providerWorkspaceCwd =
    card && !isStandalone && multiWorkspace ? card.workspaceCwd : undefined;
  const embedCheck = card ? canEmbedCardInSidePane(card) : undefined;
  const headline = formatEventHeadline(item, t);
  const detailChip = formatEventDetailChip(item, t);
  const cardSessionId = card?.sessionId;
  const reportWorkspaceCwd =
    card && !isStandalone ? card.workspaceCwd : undefined;
  const handleLiveReport = useCallback(
    (_reportKey: string, live: boolean) => {
      if (!cardSessionId) return;
      onLiveSessionChange(
        live
          ? {
              sessionId: cardSessionId,
              workspaceCwd: reportWorkspaceCwd,
              isStandalone,
            }
          : null,
      );
    },
    [cardSessionId, isStandalone, onLiveSessionChange, reportWorkspaceCwd],
  );
  const handleArchivedReport = useCallback(
    (_reportKey: string, archived: boolean) => {
      if (archived && cardSessionId) onTerminalArchived(cardSessionId);
    },
    [cardSessionId, onTerminalArchived],
  );

  const wsLabel =
    card && !isStandalone && card.workspaceCwd
      ? workspaceLabelForCwd(card.workspaceCwd, registeredWorkspaces)
      : card && isStandalone
        ? t('eventInbox.workspaceStandalone')
        : undefined;

  const contextToneClass = isResolved
    ? styles.contextResolved
    : item.severity === 'p0'
      ? styles.contextP0
      : item.severity === 'p1'
        ? styles.contextP1
        : styles.contextP2;

  const archiveButton = actionCapabilities?.archive && (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={actionBusy}
      onClick={() => onSessionMutation(item, 'archive')}
      data-testid="event-inbox-side-archive"
    >
      <ArchiveIcon size={12} aria-hidden="true" />
      <span>{t('eventInbox.side.archive')}</span>
    </Button>
  );
  const renderEmbeddedBody = (): ReactNode => {
    if (item.daemonIssue) {
      return (
        <div
          className={styles.fallbackCard}
          data-testid="event-inbox-daemon-issue-detail"
        >
          <div className={styles.fallbackTitle}>
            <AlertTriangleIcon size={18} aria-hidden="true" />
            <span>{t('eventInbox.side.daemonIssueTitle')}</span>
          </div>
          <div className={styles.metaRow}>
            <Badge
              variant={
                item.daemonIssue.severity === 'error'
                  ? 'destructive'
                  : 'secondary'
              }
            >
              {t('eventInbox.side.daemonIssueCode', {
                code: item.daemonIssue.code,
              })}
            </Badge>
            {item.daemonIssue.section ? (
              <span>{item.daemonIssue.section}</span>
            ) : null}
          </div>
          <p className={styles.fallbackMessage}>{item.daemonIssue.message}</p>
          <div className={styles.fallbackActions}>
            {onOpenDaemonStatus ? (
              <Button
                type="button"
                size="sm"
                onClick={onOpenDaemonStatus}
                data-testid="event-inbox-open-daemon-status"
              >
                {t('eventInbox.side.openDaemonStatus')}
              </Button>
            ) : null}
            {item.ackable && !isResolved ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onDoneAndNext(item)}
              >
                {t('eventInbox.side.doneAndNext')}
              </Button>
            ) : null}
          </div>
        </div>
      );
    }

    if (item.ciGuardAlert) {
      const safeHref = (raw?: string): string | undefined => {
        if (!raw) return undefined;
        try {
          const parsed = new URL(raw);
          return parsed.protocol === 'https:' || parsed.protocol === 'http:'
            ? parsed.toString()
            : undefined;
        } catch {
          return undefined;
        }
      };
      const prHref = safeHref(item.ciGuardAlert.prUrl);
      const runHref = safeHref(item.ciGuardAlert.runUrl);
      return (
        <div
          className={styles.fallbackCard}
          data-testid="event-inbox-ci-guard-detail"
        >
          <div className={styles.fallbackTitle}>
            <AlertTriangleIcon size={18} aria-hidden="true" />
            <span>
              {t('eventInbox.kind.main_ci_guard')} ·{' '}
              {item.ciGuardAlert.repoLabel}@{item.ciGuardAlert.branch}
            </span>
          </div>
          <div className={styles.metaRow}>
            <Badge variant="outline">
              {workspaceLabelForCwd(
                item.ciGuardAlert.workspaceCwd,
                registeredWorkspaces,
              )}
            </Badge>
            {item.ciGuardAlert.sig12 ? (
              <Badge variant="secondary">sig {item.ciGuardAlert.sig12}</Badge>
            ) : null}
            {item.ciGuardAlert.prNumber ? (
              <Badge variant="outline">
                {t('eventInbox.side.draftPr', {
                  pr: item.ciGuardAlert.prNumber,
                })}
              </Badge>
            ) : null}
          </div>
          <p className={styles.fallbackMessage}>{item.ciGuardAlert.reason}</p>
          <div className={styles.fallbackActions}>
            {prHref ? (
              <Button size="sm" asChild>
                <a
                  href={prHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => openExternalLink(event, prHref)}
                >
                  {t('eventInbox.side.draftPr', {
                    pr: item.ciGuardAlert.prNumber ?? '',
                  })}
                </a>
              </Button>
            ) : null}
            {runHref ? (
              <Button size="sm" variant="outline" asChild>
                <a
                  href={runHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => openExternalLink(event, runHref)}
                >
                  {t('eventInbox.side.ciRun')}
                </a>
              </Button>
            ) : null}
            {item.ackable && !isResolved ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onDoneAndNext(item)}
              >
                {t('eventInbox.side.doneAndNext')}
              </Button>
            ) : null}
          </div>
        </div>
      );
    }

    if (!card) return null;

    if (embedCheck && !embedCheck.ok) {
      return (
        <div
          className={styles.fallbackCard}
          data-testid="event-inbox-fallback-detail"
        >
          <div className={styles.fallbackTitle}>
            <AlertTriangleIcon size={18} aria-hidden="true" />
            <span>{card.label}</span>
          </div>
          <p className={styles.fallbackMessage}>
            {embedCheck.reason === 'liveVoice'
              ? t('eventInbox.side.liveVoiceUnsupported')
              : t('eventInbox.side.removedWorktreeUnsupported')}
          </p>
          <div className={styles.fallbackActions}>
            {actionCapabilities?.restore && (
              <Button
                disabled={actionBusy}
                size="sm"
                onClick={() => onSessionMutation(item, 'restore')}
                data-testid="event-inbox-restore-worktree"
              >
                {t('sessionsOverview.restoreWorktree')}
              </Button>
            )}
            {archiveButton}
            <Button
              type="button"
              size="sm"
              onClick={() =>
                onOpenSessionFull(
                  card.sessionId,
                  isStandalone ? undefined : card.workspaceCwd,
                  sessionContext,
                )
              }
              data-testid="event-inbox-fallback-open-full"
            >
              <ArrowUpRightIcon size={14} aria-hidden="true" />
              {t('eventInbox.side.openFull')}
            </Button>
          </div>
        </div>
      );
    }

    const providerKey = isStandalone
      ? `standalone:${card.sessionId}`
      : `${card.workspaceCwd}:${card.sessionId}`;

    const chatTree = (
      <ErrorBoundary
        label={`event-inbox-side:${providerKey}`}
        resetKeys={[providerKey]}
        fallback={(error) => (
          <div className={styles.fallbackCard} role="alert">
            <div className={styles.fallbackTitle}>
              <AlertTriangleIcon size={18} aria-hidden="true" />
              <span>{t('eventInbox.side.paneError')}</span>
            </div>
            <p className={styles.fallbackMessage}>{error.message}</p>
            <div className={styles.fallbackActions}>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  onOpenSessionFull(
                    card.sessionId,
                    isStandalone ? undefined : card.workspaceCwd,
                    sessionContext,
                  )
                }
              >
                {t('eventInbox.side.openFull')}
              </Button>
            </div>
          </div>
        )}
      >
        <DaemonSessionProvider
          key={providerKey}
          sessionId={card.sessionId}
          workspaceCwd={providerWorkspaceCwd}
          sessionContext={sessionContext}
          clientId={`event-inbox:${instanceId}:${card.sessionId}`}
          historyPageSize={resolveSidePaneHistoryPageSize(
            sideSessionHost?.historyPageSize,
          )}
          {...SIDE_PANE_EMBEDDED_SESSION_DEFAULTS}
          restartEventStreamOnPrompt={sideSessionHost?.restartSseOnPrompt}
        >
          <SidePaneLiveReporter
            reportKey={providerKey}
            sessionId={card.sessionId}
            onReport={handleLiveReport}
          />
          <SidePaneArchivedReporter
            reportKey={providerKey}
            sessionId={card.sessionId}
            onReport={handleArchivedReport}
          />
          {sideSessionHost?.onAssistantTurnSettled ? (
            <AssistantTurnSettlementObserver
              onAssistantTurnSettled={sideSessionHost.onAssistantTurnSettled}
            />
          ) : null}
          {prSlot && card.prs?.length
            ? createPortal(
                <EventInboxPrActions
                  key={`${item.id}:${item.fingerprint}`}
                  item={item}
                  card={card}
                  prOwner={actionBusy || isResolved ? undefined : prOwner}
                  onPrChange={onPrChange}
                  onHandled={onPrHandled}
                  narrow={narrow}
                />,
                prSlot,
              )
            : null}
          <ChatPane
            sessionId={card.sessionId}
            title={card.label}
            renderTurnRecovery={
              !isResolved &&
              !actionBusy &&
              relations.canRetry(card) &&
              (item.kind === 'turn_errored' ||
                item.kind === 'sub_session_failed')
                ? (models, blocks) => (
                    <InboxRetry
                      key={item.id}
                      card={card}
                      models={models}
                      blocks={blocks}
                    />
                  )
                : undefined
            }
            workspaceCwd={isStandalone ? undefined : card.workspaceCwd}
            embedded
            isActive
            reportCatalogTurnCompletion={
              card.sessionId !== outerConnection.sessionId ||
              (isStandalone
                ? outerConnection.sessionContext?.kind !== 'standalone'
                : outerConnection.sessionContext?.kind === 'standalone' ||
                  card.workspaceCwd !== outerConnection.workspaceCwd)
            }
            onOpenInChat={() =>
              onOpenSessionFull(
                card.sessionId,
                isStandalone ? undefined : card.workspaceCwd,
                sessionContext,
              )
            }
            onError={sideSessionHost?.onError}
            onImageIngestionNotice={sideSessionHost?.onImageIngestionNotice}
            onSlashCommand={sideSessionHost?.onSlashCommand}
            modelManagement={sideSessionHost?.modelManagement}
            unavailableModels={sideSessionHost?.unavailableModels}
            mountUnavailableModelTooltip={
              sideSessionHost?.mountUnavailableModelTooltip
            }
            onOpenGoals={sideSessionHost?.onOpenGoals}
            onRightPanelOpen={sideSessionHost?.onRightPanelOpen}
            onOpenMonitor={sideSessionHost?.onOpenMonitor}
            onPaneArtifactsChange={sideSessionHost?.onPaneArtifactsChange}
            registerContextUsageControls={
              sideSessionHost?.registerContextUsageControls
            }
            onBeforeContextCompress={sideSessionHost?.onBeforeContextCompress}
            onOpenContextUsage={sideSessionHost?.onOpenContextUsage}
            messageTurnOutputs={sideSessionHost?.messageTurnOutputs}
            voiceUserRevision={sideSessionHost?.voiceUserRevision}
            voiceWorkspaceRevisions={sideSessionHost?.voiceWorkspaceRevisions}
            voiceWorkspaces={sideSessionHost?.voiceWorkspaces}
            sessionWorkflowEnabled={sideSessionHost?.sessionWorkflowEnabled}
            showResponseTokensPerSecond={
              sideSessionHost?.showResponseTokensPerSecond
            }
            planControlVisible={sideSessionHost?.planControlVisible}
          />
        </DaemonSessionProvider>
      </ErrorBoundary>
    );

    const withMcpVisibility = (
      <McpAppVisibilityContext.Provider
        value={sideSessionHost?.mcpAppsVisible ?? true}
      >
        {chatTree}
      </McpAppVisibilityContext.Provider>
    );

    return sideSessionHost?.customization ? (
      <WebShellCustomizationProvider value={sideSessionHost.customization}>
        {withMcpVisibility}
      </WebShellCustomizationProvider>
    ) : (
      withMcpVisibility
    );
  };

  return (
    <section
      className={styles.pane}
      aria-label={card ? card.label : headline}
      data-testid="event-inbox-side-pane"
      data-session-id={card?.sessionId}
      data-event-id={item.id}
    >
      <header
        className={`${styles.header} ${narrow ? styles.headerNarrow : ''}`}
      >
        <div className={styles.headerTop}>
          {narrow ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClose}
              aria-label={t('eventInbox.side.backToInbox')}
              data-testid="event-inbox-side-back"
            >
              <ArrowLeftIcon size={16} aria-hidden="true" />
              <span>{t('eventInbox.side.backToInbox')}</span>
            </Button>
          ) : null}

          <div className={styles.titleGroup}>
            <div className={styles.titleRow}>
              <span
                className={styles.title}
                data-testid="event-inbox-side-title"
              >
                {card ? card.label : headline}
              </span>
            </div>
            {card ? (
              <div className={styles.metaRow}>
                <InboxParent
                  card={card}
                  relations={relations}
                  open={onOpenSessionFull}
                />
                {wsLabel ? (
                  <span className={styles.metaPill}>{wsLabel}</span>
                ) : null}
                {card.gitBranch ? (
                  <span className={styles.metaPill}>
                    <GitBranchIcon size={12} aria-hidden="true" />
                    <span>{card.gitBranch}</span>
                  </span>
                ) : null}
                {card.prs?.length ? (
                  <>
                    <SessionPrBadge
                      prs={card.prs}
                      sessionId={card.sessionId}
                      workspaceCwd={
                        isStandalone ? undefined : card.workspaceCwd
                      }
                      compact
                    />
                    <span className="contents" ref={setPrSlot} />
                  </>
                ) : null}
                <InboxPrCounts card={card} relations={relations} />
              </div>
            ) : null}
          </div>

          <div className={styles.headerActions}>
            {navigation.total > 0 && navigation.index >= 0 ? (
              <span
                className={styles.queueCounter}
                data-testid="event-inbox-queue-position"
              >
                {t('eventInbox.side.queuePosition', {
                  current: navigation.index + 1,
                  total: navigation.total,
                })}
              </span>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!navigation.previousId}
              aria-label={t('eventInbox.side.previous')}
              title={`${t('eventInbox.side.previous')} (Alt+↑)`}
              onClick={() => {
                if (navigation.previousId) {
                  onSelectEventId(navigation.previousId);
                }
              }}
              data-testid="event-inbox-side-prev"
            >
              <ChevronUpIcon size={16} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!navigation.nextId}
              aria-label={t('eventInbox.side.next')}
              title={`${t('eventInbox.side.next')} (Alt+↓)`}
              onClick={() => {
                if (navigation.nextId) {
                  onSelectEventId(navigation.nextId);
                }
              }}
              data-testid="event-inbox-side-next"
            >
              <ChevronDownIcon size={16} aria-hidden="true" />
            </Button>
            {card ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('eventInbox.side.openFull')}
                title={t('eventInbox.side.openFull')}
                onClick={() =>
                  onOpenSessionFull(
                    card.sessionId,
                    isStandalone ? undefined : card.workspaceCwd,
                    sessionContext,
                  )
                }
                data-testid="event-inbox-side-open-full"
              >
                <ArrowUpRightIcon size={16} aria-hidden="true" />
              </Button>
            ) : null}
            {!narrow ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('eventInbox.side.close')}
                title={`${t('eventInbox.side.close')} (Esc)`}
                onClick={onClose}
                data-testid="event-inbox-side-close"
              >
                <XIcon size={16} aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>

        <div
          className={`${styles.contextBar} ${contextToneClass}`}
          data-testid="event-inbox-side-context"
        >
          <div
            className={styles.contextLeft}
            data-testid="event-inbox-side-summary"
          >
            <Badge
              variant={
                isResolved
                  ? 'secondary'
                  : item.severity === 'p0'
                    ? 'destructive'
                    : 'outline'
              }
            >
              {isResolved
                ? t(
                    resolvedReason === 'acked'
                      ? 'eventInbox.resolved.acked'
                      : 'eventInbox.resolved.auto_resolved',
                  )
                : t(`eventInbox.severity.${item.severity}`)}
            </Badge>
            <span
              className={styles.contextHeadline}
              data-testid="event-inbox-side-summary-headline"
            >
              {isResolved ? t('eventInbox.side.eventResolvedBanner') : headline}
            </span>
            {detailChip && !isResolved ? (
              <Badge variant="secondary">{detailChip}</Badge>
            ) : null}
          </div>

          <div className={styles.contextOps} data-testid="event-inbox-side-ops">
            {item.ackable && !isResolved ? (
              <Button
                type="button"
                size="xs"
                variant="default"
                onClick={() => onDoneAndNext(item)}
                title={t('eventInbox.side.doneAndNextHint')}
                data-testid="event-inbox-done-and-next"
              >
                <CheckIcon size={12} aria-hidden="true" />
                <span>{t('eventInbox.side.doneAndNext')}</span>
              </Button>
            ) : null}
            {card && actionCapabilities?.cancel ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={actionBusy}
                onClick={() => onSessionMutation(item, 'cancel')}
                data-testid="event-inbox-side-stop"
              >
                <SquareIcon size={11} aria-hidden="true" />
                <span>{t('eventInbox.side.stop')}</span>
              </Button>
            ) : null}
            {card && actionCapabilities?.release ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={actionBusy}
                onClick={() => onSessionMutation(item, 'release')}
                data-testid="event-inbox-side-release"
              >
                <PowerOffIcon size={12} aria-hidden="true" />
                <span>{t('eventInbox.side.release')}</span>
              </Button>
            ) : null}
            {embedCheck?.ok && archiveButton}
            {actionCapabilities?.delete && (
              <InboxDeleteMenu
                busy={actionBusy}
                remove={() => onSessionMutation(item, 'delete')}
              />
            )}
            {item.ackable && !isResolved ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => onAck(item)}
                title={t('eventInbox.side.ackHint')}
                data-testid="event-inbox-side-ack"
              >
                <span>{t('eventInbox.side.ack')}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {actionError ? (
          <div
            className={styles.actionError}
            role="alert"
            data-testid="event-inbox-side-error"
          >
            {actionError}
          </div>
        ) : null}
      </header>

      {banner}
      <div className={`${styles.body} ${narrow ? styles.bodyNarrow : ''}`}>
        {renderEmbeddedBody()}
      </div>
    </section>
  );
}
