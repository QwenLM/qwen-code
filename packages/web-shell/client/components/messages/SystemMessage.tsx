import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { useSubagentDetails } from '../../subagentDetailsContext';
import { parseBackgroundTurn } from '../../utils/background-turn';
import { compactModelLabel } from '../../utils/modelDisplay';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import { memo, useCallback, useState } from 'react';
import {
  ArrowRightLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  Minimize2Icon,
  SlidersHorizontalIcon,
  CircleCheckIcon,
  CircleMinusIcon,
  CircleXIcon,
  CopyIcon,
  LinkIcon,
  FileTextIcon,
  InfoIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import {
  formatCompressionTokens,
  parseContextCompressionMeta,
} from '../../utils/contextCompression';
import {
  formatCompactCompressionTokens,
  formatModelDividerName,
  formatReasoningEffortDividerValue,
  parseModelChangeDividerData,
  parseReasoningEffortChangeDividerData,
} from '../../utils/timeline-dividers';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { formatPromptCancelledText } from '../../utils/promptCancellation';
import {
  ContextUsageMessage,
  parseContextUsageMessage,
} from './ContextUsageMessage';
import type { DaemonContextMemoryDetail } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  StatsMessage,
  formatDuration,
  parseStatsMessage,
} from './StatsMessage';
import { StatusMessage, parseStatusMessage } from './StatusMessage';
import { useDaemonStatusCards } from './daemon-status-cards-context';
import { GoalStatusMessage, parseGoalStatusMessage } from './GoalStatusMessage';
import { Markdown } from './Markdown';
import { RecapCard } from './RecapCard';
import { ManualRecap } from './manual-recap';
import { UserMessage } from './UserMessage';
import type { ReplyQuote } from '../../utils/reply-quote';
import { Button } from '../ui/button';
import styles from './SystemMessage.module.css';

declare const __QWEN_HTML_EXPORT__: true | undefined;

interface SystemMessageProps {
  content: string;
  variant: 'info' | 'error' | 'warning';
  source?: string;
  data?: unknown;
  images?: Array<{ data: string; mimeType: string }>;
  files?: Array<{
    name: string;
    mimeType: string;
    attachmentId?: string;
  }>;
  /** Run /context detail, exactly like typing it (context-usage panels). */
  onShowContextDetail?: () => void;
  /** Open a context instruction file in a read-only preview. */
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  onLocateBackgroundSource?: (messageId: string, callId?: string) => boolean;
  onLocateReplyQuote?: (quote: ReplyQuote) => void;
  /** Click an image to preview it in the right panel. */
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: {
    name: string;
    mimeType?: string;
    attachmentId?: string;
  }) => void;
  showRetryHint?: boolean;
  onRetryClick?: () => void;
  onInsertPrompt?: (prompt: string) => void;
}

function formatVisionBridgeNotice(
  data: unknown,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }
  const notice = data as Record<string, unknown>;
  const status = notice['status'];
  if (status !== 'ok' && status !== 'failed' && status !== 'skipped') {
    return undefined;
  }
  const modelName =
    typeof notice['modelName'] === 'string'
      ? notice['modelName']
      : t('visionBridge.model');
  const modelEndpoint = notice['modelEndpoint'];
  const target =
    typeof modelEndpoint === 'string'
      ? `${modelName} (${modelEndpoint})`
      : modelName;
  const convertedCount = notice['convertedCount'];
  const omittedCount = notice['omittedCount'];
  const egressOccurred = notice['egressOccurred'];
  if (
    typeof convertedCount !== 'number' ||
    !Number.isFinite(convertedCount) ||
    !Number.isInteger(convertedCount) ||
    convertedCount < 0 ||
    typeof omittedCount !== 'number' ||
    !Number.isFinite(omittedCount) ||
    !Number.isInteger(omittedCount) ||
    omittedCount < 0 ||
    typeof egressOccurred !== 'boolean'
  ) {
    return undefined;
  }
  return t(`visionBridge.${status}`, {
    modelName,
    target,
    convertedCount,
    omittedCount,
    egressOccurred: egressOccurred ? 1 : 0,
  });
}

