import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  CalendarClockIcon,
  CornerUpLeftIcon,
  EllipsisIcon,
  FolderClosedIcon,
  GaugeIcon,
  Globe2Icon,
  LayoutListIcon,
  LayersIcon,
  PackageIcon,
  PanelRightIcon,
  QrCodeIcon,
} from 'lucide-react';
import { useInlineSessionRename } from '../hooks/useInlineSessionRename';
import { useI18n } from '../i18n';
import { useSharedNow } from '../hooks/useSharedNow';
import { formatCountdown } from './dialogs/scheduledTasksSchedule';
import styles from './ChatContextHeader.module.css';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

export interface ChatContextHeaderParentSession {
  label: string;
  /** False when the label is the generic fallback rather than a resolved name. */
  hasResolvedName?: boolean;
  onOpen?: () => void;
}

export interface ChatContextHeaderArtifactsEntry {
  artifactCount?: number;
  artifactsTabActive?: boolean;
  onOpenArtifacts?: () => void;
}

// The count and the opener are derived from one gate so an embedder never
// receives a count it cannot act on: the built-in header additionally requires
// both props, but the custom renderChatHeader contract does not. The entry
// toggles the right panel's artifacts list tab, independent of the environment
// panel.
export function buildArtifactsHeaderEntry(options: {
  visible: boolean;
  sessionId: string | undefined;
  activeArtifactPanelTabId: string | null | undefined;
  artifactCount: number;
  artifactCountHint: number | undefined;
  artifactPanelOpen: boolean;
  closeArtifactPanel: () => void;
  openArtifactsListPanel: (sessionId: string) => void;
}): ChatContextHeaderArtifactsEntry {
  if (!options.visible || !options.sessionId) return {};
  const sessionId = options.sessionId;
  return {
    // The live list wins once present; before it lands, the click-time hint
    // from the session-list summary shows the count early. The hook retires
    // the hint when authoritative data arrives.
    artifactCount:
      options.artifactCount > 0
        ? options.artifactCount
        : (options.artifactCountHint ?? 0),
    artifactsTabActive:
      options.activeArtifactPanelTabId === `artifacts:${sessionId}`,
    onOpenArtifacts: () => {
      if (options.artifactPanelOpen) {
        options.closeArtifactPanel();
      } else {
        options.openArtifactsListPanel(sessionId);
      }
    },
  };
}

