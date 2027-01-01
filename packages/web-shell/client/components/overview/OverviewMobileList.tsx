/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  RowSelectionState,
  Table as TanStackTable,
} from '@tanstack/react-table';
import type {
  DaemonSessionGroupPresetColor,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  ArchiveIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleHelpIcon,
  Clock3Icon,
  CornerDownRightIcon,
  CpuIcon,
  DownloadIcon,
  FolderSymlinkIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  InfoIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PowerOffIcon,
  ShieldQuestionIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { workspaceLabelForCwd } from '../../utils/workspace';
import { SessionPrBadge, openableSessionPrs } from '../SessionPrBadge';
import {
  SessionDetailsContent,
  type SessionDetailsContentProps,
} from '../sidebar/SessionDetailsTooltip';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from '../ui/drawer';
import { Input } from '../ui/input';
import {
  getSessionIdentity,
  isCancellableCard,
  isLiveVoiceCard,
  isStackBlockingCard,
  openSessionContext,
  type OverviewDisplayRow,
  type OverviewPrSummary,
  type SessionCard,
  type SessionCardStatus,
} from './overview-model';
import type { ModelRow } from './overview-model-switch';
import {
  formatPrSummaryLabel,
  OverviewGroupBadges,
} from './OverviewProgressBadges';
import { OverviewStackBadge } from './OverviewStackBadge';
import { useStableMobileRowOrder } from './use-stable-mobile-row-order';
import styles from './OverviewMobileList.module.css';

// Stay above dialogs while open, then drop behind modal dialogs and release
// pointer events as soon as the closing transition begins so handed-off
// AlertDialog / BindSessionPrDialog / Details Drawer controls work immediately.
const SHEET_Z_CLASS =
  'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+2)] data-[state=closed]:z-[calc(var(--web-shell-dialog-backdrop-z-index,50)-1)] data-[state=closed]:pointer-events-none';

function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

function colorDotClass(
  color: DaemonSessionGroupPresetColor,
): string | undefined {
  switch (color) {
    case 'red':
      return styles.colorRed;
    case 'orange':
      return styles.colorOrange;
    case 'yellow':
      return styles.colorYellow;
    case 'green':
      return styles.colorGreen;
    case 'blue':
      return styles.colorBlue;
    case 'purple':
      return styles.colorPurple;
    default:
      return undefined;
  }
}

function statusPillToneClass(status: SessionCardStatus): string {
  switch (status) {
    case 'error':
      return styles.progressPillError;
    case 'needsApproval':
    case 'askUserQuestion':
      return styles.progressPillWarning;
    case 'running':
      return styles.progressPillInfo;
    default:
      return styles.progressPillMuted;
  }
}

function prSummaryToneClass(summary: OverviewPrSummary): string {
  switch (summary.kind) {
    case 'conflict':
    case 'failingCi':
    case 'failingVerification':
    case 'changesRequested':
      return styles.progressPillError;
    case 'unresolvedThreads':
    case 'behind':
    case 'mergeBlocked':
      return styles.progressPillWarning;
    case 'mergeReady':
    case 'merged':
      return styles.progressPillSuccess;
    case 'pendingCi':
      return styles.progressPillMuted;
  }
}

export type OverviewMobileDetailsProps = Pick<
  SessionDetailsContentProps,
  | 'session'
  | 'workspaceLabel'
  | 'readOnly'
  | 'onRefreshPr'
  | 'prActions'
  | 'label'
  | 'time'
  | 'completedUnread'
>;

export interface OverviewMobileListProps {
  table: TanStackTable<OverviewDisplayRow>;
  visibleLimit?: number;
  footer?: ReactNode;
  emptyContent: ReactNode;
  activeIdentity: string | null;
  cardsById?: ReadonlyMap<string, SessionCard>;
  registeredWorkspaces?: readonly DaemonWorkspaceCapability[];
  modelEnabled: boolean;
  modelRows: ReadonlyMap<string, ModelRow>;
  editingIdentity?: string;
  editingName: string;
  onEditingNameChange: (value: string) => void;
  onSaveRename: () => void;
  onCancelRename: () => void;
  busyIds: ReadonlySet<string>;
  restoringIds: ReadonlySet<string>;
  batchBusy: boolean;
  selectionMode?: boolean;
  restoreWorktreeEnabled: boolean;
  sessionMetadataEnabled: boolean;
  exportEnabled: boolean;
  isCurrentCard: (card: SessionCard) => boolean;
  isAmbiguousLiveCard: (card: SessionCard) => boolean;
  canArchiveCard: (card: SessionCard) => boolean;
  canDeleteCard: (card: SessionCard) => boolean;
  canCancelCard: (card: SessionCard) => boolean;
  canReleaseCard: (card: SessionCard) => boolean;
  canRenameCard: (card: SessionCard) => boolean;
  canExportCard: (card: SessionCard) => boolean;
  canMoveCard?: (card: SessionCard) => boolean;
  isMoveCardRunning?: (card: SessionCard) => boolean;
  onOpenSession: (card: SessionCard) => void;
  onToggleGroupExpanded: (identity: string) => void;
  onEnterGroupSelection?: (selection: RowSelectionState) => void;
  onRestoreWorktree: (card: SessionCard) => void;
  onStartRename: (card: SessionCard) => void;
  onStartBindPr: (card: SessionCard) => void;
  onExport: (card: SessionCard) => void;
  onRequestMove?: (
    card: SessionCard,
    restoreFocusTarget?: HTMLElement | null,
  ) => void;
  onRequestControl: (mutation: 'cancel' | 'release', card: SessionCard) => void;
  onRequestArchive: (card: SessionCard) => void;
  onRequestDelete: (card: SessionCard) => void;
  getSessionDetailsProps: (card: SessionCard) => OverviewMobileDetailsProps;
}

export function OverviewMobileList({
  table,
  visibleLimit,
  footer,
  emptyContent,
  activeIdentity,
  cardsById,
  registeredWorkspaces,
  modelEnabled,
  modelRows,
  editingIdentity,
  editingName,
  onEditingNameChange,
  onSaveRename,
  onCancelRename,
  busyIds,
  restoringIds,
  batchBusy,
  selectionMode = false,
  restoreWorktreeEnabled,
  sessionMetadataEnabled,
  exportEnabled,
  isCurrentCard,
  isAmbiguousLiveCard,
  canArchiveCard,
  canDeleteCard,
  canCancelCard,
  canReleaseCard,
  canRenameCard,
  canExportCard,
  canMoveCard,
  isMoveCardRunning,
  onOpenSession,
  onToggleGroupExpanded,
  onEnterGroupSelection,
  onRestoreWorktree,
  onStartRename,
  onStartBindPr,
  onExport,
  onRequestMove,
  onRequestControl,
  onRequestArchive,
  onRequestDelete,
  getSessionDetailsProps,
}: OverviewMobileListProps) {
  const { t } = useI18n();
  const rows =
    visibleLimit !== undefined &&
    typeof table.getPrePaginationRowModel === 'function'
      ? table.getPrePaginationRowModel().rows.slice(0, visibleLimit)
      : table.getRowModel().rows;
  const { orderedRows, listRef, releaseOrderFreeze } =
    useStableMobileRowOrder(rows);
  const [actionMenuIdentity, setActionMenuIdentity] = useState<string | null>(
    null,
  );
  const [detailsIdentity, setDetailsIdentity] = useState<string | null>(null);
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const detailsTriggerRef = useRef<HTMLElement | null>(null);
  const actionContentRef = useRef<HTMLDivElement | null>(null);
  const detailsContentRef = useRef<HTMLDivElement | null>(null);
  const pendingActionCloseRef = useRef<(() => void) | null>(null);
  const actionReturnFocusRef = useRef(true);
  const detailsReturnFocusRef = useRef(true);
  const lastActionCardRef = useRef<SessionCard | null>(null);
  const lastDetailsLabelRef = useRef('');

  const actionMenuRow = actionMenuIdentity
    ? rows.find((row) => row.id === actionMenuIdentity)
    : undefined;
  const detailsRow = detailsIdentity
    ? rows.find((row) => row.id === detailsIdentity)
    : undefined;
  const actionMenuOpen = Boolean(actionMenuRow);
  const detailsOpen = Boolean(detailsRow);

  if (actionMenuRow) {
    lastActionCardRef.current = actionMenuRow.original.card;
  }
  if (detailsRow) {
    lastDetailsLabelRef.current = detailsRow.original.card.label;
  }

  useEffect(() => {
    if (actionMenuIdentity && !actionMenuRow) {
      setActionMenuIdentity(null);
    }
  }, [actionMenuIdentity, actionMenuRow]);

  useEffect(() => {
    if (detailsIdentity && !detailsRow) {
      setDetailsIdentity(null);
    }
  }, [detailsIdentity, detailsRow]);

  const flushActionMenuClose = useCallback(() => {
    const pending = pendingActionCloseRef.current;
    const trigger = actionTriggerRef.current;
    pendingActionCloseRef.current = null;
    if (pending) {
      actionTriggerRef.current = null;
      pending();
      return;
    }
    actionTriggerRef.current = null;
    if (actionReturnFocusRef.current && trigger?.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    if (actionMenuOpen) {
      actionReturnFocusRef.current = true;
      return undefined;
    }
    if (pendingActionCloseRef.current || actionTriggerRef.current) {
      const timer = window.setTimeout(flushActionMenuClose, 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [actionMenuOpen, flushActionMenuClose]);

  const flushDetailsClose = useCallback(() => {
    const trigger = detailsTriggerRef.current;
    detailsTriggerRef.current = null;
    if (detailsReturnFocusRef.current && trigger?.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    if (detailsOpen) {
      detailsReturnFocusRef.current = true;
      return undefined;
    }
    if (detailsTriggerRef.current) {
      const timer = window.setTimeout(flushDetailsClose, 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [detailsOpen, flushDetailsClose]);

  const openActionMenu = (identity: string, trigger: HTMLElement) => {
    if (editingIdentity) {
      onCancelRename();
    }
    pendingActionCloseRef.current = null;
    actionTriggerRef.current = trigger;
    setActionMenuIdentity(identity);
  };

  const runMenuAction = (action: () => void) => {
    actionReturnFocusRef.current = false;
    pendingActionCloseRef.current = action;
    setActionMenuIdentity(null);
  };

  const resolveWorkspaceText = (card: SessionCard): string =>
    openSessionContext(card)
      ? t('sidebar.noWorkspace')
      : workspaceLabelForCwd(card.workspaceCwd, registeredWorkspaces);

  const liveActionCard = actionMenuRow?.original.card;
  const displayedActionCard = liveActionCard ?? lastActionCardRef.current;
  const actionMetaText = displayedActionCard
    ? [resolveWorkspaceText(displayedActionCard), displayedActionCard.gitBranch]
        .filter(Boolean)
        .join(' · ')
    : '';
  const detailsCard = detailsRow?.original.card;
  const detailsContentProps = detailsCard
    ? getSessionDetailsProps(detailsCard)
    : null;

  const renderActionMenuItems = () => {
    if (!displayedActionCard) return null;
    const card = displayedActionCard;
    const identity = getSessionIdentity(card);
    const busy = busyIds.has(identity);
    const canArchive = canArchiveCard(card);
    const canDelete = canDeleteCard(card);
    const canRename = canRenameCard(card);
    const canExport = canExportCard(card);
    const showStopControl = isCancellableCard(card) && !isLiveVoiceCard(card);
    const showReleaseControl =
      !showStopControl &&
      card.isLive &&
      !isCurrentCard(card) &&
      !isLiveVoiceCard(card);
    const canCancel = canCancelCard(card);
    const canRelease = canReleaseCard(card);
    const controlUnavailableTitle = isAmbiguousLiveCard(card)
      ? t('sessionsOverview.ambiguousSessionUnavailable')
      : t('sessionsOverview.actionUnavailable');
    const showRename = isCurrentCard(card) || sessionMetadataEnabled;
    const showBindPr = showRename && !openSessionContext(card);
    const showExport = exportEnabled;

    const renderActionButton = ({
      key,
      icon,
      label,
      disabled,
      title,
      disabledReason,
      destructive,
      dataAttr,
      onClick,
    }: {
      key: string;
      icon: ReactNode;
      label: string;
      disabled?: boolean;
      title?: string;
      disabledReason?: string;
      destructive?: boolean;
      dataAttr?: Record<string, string>;
      onClick: () => void;
    }) => (
      <button
        key={key}
        type="button"
        disabled={disabled}
        title={title}
        className={cx(
          'min-h-11',
          styles.sheetActionButton,
          disabledReason && styles.sheetActionButtonWithReason,
          destructive && styles.sheetActionDestructive,
        )}
        onClick={() => {
          if (!liveActionCard || disabled) return;
          onClick();
        }}
        {...dataAttr}
      >
        <span className={styles.sheetActionIcon}>{icon}</span>
        <span className={styles.sheetActionText}>
          <span>{label}</span>
          {disabledReason && (
            <span
              className={styles.sheetActionReason}
              data-web-shell-action-disabled-reason
            >
              {disabledReason}
            </span>
          )}
        </span>
      </button>
    );

    const stopDisabled = batchBusy || busy || !canCancel;
    const releaseDisabled = batchBusy || busy || !canRelease;
    const renameDisabled = batchBusy || busy || !canRename;
    const exportDisabled = batchBusy || busy || !canExport;

    return (
      <>
        <div className={styles.sheetActionGroup} role="group">
          {renderActionButton({
            key: 'details',
            icon: <InfoIcon className="size-4" aria-hidden="true" />,
            label: t('sidebar.sessionDetails'),
            dataAttr: { 'data-web-shell-session-details': '' },
            onClick: () => {
              const targetIdentity = getSessionIdentity(liveActionCard!);
              const trigger = actionTriggerRef.current;
              runMenuAction(() => {
                detailsTriggerRef.current = trigger;
                setDetailsIdentity(targetIdentity);
              });
            },
          })}
          {showStopControl &&
            renderActionButton({
              key: 'stop',
              icon: (
                <SquareIcon
                  className="size-4 text-destructive"
                  aria-hidden="true"
                />
              ),
              label: t('sessionsOverview.stopTurn'),
              disabled: stopDisabled,
              title: canCancel
                ? t('sessionsOverview.stopTurnHint')
                : controlUnavailableTitle,
              disabledReason: !canCancel ? controlUnavailableTitle : undefined,
              dataAttr: { 'data-web-shell-session-stop': '' },
              onClick: () =>
                runMenuAction(() =>
                  onRequestControl('cancel', liveActionCard!),
                ),
            })}
          {showReleaseControl &&
            renderActionButton({
              key: 'release',
              icon: <PowerOffIcon className="size-4" aria-hidden="true" />,
              label: t('sessionsOverview.releaseSession'),
              disabled: releaseDisabled,
              title: canRelease
                ? t('sessionsOverview.releaseSessionHint')
                : controlUnavailableTitle,
              disabledReason: !canRelease ? controlUnavailableTitle : undefined,
              dataAttr: { 'data-web-shell-session-release': '' },
              onClick: () =>
                runMenuAction(() =>
                  onRequestControl('release', liveActionCard!),
                ),
            })}
          {showRename &&
            renderActionButton({
              key: 'rename',
              icon: <PencilIcon className="size-4" aria-hidden="true" />,
              label: t('sidebar.rename'),
              disabled: renameDisabled,
              title: canRename
                ? t('sidebar.rename')
                : t('sessionsOverview.actionUnavailable'),
              disabledReason: !canRename
                ? t('sessionsOverview.actionUnavailable')
                : undefined,
              onClick: () =>
                runMenuAction(() => onStartRename(liveActionCard!)),
            })}
          {showBindPr &&
            renderActionButton({
              key: 'bindPr',
              icon: (
                <GitPullRequestIcon className="size-4" aria-hidden="true" />
              ),
              label: t('sessionsOverview.bindPr'),
              disabled: renameDisabled,
              title: canRename
                ? t('sessionsOverview.bindPr')
                : t('sessionsOverview.actionUnavailable'),
              disabledReason: !canRename
                ? t('sessionsOverview.actionUnavailable')
                : undefined,
              onClick: () =>
                runMenuAction(() => onStartBindPr(liveActionCard!)),
            })}
          {showExport &&
            renderActionButton({
              key: 'export',
              icon: <DownloadIcon className="size-4" aria-hidden="true" />,
              label: t('sidebar.export'),
              disabled: exportDisabled,
              title: canExport
                ? t('sidebar.export')
                : t('sessionsOverview.actionUnavailable'),
              disabledReason: !canExport
                ? t('sessionsOverview.actionUnavailable')
                : undefined,
              onClick: () => runMenuAction(() => onExport(liveActionCard!)),
            })}
          {onRequestMove &&
            canMoveCard?.(card) &&
            renderActionButton({
              key: 'move',
              icon: <FolderSymlinkIcon className="size-4" aria-hidden="true" />,
              label: t('sidebar.moveToWorkspace'),
              disabled: batchBusy || busy || Boolean(isMoveCardRunning?.(card)),
              title: isMoveCardRunning?.(card)
                ? t('sidebar.moveRunningDisabled')
                : t('sidebar.moveToWorkspace'),
              disabledReason: isMoveCardRunning?.(card)
                ? t('sidebar.moveRunningDisabled')
                : undefined,
              dataAttr: { 'data-web-shell-session-move': '' },
              onClick: () => {
                const restoreFocusTarget = actionTriggerRef.current;
                runMenuAction(() =>
                  onRequestMove(liveActionCard!, restoreFocusTarget),
                );
              },
            })}
          {canArchive &&
            renderActionButton({
              key: 'archive',
              icon: <ArchiveIcon className="size-4" aria-hidden="true" />,
              label: t('sidebar.archive'),
              disabled: batchBusy || busy,
              onClick: () =>
                runMenuAction(() => onRequestArchive(liveActionCard!)),
            })}
        </div>
        {canDelete && (
          <>
            <div className={styles.sheetDivider} role="separator" />
            <div className={styles.sheetActionGroup} role="group">
              {renderActionButton({
                key: 'delete',
                icon: <Trash2Icon className="size-4" aria-hidden="true" />,
                label: t('sidebar.delete'),
                disabled: batchBusy || busy,
                destructive: true,
                onClick: () =>
                  runMenuAction(() => onRequestDelete(liveActionCard!)),
              })}
            </div>
          </>
        )}
      </>
    );
  };

  return (
    <>
      {rows.length === 0 ? (
        <div className={styles.emptyState} data-web-shell-overview-mobile-list>
          {emptyContent}
        </div>
      ) : (
        <>
          <ul
            ref={listRef}
            className={styles.list}
            data-web-shell-overview-mobile-list
            onMouseDownCapture={(event) => {
              const target = event.target as HTMLElement;
              if (
                editingIdentity &&
                event.button === 0 &&
                target.closest('[data-web-shell-overview-mobile-row]') &&
                !target.closest('input')
              ) {
                event.preventDefault();
              }
            }}
          >
            {orderedRows.map((row) => {
              const {
                card,
                depth,
                isGroupParent,
                isExpanded,
                groupKind,
                childAggregate,
                groupMembers,
                isOrphanChild,
              } = row.original;
              const identity = row.id;
              const isSelected = row.getIsSelected();
              const isActive = activeIdentity === identity;
              const isEditing = editingIdentity === identity;
              const isStandalone = Boolean(openSessionContext(card));
              const workspaceText = resolveWorkspaceText(card);
              const hasOpenablePrs =
                openableSessionPrs(card.prs ?? []).length > 0;
              const currentModel = modelEnabled
                ? modelRows.get(identity)?.current
                : undefined;
              const relativeTime = card.updatedAt
                ? formatRelativeTime(card.updatedAt, t)
                : '';
              const waitingUpstreamCount =
                card.stackImpact?.blockedUpstreamCount ?? 0;
              const downstreamCount = card.stackImpact?.downstreamCount ?? 0;
              const showDownstreamImpact =
                downstreamCount > 0 &&
                isStackBlockingCard(card) &&
                !(isGroupParent && groupKind === 'stack');
              const showThirdRow =
                card.status !== 'idle' ||
                card.pendingPromptCount > 0 ||
                card.hasRunningBackgroundTasks ||
                Boolean(card.prSummary) ||
                Boolean(childAggregate) ||
                Boolean(card.worktree?.worktreeRemoved) ||
                Boolean(groupMembers) ||
                waitingUpstreamCount > 0 ||
                showDownstreamImpact;
              const hasWorkspace = Boolean(workspaceText);
              const hasBeforeBranch = hasWorkspace || hasOpenablePrs;
              const hasBeforeModel = hasBeforeBranch || Boolean(card.gitBranch);

              return (
                <li
                  key={identity}
                  className={cx(
                    styles.row,
                    isSelected && !isActive && styles.selectedRow,
                    isActive && styles.activeRow,
                  )}
                  data-web-shell-overview-mobile-row
                  data-web-shell-overview-row-id={identity}
                  data-state={isSelected ? 'selected' : undefined}
                  data-active={isActive ? 'true' : undefined}
                  onClick={() => {
                    if (
                      editingIdentity ||
                      window.getSelection()?.isCollapsed === false
                    ) {
                      return;
                    }
                    if (selectionMode) {
                      row.toggleSelected(!isSelected);
                      return;
                    }
                    onOpenSession(card);
                  }}
                >
                  {selectionMode && (
                    <div
                      className={styles.checkboxCell}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <Checkbox
                        className={styles.checkbox}
                        checked={isSelected}
                        onCheckedChange={(value) => row.toggleSelected(!!value)}
                        aria-label={t('sessionsOverview.selectSession', {
                          name: card.label,
                        })}
                      />
                    </div>
                  )}

                  <div
                    className={cx(
                      styles.main,
                      depth === 1 && styles.childDepth1,
                      depth >= 2 && styles.childDepth2,
                    )}
                    data-web-shell-overview-child-row={
                      depth > 0 ? 'true' : undefined
                    }
                  >
                    <div className={styles.titleRow}>
                      {isGroupParent && (
                        <span className={styles.leadingSlot}>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            className={cx(
                              'size-11 shrink-0 text-muted-foreground hover:text-foreground',
                              styles.groupExpandButton,
                            )}
                            aria-expanded={isExpanded}
                            aria-label={t(
                              isExpanded
                                ? 'sessionsOverview.collapseGroup'
                                : 'sessionsOverview.expandGroup',
                              { name: card.label },
                            )}
                            data-web-shell-overview-group-expand
                            onClick={(event) => {
                              event.stopPropagation();
                              releaseOrderFreeze();
                              onToggleGroupExpanded(identity);
                            }}
                          >
                            {isExpanded ? (
                              <ChevronDownIcon
                                className="size-3.5"
                                aria-hidden="true"
                              />
                            ) : (
                              <ChevronRightIcon
                                className="size-3.5"
                                aria-hidden="true"
                              />
                            )}
                          </Button>
                        </span>
                      )}

                      {depth > 0 && (
                        <span className={styles.leadingSlot}>
                          <CornerDownRightIcon
                            className="size-3 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        </span>
                      )}

                      {isEditing ? (
                        <>
                          {card.color && (
                            <span className={styles.leadingSlot}>
                              <span
                                className={cx(
                                  styles.colorDot,
                                  colorDotClass(card.color),
                                )}
                                aria-hidden="true"
                              />
                            </span>
                          )}
                          <form
                            className={styles.renameForm}
                            onClick={(event) => event.stopPropagation()}
                            onKeyDown={(event) => event.stopPropagation()}
                            onSubmit={(event) => {
                              event.preventDefault();
                              onSaveRename();
                            }}
                          >
                            <Input
                              autoFocus
                              value={editingName}
                              onChange={(event) =>
                                onEditingNameChange(event.target.value)
                              }
                              onBlur={onCancelRename}
                              onKeyDown={(event) => {
                                if (event.key === 'Escape') {
                                  event.preventDefault();
                                  onCancelRename();
                                }
                              }}
                              aria-label={`${t('sidebar.rename')}: ${card.label}`}
                              maxLength={256}
                              className={styles.renameInput}
                            />
                          </form>
                        </>
                      ) : (
                        <>
                          {card.status !== 'idle' && (
                            <span className={styles.leadingSlot}>
                              <span
                                className={cx(
                                  'inline-flex shrink-0',
                                  card.status === 'error'
                                    ? styles.errorText
                                    : styles.attention,
                                )}
                                data-web-shell-session-status-cue={card.status}
                                aria-hidden="true"
                                title={t(
                                  `sessionsOverview.status.${card.status}`,
                                )}
                              >
                                {card.status === 'running' ? (
                                  <span
                                    className={styles.loading}
                                    aria-hidden="true"
                                  />
                                ) : card.status === 'needsApproval' ? (
                                  <ShieldQuestionIcon
                                    className="size-3.5"
                                    aria-hidden="true"
                                  />
                                ) : card.status === 'error' ? (
                                  <AlertCircleIcon
                                    className="size-3.5"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <CircleHelpIcon
                                    className="size-3.5"
                                    aria-hidden="true"
                                  />
                                )}
                              </span>
                            </span>
                          )}

                          {card.color && (
                            <span className={styles.leadingSlot}>
                              <span
                                className={cx(
                                  styles.colorDot,
                                  colorDotClass(card.color),
                                )}
                                aria-hidden="true"
                              />
                            </span>
                          )}

                          <div className={styles.titleWrap}>
                            <button
                              type="button"
                              className={styles.titleButton}
                              data-web-shell-session-title
                              aria-current={isActive ? 'true' : undefined}
                              onClick={(event) => {
                                event.stopPropagation();
                                if (
                                  event.detail > 0 &&
                                  window.getSelection()?.isCollapsed === false
                                ) {
                                  return;
                                }
                                if (selectionMode) {
                                  row.toggleSelected(!isSelected);
                                  return;
                                }
                                onOpenSession(card);
                              }}
                            >
                              <span className={styles.titleText}>
                                {card.label}
                              </span>
                            </button>
                            {card.isCurrent && (
                              <Badge
                                variant="secondary"
                                className={cx(
                                  styles.badge,
                                  styles.currentBadge,
                                )}
                              >
                                {t('sessionsOverview.current')}
                              </Badge>
                            )}
                            {card.stack && cardsById && (
                              <OverviewStackBadge
                                stack={card.stack}
                                groupMembers={
                                  groupKind === 'stack'
                                    ? groupMembers
                                    : undefined
                                }
                                currentSessionId={card.sessionId}
                                cardsById={cardsById}
                                onOpenCard={onOpenSession}
                                t={t}
                              />
                            )}
                            {isOrphanChild && (
                              <Badge
                                variant="outline"
                                className={cx(
                                  styles.badge,
                                  'font-normal text-muted-foreground',
                                )}
                                data-web-shell-overview-orphan-child
                              >
                                {t('sessionsOverview.subsessionBadge')}
                              </Badge>
                            )}
                          </div>
                        </>
                      )}
                    </div>

                    <div className={styles.metaRow}>
                      <div className={styles.metaLeft}>
                        {workspaceText && (
                          <span
                            className={styles.metaWorkspace}
                            data-web-shell-session-workspace
                            title={
                              isStandalone
                                ? t('sidebar.noWorkspace')
                                : card.workspaceCwd
                            }
                          >
                            {workspaceText}
                          </span>
                        )}
                        {hasOpenablePrs && (
                          <>
                            {hasWorkspace && (
                              <span
                                className={styles.metaSep}
                                aria-hidden="true"
                              >
                                ·
                              </span>
                            )}
                            <span className={styles.metaPrBadge}>
                              <SessionPrBadge
                                prs={card.prs ?? []}
                                sessionId={card.sessionId}
                                workspaceCwd={
                                  isStandalone ? undefined : card.workspaceCwd
                                }
                                watchIconOnly
                              />
                            </span>
                          </>
                        )}
                        {card.gitBranch && (
                          <>
                            {hasBeforeBranch && (
                              <span
                                className={styles.metaSep}
                                aria-hidden="true"
                              >
                                ·
                              </span>
                            )}
                            <span
                              className={styles.metaTruncate}
                              data-web-shell-session-git
                              title={card.gitBranch}
                            >
                              {card.gitBranch}
                            </span>
                          </>
                        )}
                        {currentModel?.model && (
                          <>
                            {hasBeforeModel && (
                              <span
                                className={styles.metaSep}
                                aria-hidden="true"
                              >
                                ·
                              </span>
                            )}
                            <span
                              className={styles.metaModel}
                              data-web-shell-overview-mobile-model
                              title={
                                currentModel.channel
                                  ? `${currentModel.model} · ${currentModel.channel}`
                                  : currentModel.model
                              }
                            >
                              {currentModel.model}
                            </span>
                          </>
                        )}
                      </div>
                      {relativeTime && (
                        <span
                          className={styles.relativeTime}
                          data-web-shell-overview-mobile-time
                        >
                          {relativeTime}
                        </span>
                      )}
                    </div>

                    {showThirdRow && (
                      <div
                        className={styles.signalRow}
                        data-web-shell-overview-mobile-signals
                      >
                        {card.status !== 'idle' && (
                          <span
                            className={cx(
                              styles.progressPill,
                              statusPillToneClass(card.status),
                            )}
                            data-web-shell-session-status={card.status}
                            data-web-shell-overview-mobile-status={card.status}
                            title={t(`sessionsOverview.status.${card.status}`)}
                          >
                            {t(`sessionsOverview.status.${card.status}`)}
                          </span>
                        )}
                        {card.pendingPromptCount > 0 && (
                          <span
                            className={cx(
                              styles.progressPill,
                              styles.progressPillWarning,
                            )}
                            data-web-shell-overview-mobile-queued={
                              card.pendingPromptCount
                            }
                          >
                            <Clock3Icon
                              className="size-2.5 shrink-0"
                              aria-hidden="true"
                            />
                            {t('sessionsOverview.progress.queued', {
                              count: card.pendingPromptCount,
                            })}
                          </span>
                        )}
                        {card.hasRunningBackgroundTasks && (
                          <span
                            className={cx(
                              styles.progressPill,
                              styles.progressPillInfo,
                            )}
                            data-web-shell-overview-mobile-background="true"
                          >
                            <CpuIcon
                              className="size-2.5 shrink-0"
                              aria-hidden="true"
                            />
                            {t('sessionsOverview.progress.background')}
                          </span>
                        )}
                        {card.prSummary && (
                          <span
                            className={cx(
                              styles.progressPill,
                              prSummaryToneClass(card.prSummary),
                            )}
                            data-web-shell-overview-mobile-pr={
                              card.prSummary.kind
                            }
                          >
                            {card.prSummary.kind === 'merged' ? (
                              <GitMergeIcon
                                className="size-2.5 shrink-0"
                                aria-hidden="true"
                              />
                            ) : (
                              <GitPullRequestIcon
                                className="size-2.5 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            {formatPrSummaryLabel(card.prSummary, t)}
                          </span>
                        )}
                        {childAggregate && (
                          <OverviewGroupBadges
                            aggregate={childAggregate}
                            groupKind={groupKind}
                            t={t}
                            mobile
                          />
                        )}
                        {waitingUpstreamCount > 0 && (
                          <span
                            className={cx(
                              styles.progressPill,
                              styles.progressPillMuted,
                            )}
                            data-web-shell-overview-waiting-upstream={
                              waitingUpstreamCount
                            }
                          >
                            {t('sessionsOverview.waitingUpstream')}
                          </span>
                        )}
                        {showDownstreamImpact && (
                          <span
                            className={cx(
                              styles.progressPill,
                              styles.progressPillMuted,
                            )}
                            data-web-shell-overview-downstream-impact={
                              downstreamCount
                            }
                          >
                            {t('sessionsOverview.downstreamImpactCount', {
                              count: downstreamCount,
                            })}
                          </span>
                        )}
                        {card.worktree?.worktreeRemoved && (
                          <span
                            className="inline-flex shrink-0 items-center"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              className={cx(
                                'shrink-0',
                                styles.signalActionButton,
                              )}
                              data-web-shell-session-restore-worktree
                              title={
                                card.worktree.canRestore === true
                                  ? t('sessionsOverview.restoreWorktree')
                                  : t(
                                      'sessionsOverview.restoreWorktreeUnavailable',
                                    )
                              }
                              aria-label={
                                card.worktree.canRestore === true
                                  ? t('sessionsOverview.restoreWorktree')
                                  : t(
                                      'sessionsOverview.restoreWorktreeUnavailable',
                                    )
                              }
                              aria-busy={
                                restoringIds.has(identity) || undefined
                              }
                              disabled={
                                batchBusy ||
                                busyIds.has(identity) ||
                                restoringIds.has(identity) ||
                                !restoreWorktreeEnabled ||
                                card.worktree.canRestore !== true
                              }
                              onClick={() => onRestoreWorktree(card)}
                            >
                              {restoringIds.has(identity)
                                ? t('sessionsOverview.restoringWorktree')
                                : t('sessionsOverview.restoreWorktree')}
                            </Button>
                          </span>
                        )}
                        {groupMembers && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className={cx(
                              'shrink-0',
                              styles.signalActionButton,
                            )}
                            aria-label={`${t('sessionsOverview.selectGroup')}: ${card.label}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              const selection = Object.fromEntries(
                                groupMembers.map((member) => [
                                  getSessionIdentity(member),
                                  true,
                                ]),
                              );
                              if (!selectionMode && onEnterGroupSelection) {
                                onEnterGroupSelection(selection);
                                return;
                              }
                              table.setRowSelection((prev) => ({
                                ...prev,
                                ...selection,
                              }));
                            }}
                          >
                            {t('sessionsOverview.selectGroup')}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>

                  {!selectionMode && (
                    <Button
                      type="button"
                      variant="ghost"
                      className={styles.moreButton}
                      aria-label={`${t('sidebar.moreActions')}: ${card.label}`}
                      title={t('sidebar.moreActions')}
                      aria-haspopup="dialog"
                      aria-expanded={actionMenuIdentity === identity}
                      data-web-shell-overview-row-actions
                      onClick={(event) => {
                        event.stopPropagation();
                        openActionMenu(identity, event.currentTarget);
                      }}
                    >
                      <MoreHorizontalIcon
                        className="size-4"
                        aria-hidden="true"
                      />
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          {footer}
        </>
      )}

      <Drawer
        open={actionMenuOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setActionMenuIdentity(null);
          }
        }}
        shouldScaleBackground={false}
      >
        <DrawerContent
          ref={actionContentRef}
          tabIndex={-1}
          {...(actionMetaText ? {} : { 'aria-describedby': undefined })}
          data-web-shell-overview-mobile-action-sheet=""
          overlayProps={{ className: SHEET_Z_CLASS }}
          style={{ touchAction: 'pan-y' }}
          className={cx(SHEET_Z_CLASS, styles.sheetContent)}
          onClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            actionContentRef.current?.focus({ preventScroll: true });
          }}
          onPointerDownOutside={() => {
            actionReturnFocusRef.current = false;
          }}
          onInteractOutside={() => {
            actionReturnFocusRef.current = false;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            flushActionMenuClose();
          }}
        >
          <div className={styles.sheetHeader}>
            <div className={styles.sheetHeaderText}>
              <DrawerTitle className={styles.sheetTitle}>
                {displayedActionCard?.label ?? t('sidebar.moreActions')}
              </DrawerTitle>
              {actionMetaText ? (
                <DrawerDescription className={styles.sheetMeta}>
                  {actionMetaText}
                </DrawerDescription>
              ) : null}
            </div>
            <Button
              type="button"
              variant="ghost"
              className={styles.sheetCloseButton}
              aria-label={t('common.close')}
              onClick={() => setActionMenuIdentity(null)}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <div className={styles.sheetBody} data-vaul-no-drag>
            {renderActionMenuItems()}
          </div>
        </DrawerContent>
      </Drawer>

      <Drawer
        open={detailsOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setDetailsIdentity(null);
          }
        }}
        shouldScaleBackground={false}
      >
        <DrawerContent
          ref={detailsContentRef}
          tabIndex={-1}
          data-web-shell-overview-mobile-details-sheet=""
          overlayProps={{ className: SHEET_Z_CLASS }}
          style={{ touchAction: 'pan-y' }}
          className={cx(SHEET_Z_CLASS, styles.sheetContent)}
          onClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            detailsContentRef.current?.focus({ preventScroll: true });
          }}
          onInteractOutside={(event) => {
            if (
              detailsContentRef.current?.querySelector(
                '[data-web-shell-session-pr-action-open="true"]',
              )
            ) {
              event.preventDefault();
              return;
            }
            detailsReturnFocusRef.current = false;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            flushDetailsClose();
          }}
        >
          <div className={styles.sheetHeader}>
            <div className={styles.sheetHeaderText}>
              <DrawerTitle className={styles.sheetTitle}>
                {detailsCard?.label ??
                  (lastDetailsLabelRef.current || t('sidebar.sessionDetails'))}
              </DrawerTitle>
              <DrawerDescription className={styles.sheetMeta}>
                {t('sidebar.sessionDetails')}
              </DrawerDescription>
            </div>
            <Button
              type="button"
              variant="ghost"
              className={styles.sheetCloseButton}
              aria-label={t('common.close')}
              onClick={() => setDetailsIdentity(null)}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <div className={styles.sheetBody} data-vaul-no-drag>
            {detailsOpen && detailsContentProps && (
              <SessionDetailsContent
                session={detailsContentProps.session}
                workspaceLabel={detailsContentProps.workspaceLabel}
                readOnly={detailsContentProps.readOnly}
                onRefreshPr={detailsContentProps.onRefreshPr}
                prActions={detailsContentProps.prActions}
                label={detailsContentProps.label}
                time={detailsContentProps.time}
                completedUnread={detailsContentProps.completedUnread}
                variant="sheet"
                resetSignal={detailsOpen}
                onActionTriggered={() => setDetailsIdentity(null)}
              />
            )}
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );
}