interface TimelineDividerView {
  kind: 'compaction' | 'model' | 'thinking-effort';
  label: string;
  title?: string;
  warning?: string;
  pending?: boolean;
}

function buildContextCompressionDivider(
  data: unknown,
  t: ReturnType<typeof useI18n>['t'],
  language: string,
): TimelineDividerView | undefined {
  const meta = parseContextCompressionMeta(data);
  if (!meta || meta.phase === 'notice') return undefined;
  if (meta.phase === 'progress') {
    return {
      kind: 'compaction',
      label: t('contextUsage.compressing'),
      pending: true,
    };
  }
  if (meta.phase === 'noop') {
    return {
      kind: 'compaction',
      label: t('contextCompression.noop'),
    };
  }
  const { result } = meta;
  const compactLabel = t('contextCompression.result', {
    from: formatCompactCompressionTokens(
      result.originalTokenCount,
      result.originalTokenCountIsEstimated,
    ),
    to: formatCompactCompressionTokens(
      result.newTokenCount,
      result.newTokenCountIsEstimated,
    ),
  });
  const exactTitle = t('contextCompression.result', {
    from: formatCompressionTokens(
      result.originalTokenCount,
      result.originalTokenCountIsEstimated,
      language,
    ),
    to: formatCompressionTokens(
      result.newTokenCount,
      result.newTokenCountIsEstimated,
      language,
    ),
  });
  return {
    kind: 'compaction',
    label: compactLabel,
    ...(exactTitle !== compactLabel ? { title: exactTitle } : {}),
    ...(result.warning ? { warning: result.warning } : {}),
  };
}

function buildModelChangeDivider(
  data: unknown,
  t: ReturnType<typeof useI18n>['t'],
): TimelineDividerView | undefined {
  const change = parseModelChangeDividerData(data);
  if (!change) return undefined;
  const to = formatModelDividerName(change.modelId, change.modelLabel);
  if (!to) return undefined;
  const from = formatModelDividerName(
    change.previousModelId,
    change.previousModelLabel,
  );
  const format = (to: string, from?: string) =>
    from && from !== to
      ? t(
          change.pending
            ? 'timelineDivider.modelPendingTransition'
            : 'timelineDivider.modelTransition',
          { from, to },
        )
      : t(
          change.pending
            ? 'timelineDivider.modelPending'
            : 'timelineDivider.model',
          { to },
        );
  const title = format(to, from);
  const shortFrom = from && compactModelLabel(from);
  const shortTo = compactModelLabel(to);
  const label =
    from && from !== to && shortFrom === shortTo
      ? title
      : format(shortTo, shortFrom);
  return {
    kind: 'model',
    label,
    title: title !== label ? title : undefined,
    ...(change.pending ? { pending: true } : {}),
  };
}

function buildReasoningEffortChangeDivider(
  data: unknown,
  t: ReturnType<typeof useI18n>['t'],
): TimelineDividerView | undefined {
  const change = parseReasoningEffortChangeDividerData(data);
  if (!change) return undefined;
  const to = formatReasoningEffortDividerValue(change.next, t);
  const from = change.previous
    ? formatReasoningEffortDividerValue(change.previous, t)
    : undefined;
  const hasFrom = Boolean(from && from !== to);
  const label = change.pending
    ? hasFrom
      ? t('timelineDivider.thinkingEffortPendingTransition', {
          from: from!,
          to,
        })
      : t('timelineDivider.thinkingEffortPending', { to })
    : hasFrom
      ? t('timelineDivider.thinkingEffortTransition', { from: from!, to })
      : t('timelineDivider.thinkingEffort', { to });
  return {
    kind: 'thinking-effort',
    label,
    ...(change.pending ? { pending: true } : {}),
  };
}