interface ChatContextHeaderProps {
  content: ReactNode;
  /** Optional status content placed beside the title on wide layouts. */
  secondaryContent?: ReactNode;
  /** Parent session breadcrumb for derived child sessions; hidden when omitted. */
  parentSession?: ChatContextHeaderParentSession;
  /**
   * Stacked-session entry rendered beside the title, after the parent
   * breadcrumb when there is one; hidden when omitted.
   */
  stackEntry?: ReactNode;
  /** Names where the chat runs, beside the actions; hidden when omitted. */
  location?: ReactNode;
  /**
   * Workspace shown as the header's leading icon. Omitting it means the shell
   * has no workspace: the icon stays the same folder and only its tooltip says
   * so. In a session this icon always reports the workspace; the empty-state
   * header can defer to a visible composer workspace selector.
   */
  workspaceName?: string;
  /** Full workspace path, shown as the leading icon's hover tooltip. */
  workspacePath?: string;
  /** Marks the header workspace icon with a remote globe indicator when backed by a remote worker. */
  workspaceRemote?: boolean;
  /**
   * Hides the leading workspace icon when the new-task composer's workspace
   * selector is visible and already names the workspace.
   */
  hideWorkspaceIcon?: boolean;
  environmentOpen: boolean;
  environmentAvailable: boolean;
  /** Whether the panel holds an in-progress subagent or background task. */
  environmentRunning?: boolean;
  rightPanelOpen: boolean;
  rightPanelAvailable: boolean;
  onToggleEnvironment: () => void;
  onToggleRightPanel: () => void;
  /** Opens the current workspace file tree; informational when omitted. */
  onOpenFiles?: () => void;
  /** Opens the session token-usage panel; hidden when omitted. */
  onOpenTokenUsage?: () => void;
  /** Opens the session context panel; hidden when omitted. */
  onOpenContextUsage?: () => void;
  /** Session artifact count; the artifact entry shows when greater than 0. */
  artifactCount?: number;
  /** Toggles the right panel's artifacts list tab; hidden when omitted. */
  onOpenArtifacts?: () => void;
  /**
   * Whether the artifacts list tab is the active right-panel tab. With zero
   * artifacts the entry still renders as the close affordance only in that
   * case, not for unrelated open tabs.
   */
  artifactsTabActive?: boolean;
  /** Session scheduled task count (durable bound + session-scoped); shown when > 0. */
  scheduledTaskCount?: number;
  /** Count of enabled/active scheduled tasks in this session. */
  scheduledTaskActiveCount?: number;
  /** Earliest next fire timestamp (epoch ms) among active tasks. */
  scheduledTaskNextRunAt?: number | null;
  /** Opens the environment panel's scheduled-tasks section; hidden when omitted. */
  onOpenScheduledTasks?: () => void;
  compactActions?: boolean;
  renderMobileAccess?: (
    className: string,
    menu?: { anchor: HTMLButtonElement; close: () => void },
  ) => ReactNode;
  /** Renders an optional leading action button ahead of header actions. */
  renderLeadingAction?: (actionClassName: string) => ReactNode;
  /**
   * Makes a string `content` title renamable in place: a single click (or
   * Enter/Space on the focused title) opens an inline editor. Supplied only
   * by a caller whose title names `sessionId`; `rename` persists the name and
   * reports its own errors. Omitted, the title stays plain text.
   */
  titleRename?: {
    sessionId: string;
    rename: (displayName: string) => Promise<unknown>;
  };
}