function formatContextCompressionNotice(
  data: unknown,
  t: ReturnType<typeof useI18n>['t'],
  language: string,
): string | undefined {
  const meta = parseContextCompressionMeta(data);
  if (meta?.phase !== 'notice') return undefined;
  return t('contextCompression.instructionsTruncated', {
    max: formatCompressionTokens(meta.instructionsLimit, false, language),
  });
}

function isTurnToolCallCapData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  const loop = record['loop'];
  if (loop && typeof loop === 'object') {
    return (
      (loop as Record<string, unknown>)['loopType'] === 'turn_tool_call_cap'
    );
  }
  return record['loopType'] === 'turn_tool_call_cap';
}

export const SystemMessage = memo(function SystemMessage({
  content,
  variant,
  source,
  data,
  images,
  files,
  onShowContextDetail,
  onOpenMemoryFile,
  onLocateBackgroundSource,
  onLocateReplyQuote,
  onImagePreview,
  onAttachmentPreview,
  showRetryHint = false,
  onRetryClick,
  onInsertPrompt,
}: SystemMessageProps) {
  const { language, t } = useI18n();
  const interactive = useTranscriptRenderMode() === 'interactive';
  if (
    variant === 'error' &&
    data &&
    typeof data === 'object' &&
    'subscriptionQuota' in data
  ) {
    content =
      formatSubscriptionQuotaDisplay(data.subscriptionQuota, t) ?? content;
  }
  if (
    content ===
    'Your login credentials are no longer valid. Run /auth to sign in again.'
  ) {
    content = t('subscription.loginRequired');
  }
  const statusCards = useDaemonStatusCards();
  const subagentDetails = useSubagentDetails();
  const backgroundDetails = subagentDetails?.onOpenBackground;
  const openSession = subagentDetails?.onOpenSession;
  const [copied, flashCopied] = useCopiedFlash();
  const [taskExpanded, setTaskExpanded] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const handleCopy = useCallback(() => {
    void writeClipboardText(content)
      .then(() => {
        flashCopied();
      })
      .catch(warnClipboardWriteFailure);
  }, [content, flashCopied]);
  if (source === 'background_notification_turn_started') {
    const turn = parseBackgroundTurn(data);
    const recordData = data as
      | {
          durationMs?: unknown;
          startedBy?: unknown;
          backgroundTask?: {
            status?: string;
            description?: string;
            commandLabel?: string;
            fromSession?: { sessionId?: unknown; workspaceCwd?: unknown };
          };
        }
      | undefined;
    const backgroundTask = recordData?.backgroundTask;
    const rawDescription =
      typeof backgroundTask?.description === 'string'
        ? backgroundTask.description.trim()
        : '';
    const rawCommandLabel =
      typeof backgroundTask?.commandLabel === 'string'
        ? backgroundTask.commandLabel.trim()
        : '';
    const startedByKey = `managed.startedBy.${recordData?.startedBy}`;
    const startedByLabel = t(startedByKey);
    const displayLabel =
      turn?.label ??
      (rawDescription || rawCommandLabel || undefined) ??
      turn?.kind ??
      (startedByLabel === startedByKey ? content : startedByLabel);
    const detailsTurn =
      turn && !turn.label && displayLabel !== turn.kind
        ? { ...turn, label: displayLabel }
        : turn;
    const durationMs =
      typeof recordData?.durationMs === 'number' &&
      Number.isFinite(recordData.durationMs) &&
      recordData.durationMs > 0
        ? recordData.durationMs
        : undefined;
    // Only format wall-clock time for real epoch timestamps (year 2000+),
    // keeping small synthetic fixture timestamps clean. Include the date for
    // timestamps outside the current local calendar day so multi-day runs
    // remain distinguishable.
    const clockText =
      turn && turn.startedAt >= 946_684_800_000
        ? (() => {
            const d = new Date(turn.startedAt);
            const now = new Date();
            const sameDay =
              d.getFullYear() === now.getFullYear() &&
              d.getMonth() === now.getMonth() &&
              d.getDate() === now.getDate();
            return sameDay
              ? d.toLocaleTimeString(language, {
                  hour: '2-digit',
                  minute: '2-digit',
                })
              : d.toLocaleString(language, {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                });
          })()
        : undefined;
    const timingMeta = [
      durationMs !== undefined ? formatDuration(durationMs) : undefined,
      clockText,
    ]
      .filter(Boolean)
      .join(' · ');
    // A reply from another session opens that session, not task details.
    const fromSession = backgroundTask?.fromSession;
    const openFromSession =
      openSession && turn && typeof fromSession?.sessionId === 'string'
        ? () =>
            openSession({
              sessionId: fromSession.sessionId as string,
              ...(typeof fromSession.workspaceCwd === 'string'
                ? { workspaceCwd: fromSession.workspaceCwd }
                : {}),
              title: displayLabel,
            })
        : undefined;
    const taskStatus = backgroundTask?.status;
    const markerLabel =
      taskStatus === 'completed'
        ? t('system.taskCompleted')
        : taskStatus === 'failed'
          ? t('system.taskFailed')
          : taskStatus === 'cancelled'
            ? t('system.taskCancelled')
            : t('background.result');
    const MarkerIcon =
      taskStatus === 'completed'
        ? CircleCheckIcon
        : taskStatus === 'failed'
          ? CircleXIcon
          : taskStatus === 'cancelled'
            ? CircleMinusIcon
            : InfoIcon;
    return (
      <div
        className={`${styles.notificationBubble} ${styles.backgroundResult}`}
        role="status"
        data-background-turn-start
      >
        <span
          className={styles.notificationIcon}
          data-tone={
            taskStatus === 'completed'
              ? 'success'
              : taskStatus === 'failed'
                ? 'error'
                : 'info'
          }
          aria-label={markerLabel}
          title={markerLabel}
          role="img"
        >
          <MarkerIcon aria-hidden="true" />
        </span>
        <span className="shrink-0 text-muted-foreground">
          {t(
            turn?.kind === 'peer' || backgroundTask?.fromSession
              ? 'background.peer'
              : turn?.kind === 'agent'
                ? 'background.agent'
                : 'background.task',
          )}
        </span>
        <span aria-hidden="true" className="text-muted-foreground">
          ·
        </span>
        <span className="min-w-0 flex-1 truncate" title={displayLabel}>
          {displayLabel}
        </span>
        {timingMeta && (
          <span
            className="shrink-0 text-xs text-muted-foreground tabular-nums"
            data-background-turn-meta
          >
            {timingMeta}
          </span>
        )}
        <span className="ms-auto flex shrink-0 items-center gap-2">
          {onLocateBackgroundSource && turn?.toolUseId && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto gap-1 p-0 font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={() => onLocateBackgroundSource('', turn.toolUseId)}
            >
              <LinkIcon size={12} aria-hidden="true" />
              {t('background.source')}
            </Button>
          )}
          {/* A peer turn has no task behind it to show the details of. */}
          {(openFromSession ||
            (backgroundDetails &&
              detailsTurn &&
              detailsTurn.kind !== 'peer')) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto gap-1 p-0 font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
              onClick={() =>
                openFromSession
                  ? openFromSession()
                  : backgroundDetails?.(detailsTurn!)
              }
            >
              <FileTextIcon size={12} aria-hidden="true" />
              {t('background.details')}
            </Button>
          )}
        </span>
      </div>
    );
  }
  if (source === 'mid_turn_message_injected') {
    return (
      <UserMessage
        content={content}
        images={images}
        files={files}
        onImagePreview={onImagePreview}
        onAttachmentPreview={onAttachmentPreview}
        onLocateReplyQuote={onLocateReplyQuote}
      />
    );
  }
  // Render the stopped marker based on the explicit cancel reason: attribute to
  // the user only for `'user'`, show timeout copy for interaction timeouts, and
  // fall back to a neutral "Request stopped" label when the origin is absent.
  if (source === 'prompt_cancelled') {
    const elapsedMs =
      data && typeof data === 'object' && 'elapsedMs' in data
        ? data.elapsedMs
        : undefined;
    const reason =
      data && typeof data === 'object' && 'reason' in data
        ? data.reason
        : undefined;
    return (
      <div className={styles.cancelled} role="status">
        <span>{formatPromptCancelledText(reason, elapsedMs, t)}</span>
      </div>
    );
  }
  // Manual recaps are inserted into the live message list, outside saved transcript blocks.
  if (
    typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
    variant === 'info' &&
    source === 'recap'
  ) {
    return (
      <RecapCard
        recap={content}
        data={data instanceof ManualRecap ? data : undefined}
      />
    );
  }
  const contextUsage =
    variant === 'info' ? parseContextUsageMessage(content, data) : null;
  if (contextUsage) {
    return (
      <div className={styles.flushMessage}>
        <ContextUsageMessage
          status={contextUsage}
          onShowDetail={onShowContextDetail}
          onOpenMemoryFile={
            onOpenMemoryFile
              ? (file) =>
                  onOpenMemoryFile(
                    file,
                    contextUsage.workspaceRoot ?? contextUsage.workspaceCwd,
                  )
              : undefined
          }
        />
      </div>
    );
  }

  const statsData =
    variant === 'info' ? parseStatsMessage(content, data) : null;
  if (statsData) {
    return (
      <div className={styles.flushMessage}>
        <StatsMessage view={statsData.view} status={statsData.status} />
      </div>
    );
  }

  const statusInfo = variant === 'info' ? parseStatusMessage(content) : null;
  if (statusInfo) {
    return (
      <div className={styles.flushMessage}>
        <StatusMessage info={statusInfo} />
      </div>
    );
  }

  const mcpStatusCard =
    variant === 'info' ? statusCards.renderMcpStatus?.(content) : null;
  if (mcpStatusCard) {
    return <div className={styles.flushMessage}>{mcpStatusCard}</div>;
  }

  const tasksStatusCard =
    variant === 'info' ? statusCards.renderTasksStatus?.(content) : null;
  if (tasksStatusCard) {
    return <div className={styles.flushMessage}>{tasksStatusCard}</div>;
  }

  const goalStatus =
    variant === 'info'
      ? source === 'goal'
        ? parseGoalStatusMessage(data)
        : parseGoalStatusMessage(content)
      : null;
  if (goalStatus) {
    return (
      <div className={styles.flushMessage}>
        <GoalStatusMessage status={goalStatus} />
      </div>
    );
  }

  const preserveWhitespace =
    variant === 'info' && source === 'model_switch_summary';
  const isTaskNotification =
    variant === 'info' &&
    (source === 'background_notification' ||
      source === 'background_task_completed');
  const notificationData =
    isTaskNotification && typeof data === 'object' && data !== null
      ? (data as Record<string, unknown>)
      : undefined;
  const stringField = (key: string): string | undefined => {
    const value = notificationData?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  const numberField = (key: string): number | undefined => {
    const value = notificationData?.[key];
    return typeof value === 'number' ? value : undefined;
  };
  const taskStatus = stringField('status');
  const taskNotificationLabel =
    taskStatus === 'completed'
      ? t('system.taskCompleted')
      : taskStatus === 'failed'
        ? t('system.taskFailed')
        : taskStatus === 'cancelled'
          ? t('system.taskCancelled')
          : t('system.taskNotification');
  const taskNotificationTone =
    taskStatus === 'completed'
      ? 'success'
      : taskStatus === 'failed'
        ? 'error'
        : 'neutral';
  const TaskNotificationIcon =
    taskStatus === 'completed'
      ? CircleCheckIcon
      : taskStatus === 'failed'
        ? CircleXIcon
        : taskStatus === 'cancelled'
          ? CircleMinusIcon
          : InfoIcon;

  const timelineDivider =
    variant === 'info'
      ? source === 'context_compression'
        ? buildContextCompressionDivider(data, t, language)
        : source === 'model_change'
          ? buildModelChangeDivider(data, t)
          : source === 'reasoning_effort_change'
            ? buildReasoningEffortChangeDivider(data, t)
            : undefined
      : undefined;
  if (timelineDivider) {
    const { kind, title, label, pending } = timelineDivider;
    const hasIcon = typeof __QWEN_HTML_EXPORT__ === 'undefined' && interactive;
    return (
      <div
        className={styles.timelineDividerGroup}
        role="status"
        data-timeline-divider={kind}
        data-pending={pending || undefined}
      >
        <div
          className={styles.timelineDivider}
          data-has-icon={hasIcon ? '' : undefined}
        >
          {/* Tested inline so document export drops the interactive-only icons. */}
          {typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
            interactive &&
            (kind === 'compaction' ? (
              <Minimize2Icon size={14} aria-hidden="true" />
            ) : kind === 'model' ? (
              <ArrowRightLeftIcon size={14} aria-hidden="true" />
            ) : (
              <SlidersHorizontalIcon size={14} aria-hidden="true" />
            ))}
          {typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
          interactive &&
          title ? (
            <button
              type="button"
              className={styles.timelineDetails}
              title={title}
              aria-description={showDetails ? undefined : title}
              aria-expanded={showDetails}
              onClick={() => setShowDetails((shown) => !shown)}
            >
              {showDetails ? title : label}
            </button>
          ) : (
            <span title={title}>
              {kind === 'model' ? (title ?? label) : label}
            </span>
          )}
        </div>
        {timelineDivider.warning && (
          <div className={styles.timelineDividerWarning}>
            {timelineDivider.warning}
          </div>
        )}
      </div>
    );
  }

  if (
    variant === 'info' &&
    source === 'model_change' &&
    !timelineDivider &&
    parseModelChangeDividerData(data)?.modelId.startsWith('qwen-route:')
  ) {
    return null;
  }

  const visionBridgeContent =
    source === 'vision_bridge_notice'
      ? formatVisionBridgeNotice(data, t)
      : undefined;
  const contextCompressionContent =
    source === 'context_compression'
      ? formatContextCompressionNotice(data, t, language)
      : undefined;
  const displayContent =
    contextCompressionContent ?? visionBridgeContent ?? content;

  const taskKind = stringField('kind');
  const taskCommandLabel = stringField('commandLabel');
  const taskDescription = stringField('description');
  const taskEventCount = numberField('eventCount');
  const taskDroppedLines = numberField('droppedLines');
  const taskI18nText = (() => {
    if (!taskKind || !taskStatus) return undefined;
    if (
      taskStatus !== 'completed' &&
      taskStatus !== 'failed' &&
      taskStatus !== 'cancelled'
    ) {
      return undefined;
    }
    const key = `notification.${taskKind}.${taskStatus}` as const;
    if (taskKind === 'shell') {
      return taskCommandLabel
        ? t(key, { command: taskCommandLabel })
        : undefined;
    }
    if (taskKind === 'monitor' || taskKind === 'agent') {
      return taskDescription
        ? t(key, {
            description: taskDescription,
            events: taskEventCount ?? 0,
            droppedLines: taskDroppedLines ?? 0,
          })
        : undefined;
    }
    return undefined;
  })();

  const renderedContent = preserveWhitespace ? (
    <pre>{displayContent}</pre>
  ) : variant === 'info' ? (
    <Markdown content={displayContent} />
  ) : (
    <pre>{displayContent}</pre>
  );

  if (isTaskNotification) {
    const awaitingProcessing =
      notificationData?.['awaitingProcessing'] === true;
    const compactTaskTitle =
      source === 'background_task_completed'
        ? taskKind === 'shell'
          ? taskCommandLabel?.trim() || undefined
          : taskKind === 'agent' || taskKind === 'monitor'
            ? taskDescription?.trim() || undefined
            : undefined
        : undefined;

    if (compactTaskTitle) {
      const fullTaskText = taskI18nText ?? (content.trim() || compactTaskTitle);
      return (
        <button
          type="button"
          className={`${styles.notificationBubble} ${styles.backgroundResult} ${styles.backgroundTaskCompact} ${taskExpanded ? styles.backgroundTaskExpanded : ''}`}
          aria-expanded={taskExpanded}
          data-background-task-completed
          onClick={() => setTaskExpanded((prev) => !prev)}
        >
          <span className={styles.backgroundTaskRow}>
            <span
              className={styles.notificationIcon}
              data-tone={taskNotificationTone}
              role="img"
              aria-label={taskNotificationLabel}
              title={taskNotificationLabel}
            >
              <TaskNotificationIcon aria-hidden="true" />
            </span>
            <span
              className={
                taskExpanded
                  ? styles.backgroundTaskTextExpanded
                  : styles.backgroundTaskText
              }
              title={taskExpanded ? undefined : fullTaskText}
            >
              {taskExpanded ? fullTaskText : compactTaskTitle}
            </span>
            {!taskExpanded && awaitingProcessing && (
              <span
                className={styles.backgroundTaskStatus}
                title={t('background.pending')}
              >
                {t('background.pendingCompact')}
              </span>
            )}
            <ChevronRightIcon
              className={`${styles.backgroundTaskChevron} ${taskExpanded ? styles.backgroundTaskChevronExpanded : ''}`}
              aria-hidden="true"
            />
          </span>
          {taskExpanded && awaitingProcessing && (
            <span className={styles.backgroundTaskMeta}>
              {t('background.pending')}
            </span>
          )}
        </button>
      );
    }

    return (
      <div
        className={`${styles.notificationBubble} ${styles.backgroundResult}`}
      >
        <span
          className={styles.notificationIcon}
          data-tone={taskNotificationTone}
          role="img"
          aria-label={taskNotificationLabel}
          title={taskNotificationLabel}
        >
          <TaskNotificationIcon aria-hidden="true" />
        </span>
        <div
          className={`min-w-0 flex-1${taskI18nText ? ' truncate' : ''}`}
          title={taskI18nText}
        >
          {taskI18nText ?? <Markdown content={content} />}
        </div>
        {awaitingProcessing && (
          <span className="ms-auto shrink-0 text-muted-foreground">
            {t('background.pending')}
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      className={`${styles.message} ${styles[variant]} ${
        preserveWhitespace ? styles.modelSwitch : ''
      }`}
    >
      <div className={styles.content}>
        {renderedContent}
        {/* Keep typeof __QWEN_HTML_EXPORT__ inline so esbuild folds it out of the HTML export renderer. */}
        {typeof __QWEN_HTML_EXPORT__ === 'undefined' &&
          import.meta.env.MODE !== 'transcript' &&
          source === 'turn_error' &&
          variant === 'error' &&
          onInsertPrompt &&
          isTurnToolCallCapData(data) && (
            <div
              className="mt-2 flex flex-wrap items-center gap-1.5"
              data-web-shell-turn-cap-recovery-actions
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={() =>
                  onInsertPrompt(t('error.loopDetected.continuePrompt'))
                }
              >
                {t('error.loopDetected.continueAction')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={() =>
                  onInsertPrompt(t('error.loopDetected.summarizePrompt'))
                }
              >
                {t('error.loopDetected.summarizeAction')}
              </Button>
            </div>
          )}
        {showRetryHint && onRetryClick && (
          <div className={styles.retryHint}>
            <button
              type="button"
              className={styles.retryButton}
              onClick={onRetryClick}
            >
              {t('retry.hint')}
            </button>
          </div>
        )}
        {source === 'turn_error' && variant === 'error' && (
          <div className={styles.actions} data-web-shell-message-actions>
            <button
              type="button"
              className={styles.copyButton}
              title={t('common.copy')}
              aria-label={t('common.copy')}
              onClick={handleCopy}
            >
              {copied ? (
                <CheckIcon aria-hidden="true" />
              ) : (
                <CopyIcon aria-hidden="true" />
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  );
});