export function ChatContextHeader({
  content,
  secondaryContent,
  parentSession,
  stackEntry,
  location,
  workspaceName,
  workspacePath,
  workspaceRemote = false,
  hideWorkspaceIcon,
  environmentOpen,
  environmentAvailable,
  environmentRunning,
  rightPanelOpen,
  rightPanelAvailable,
  onToggleEnvironment,
  onToggleRightPanel,
  onOpenFiles,
  onOpenTokenUsage,
  onOpenContextUsage,
  artifactCount,
  onOpenArtifacts,
  artifactsTabActive,
  scheduledTaskCount,
  scheduledTaskActiveCount,
  scheduledTaskNextRunAt,
  onOpenScheduledTasks,
  compactActions,
  renderMobileAccess,
  renderLeadingAction,
  titleRename,
}: ChatContextHeaderProps) {
  const { t } = useI18n();
  const header = useRef<HTMLElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const afterMenuClose = useRef<'qr' | 'artifacts' | null>(null);
  const [qrAnchor, setQrAnchor] = useState<HTMLButtonElement | null>(null);
  const [narrow, setNarrow] = useState(true);
  const canShowQrMenu = compactActions && Boolean(renderMobileAccess);
  const measureArtifacts = compactActions && Boolean(onOpenArtifacts);
  useLayoutEffect(() => {
    if (!canShowQrMenu) setQrAnchor(null);
  }, [canShowQrMenu]);
  useLayoutEffect(() => {
    if (!measureArtifacts || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < 340);
    });
    observer.observe(header.current!);
    return () => observer.disconnect();
  }, [measureArtifacts]);
  const panels = [
    {
      icon: LayersIcon,
      label: t('contextUsage.title'),
      open: onOpenContextUsage,
    },
    { icon: GaugeIcon, label: t('tokenUsage.open'), open: onOpenTokenUsage },
    {
      icon: PanelRightIcon,
      label: t('chatHeader.toggleRightPanel'),
      open: rightPanelAvailable ? onToggleRightPanel : undefined,
      pressed: rightPanelOpen,
      className: 'rtl:-scale-x-100',
    },
  ].filter((panel) => panel.open);
  const hasActiveScheduledCountdown =
    Boolean(onOpenScheduledTasks) &&
    (scheduledTaskCount ?? 0) > 0 &&
    (scheduledTaskActiveCount ?? 0) > 0 &&
    scheduledTaskNextRunAt != null;
  const now = useSharedNow(hasActiveScheduledCountdown);
  const scheduledCountdown =
    hasActiveScheduledCountdown && scheduledTaskNextRunAt != null
      ? formatCountdown(scheduledTaskNextRunAt - now, t)
      : null;
  const scheduledPausedOnly =
    (scheduledTaskCount ?? 0) > 0 && (scheduledTaskActiveCount ?? 0) === 0;
  const scheduledEntryLabel =
    scheduledTaskCount != null && scheduledTaskCount > 0
      ? scheduledPausedOnly
        ? t('chatHeader.scheduledTasksPaused', { count: scheduledTaskCount })
        : scheduledCountdown
          ? scheduledCountdown === t('scheduledTasks.dueNow')
            ? `${t('chatHeader.openScheduledTasks', { count: scheduledTaskCount })} · ${scheduledCountdown}`
            : `${t('chatHeader.openScheduledTasks', { count: scheduledTaskCount })} · ${t('environment.scheduledTasks.nextRun', { when: scheduledCountdown })}`
          : t('chatHeader.openScheduledTasks', { count: scheduledTaskCount })
      : undefined;
  const showArtifacts =
    onOpenArtifacts &&
    artifactCount != null &&
    (artifactCount > 0 || (rightPanelOpen && artifactsTabActive));
  const foldArtifacts = compactActions && narrow && showArtifacts;
  const showTasks = onOpenScheduledTasks && scheduledEntryLabel;
  const useMenu =
    compactActions &&
    (panels.length > 1 ||
      environmentAvailable ||
      showTasks ||
      foldArtifacts ||
      renderMobileAccess);
  const activity = environmentAvailable && environmentRunning && (
    <span
      className={styles.activityDot}
      data-testid="chat-header-environment-activity"
      aria-hidden="true"
    />
  );
  const workspaceLabel = workspaceName ?? t('sidebar.noWorkspace');
  const WorkspaceIcon = onOpenFiles ? 'button' : 'span';
  const workspaceAriaLabel = workspaceName
    ? t('workspace.paneLabel', { name: workspaceName })
    : workspaceLabel;

  const titleText = typeof content === 'string' ? content : '';
  const sessionRename = useInlineSessionRename({
    label: titleText,
    sessionKey: titleRename?.sessionId,
    onSave: titleRename?.rename,
  });

  const titleContent = sessionRename.editing ? (
    <input
      className={styles.titleRenameInput}
      aria-label={`${t('sessionTitle.rename')}: ${titleText}`}
      data-web-shell-pane-title-input
      autoFocus
      maxLength={256}
      {...sessionRename.inputProps}
    />
  ) : sessionRename.titleProps ? (
    <span title={titleText} {...sessionRename.titleProps}>
      {titleText}
    </span>
  ) : (
    content
  );
  return (
    <header
      ref={header}
      data-compact={compactActions || undefined}
      className={styles.header}
      data-testid="chat-context-header"
    >
      {!hideWorkspaceIcon && (
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger asChild>
              <WorkspaceIcon
                type={onOpenFiles ? 'button' : undefined}
                role={onOpenFiles ? undefined : 'img'}
                onClick={onOpenFiles}
                className={styles.workspaceIcon}
                data-testid="chat-header-workspace"
                data-workspace-execution={
                  workspaceRemote ? 'remote-worker' : undefined
                }
                aria-label={
                  onOpenFiles
                    ? `${t('files.description')}: ${workspaceAriaLabel}`
                    : workspaceAriaLabel
                }
              >
                {workspaceRemote ? (
                  <span className={styles.workspaceRemoteWrap}>
                    <FolderClosedIcon
                      className={styles.workspaceIconFolder}
                      aria-hidden="true"
                    />
                    <Globe2Icon
                      className={styles.workspaceRemoteBadge}
                      data-testid="chat-header-workspace-remote-icon"
                      aria-hidden="true"
                    />
                  </span>
                ) : (
                  <FolderClosedIcon />
                )}
              </WorkspaceIcon>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className={styles.workspaceTooltip}>
                <span className={styles.workspaceTooltipName}>
                  {workspaceLabel}
                </span>
                {workspaceName && workspacePath ? (
                  <span className={styles.workspaceTooltipPath}>
                    {workspacePath}
                  </span>
                ) : null}
              </span>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      <div
        className={`${styles.content}${
          secondaryContent ? ` ${styles.contentWithSecondary}` : ''
        }`}
      >
        <div className={styles.primaryContent}>
          {(parentSession || stackEntry) && content ? (
            <div className={styles.titleLine}>
              {parentSession ? (
                <>
                  {parentSession.onOpen ? (
                    <button
                      type="button"
                      className={styles.parentBreadcrumb}
                      data-testid="chat-header-parent-session"
                      aria-label={
                        parentSession.hasResolvedName === false
                          ? t('sidebar.parentSession')
                          : t('chatHeader.backToParentSession', {
                              name: parentSession.label,
                            })
                      }
                      title={
                        parentSession.hasResolvedName === false
                          ? t('sidebar.parentSession')
                          : t('chatHeader.backToParentSession', {
                              name: parentSession.label,
                            })
                      }
                      onClick={parentSession.onOpen}
                    >
                      <CornerUpLeftIcon
                        className="rtl:-scale-x-100"
                        aria-hidden="true"
                      />
                      <span className={styles.parentBreadcrumbLabel}>
                        {parentSession.label}
                      </span>
                    </button>
                  ) : (
                    <span
                      className={styles.parentBreadcrumbReadOnly}
                      data-testid="chat-header-parent-session-readonly"
                      title={parentSession.label}
                    >
                      <CornerUpLeftIcon
                        className="rtl:-scale-x-100"
                        aria-hidden="true"
                      />
                      <span className={styles.parentBreadcrumbLabel}>
                        {parentSession.label}
                      </span>
                    </span>
                  )}
                  <span
                    className={styles.breadcrumbSeparator}
                    aria-hidden="true"
                  >
                    /
                  </span>
                </>
              ) : null}
              <span className={styles.titleText}>{titleContent}</span>
              {stackEntry}
            </div>
          ) : (
            titleContent
          )}
        </div>
        {secondaryContent ? (
          <div className={styles.secondaryContent}>{secondaryContent}</div>
        ) : null}
      </div>
      {location && (
        <div className={styles.location} data-testid="chat-header-location">
          {location}
        </div>
      )}
      <div className={styles.actions}>
        {renderLeadingAction?.(styles.action)}
        {(!compactActions || qrAnchor) &&
          renderMobileAccess?.(
            styles.action,
            compactActions && qrAnchor
              ? { anchor: qrAnchor, close: () => setQrAnchor(null) }
              : undefined,
          )}
        {environmentAvailable && !useMenu && (
          <button
            type="button"
            className={styles.action}
            data-web-shell-environment-toggle
            aria-label={t('chatHeader.toggleEnvironment')}
            aria-pressed={environmentOpen}
            title={t('chatHeader.toggleEnvironment')}
            onClick={onToggleEnvironment}
          >
            <LayoutListIcon />
            {activity}
          </button>
        )}
        {useMenu ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              ref={more}
              data-testid="chat-header-more-actions"
              data-web-shell-environment-menu={
                environmentAvailable || undefined
              }
              className={styles.action}
              aria-label={t('sidebar.moreActions')}
              title={t('sidebar.moreActions')}
            >
              <EllipsisIcon />
              {activity}
            </DropdownMenuTrigger>
            <DropdownMenuContent
              onCloseAutoFocus={(event) => {
                const open = afterMenuClose.current;
                afterMenuClose.current = null;
                if (!open || !more.current) return;
                event.preventDefault();
                more.current.focus();
                if (open === 'qr') setQrAnchor(more.current);
                else onOpenArtifacts?.();
              }}
              align="end"
              collisionPadding={8}
              className="w-max max-w-[90vw]"
            >
              {panels.map(({ icon: Icon, label, open, className }) => (
                <DropdownMenuItem
                  key={label}
                  className="min-h-11 gap-2 px-3"
                  onSelect={open}
                >
                  <Icon className={className} />
                  {label}
                </DropdownMenuItem>
              ))}
              {environmentAvailable && (
                <DropdownMenuItem
                  className="min-h-11 gap-2 px-3"
                  data-web-shell-environment-toggle
                  onSelect={onToggleEnvironment}
                >
                  <LayoutListIcon />
                  {t('chatHeader.toggleEnvironment')}
                </DropdownMenuItem>
              )}
              {showTasks && (
                <DropdownMenuItem
                  className="min-h-11 gap-2 px-3"
                  data-web-shell-scheduled-tasks-entry
                  data-active={!scheduledPausedOnly}
                  onSelect={onOpenScheduledTasks}
                >
                  <CalendarClockIcon />
                  {scheduledEntryLabel}
                </DropdownMenuItem>
              )}
              {foldArtifacts && (
                <DropdownMenuCheckboxItem
                  className="min-h-11 gap-2 ps-3"
                  data-web-shell-artifacts-entry
                  checked={rightPanelOpen}
                  onSelect={() => {
                    // The drawer must remember More, not the unmounting menu item, as its focus return target.
                    afterMenuClose.current = 'artifacts';
                  }}
                >
                  <PackageIcon />
                  {t('chatHeader.openArtifacts', { count: artifactCount })}
                </DropdownMenuCheckboxItem>
              )}
              {renderMobileAccess && (
                <DropdownMenuItem
                  className="min-h-11 gap-2 px-3"
                  onSelect={() => {
                    afterMenuClose.current = 'qr';
                  }}
                >
                  <QrCodeIcon />
                  {t('localControl.open')}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          panels.map(({ icon: Icon, label, open, pressed, className }) => (
            <button
              key={label}
              type="button"
              className={styles.action}
              aria-label={label}
              aria-pressed={pressed}
              title={label}
              onClick={open}
            >
              <Icon className={className} />
            </button>
          ))
        )}
        {!useMenu && showTasks && (
          <button
            type="button"
            className={`${styles.action} ${styles.scheduledAction}${
              scheduledPausedOnly ? ` ${styles.scheduledActionPaused}` : ''
            }`}
            data-web-shell-scheduled-tasks-entry
            data-active={scheduledPausedOnly ? 'false' : 'true'}
            aria-label={scheduledEntryLabel}
            title={scheduledEntryLabel}
            onClick={onOpenScheduledTasks}
          >
            <CalendarClockIcon />
            <span className={styles.artifactCount} aria-hidden="true">
              {!scheduledPausedOnly &&
              scheduledTaskCount === 1 &&
              scheduledCountdown
                ? scheduledCountdown
                : scheduledTaskCount}
            </span>
          </button>
        )}
        {showArtifacts && !foldArtifacts && (
          <button
            type="button"
            className={`${styles.action} ${styles.artifactAction}`}
            data-web-shell-artifacts-entry
            aria-pressed={rightPanelOpen}
            aria-label={t('chatHeader.openArtifacts', {
              count: artifactCount,
            })}
            title={t('chatHeader.openArtifacts', { count: artifactCount })}
            onClick={onOpenArtifacts}
          >
            <PackageIcon />
            <span className={styles.artifactCount} aria-hidden="true">
              {artifactCount}
            </span>
          </button>
        )}
      </div>
    </header>
  );
}
