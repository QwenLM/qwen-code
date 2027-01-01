/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import {
  ActivityIcon,
  Clock3Icon,
  CoinsIcon,
  CrosshairIcon,
  LayersIcon,
  PauseCircleIcon,
  WrenchIcon,
} from 'lucide-react';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionAgentTaskStatus } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { isBackgroundSubAgentToolCall } from '../../adapters/toolClassification';
import { useSharedNow } from '../../hooks/useSharedNow';
import { formatRuntime } from '../../utils/formatRuntime';
import { formatContextTokens } from '../../utils/formatTokenCount';
import {
  getAgentCurrentToolHint,
  getTaskExecutionRecord,
  sanitizeControlChars,
  toolContainsCallId,
} from '../messages/toolFormatting';
import { useI18n } from '../../i18n';
import styles from './SubagentOverviewBar.module.css';

export interface SubagentDetailHostContextValue {
  sessionId?: string;
  agentTasks?: readonly DaemonSessionAgentTaskStatus[];
  onLocateToolCall?: (toolCallId: string, parentSessionId: string) => void;
  onCancelAgentTask?: (taskId: string) => Promise<void>;
}

const SubagentDetailHostContext = createContext<
  SubagentDetailHostContextValue | undefined
>(undefined);

export function SubagentDetailHostProvider({
  value,
  sessionId,
  agentTasks,
  onLocateToolCall,
  onCancelAgentTask,
  children,
}: PropsWithChildren<
  SubagentDetailHostContextValue & { value?: SubagentDetailHostContextValue }
>) {
  const resolved = useMemo(
    () =>
      value ?? { sessionId, agentTasks, onLocateToolCall, onCancelAgentTask },
    [agentTasks, onCancelAgentTask, onLocateToolCall, sessionId, value],
  );
  return (
    <SubagentDetailHostContext.Provider value={resolved}>
      {children}
    </SubagentDetailHostContext.Provider>
  );
}

export function useSubagentDetailHost():
  | SubagentDetailHostContextValue
  | undefined {
  return useContext(SubagentDetailHostContext);
}

export function locateToolCallInMessages(
  messages: readonly Message[],
  callId: string,
  scrollToMessage:
    | ((messageId: string, callId?: string) => boolean)
    | undefined,
  revealStore?: {
    request: (callId: string) => void;
    cancel: (callId: string) => void;
  },
): boolean {
  const match = messages.find(
    (msg) =>
      msg.role === 'tool_group' &&
      msg.tools.some((tool) => toolContainsCallId(tool, callId)),
  );
  if (!match || !scrollToMessage) return false;
  revealStore?.request(callId);
  if (scrollToMessage(match.id, callId)) return true;
  revealStore?.cancel(callId);
  return false;
}

export function useSubagentDetailHostValue(
  agentTasks: readonly DaemonSessionAgentTaskStatus[],
  sessionId: string | undefined,
  getMessages: () => readonly Message[],
  messageListRef: {
    current: {
      scrollToMessage: (messageId: string, callId?: string) => boolean;
    } | null;
  },
  revealStore: {
    request: (callId: string) => void;
    cancel: (callId: string) => void;
  },
  sessionActions: Pick<DaemonSessionActions, 'cancelTask'>,
  setTasksRefresh: (updater: (value: number) => number) => void,
): SubagentDetailHostContextValue {
  return useMemo(
    () => ({
      sessionId,
      agentTasks,
      onLocateToolCall: (callId, parentId) => {
        if (parentId !== sessionId) return;
        locateToolCallInMessages(
          getMessages(),
          callId,
          (id, targetCallId) =>
            Boolean(messageListRef.current?.scrollToMessage(id, targetCallId)),
          revealStore,
        );
      },
      onCancelAgentTask: async (taskId) => {
        const result = await sessionActions.cancelTask(taskId, 'agent');
        if (result && 'cancelled' in result && result.cancelled === false) {
          const reasonValue = (result as { reason?: unknown }).reason;
          const reason =
            typeof reasonValue === 'string' ? reasonValue.trim() : '';
          if (reason === 'not_running' || reason === 'not_found') {
            setTasksRefresh((value) => value + 1);
          }
          throw new Error(reason);
        }
        setTasksRefresh((value) => value + 1);
      },
    }),
    [
      agentTasks,
      getMessages,
      messageListRef,
      revealStore,
      sessionActions,
      sessionId,
      setTasksRefresh,
    ],
  );
}

export function findAgentTaskForSubagent(
  agentTasks: readonly DaemonSessionAgentTaskStatus[] | undefined,
  rootToolCallId: string,
  subagentTaskId?: string,
): DaemonSessionAgentTaskStatus | undefined {
  if (!agentTasks?.length) return undefined;
  return (
    agentTasks.find((task) => task.toolUseId === rootToolCallId) ??
    agentTasks.find((task) => task.id === rootToolCallId) ??
    (subagentTaskId
      ? agentTasks.find((task) => task.id === subagentTaskId)
      : undefined)
  );
}

export interface SubagentTokenMetrics {
  total: number;
  input?: number;
  output?: number;
  cached?: number;
}

export interface SubagentMetrics {
  durationMs?: number;
  toolCallCount?: number;
  tokens?: SubagentTokenMetrics;
  depth?: number;
  parentName?: string;
  isBlocking: boolean;
  activityHint?: string;
}

export interface SubagentResolutionMetrics {
  durationMs?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

export function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function readExecutionSummary(
  rootTool: ACPToolCall,
): Record<string, unknown> | undefined {
  const taskExec = getTaskExecutionRecord(rootTool.rawOutput);
  const rawRecord =
    rootTool.rawOutput && typeof rootTool.rawOutput === 'object'
      ? (rootTool.rawOutput as Record<string, unknown>)
      : undefined;
  if (
    rawRecord?.['executionSummary'] &&
    typeof rawRecord['executionSummary'] === 'object'
  ) {
    return rawRecord['executionSummary'] as Record<string, unknown>;
  }
  if (
    taskExec?.['executionSummary'] &&
    typeof taskExec['executionSummary'] === 'object'
  ) {
    return taskExec['executionSummary'] as Record<string, unknown>;
  }
  return undefined;
}

function extractTokenMetrics(
  agentTask: DaemonSessionAgentTaskStatus | undefined,
  rootTool: ACPToolCall,
  resolutionMetrics?: SubagentResolutionMetrics,
): SubagentTokenMetrics | undefined {
  const executionSummary = readExecutionSummary(rootTool);

  const input =
    readPositiveNumber(resolutionMetrics?.inputTokens) ??
    readPositiveNumber(executionSummary?.['inputTokens']);
  const output =
    readPositiveNumber(resolutionMetrics?.outputTokens) ??
    readPositiveNumber(executionSummary?.['outputTokens']);
  const thought = readPositiveNumber(executionSummary?.['thoughtTokens']);
  const cached =
    readPositiveNumber(resolutionMetrics?.cachedTokens) ??
    readPositiveNumber(executionSummary?.['cachedTokens']);

  const derivedTotal =
    input !== undefined || output !== undefined
      ? (input ?? 0) + (output ?? 0) + (thought ?? 0)
      : undefined;
  const total =
    readPositiveNumber(agentTask?.stats?.totalTokens) ??
    readPositiveNumber(resolutionMetrics?.totalTokens) ??
    readPositiveNumber(executionSummary?.['totalTokens']) ??
    derivedTotal;

  if (total === undefined || total <= 0) return undefined;
  if (input !== undefined && output !== undefined) {
    return {
      total,
      input,
      output,
      cached: cached && cached > 0 ? cached : undefined,
    };
  }
  return { total };
}

export function extractSubagentMetrics(options: {
  agentTask?: DaemonSessionAgentTaskStatus;
  rootTool: ACPToolCall;
  effectiveStatus: string;
  now: number;
  t: ReturnType<typeof useI18n>['t'];
  resolutionMetrics?: SubagentResolutionMetrics;
  transcriptToolCount?: number;
}): SubagentMetrics {
  const {
    agentTask,
    rootTool,
    effectiveStatus,
    now,
    t,
    resolutionMetrics,
    transcriptToolCount,
  } = options;
  const isRunning =
    effectiveStatus === 'running' || effectiveStatus === 'pending';
  const executionSummary = readExecutionSummary(rootTool);

  let durationMs: number | undefined;
  if (isRunning) {
    const startTime = agentTask?.startTime ?? rootTool.startTime;
    if (startTime !== undefined) {
      durationMs = Math.max(agentTask?.runtimeMs ?? 0, now - startTime);
    } else if (agentTask?.runtimeMs !== undefined) {
      durationMs = agentTask.runtimeMs;
    } else if (resolutionMetrics?.durationMs !== undefined) {
      durationMs = resolutionMetrics.durationMs;
    }
  } else {
    durationMs =
      readPositiveNumber(agentTask?.stats?.durationMs) ??
      readPositiveNumber(agentTask?.runtimeMs) ??
      readPositiveNumber(resolutionMetrics?.durationMs) ??
      readPositiveNumber(executionSummary?.['totalDurationMs']) ??
      (rootTool.startTime !== undefined && rootTool.endTime !== undefined
        ? Math.max(0, rootTool.endTime - rootTool.startTime)
        : undefined);
  }

  const toolCallCount =
    readPositiveNumber(agentTask?.stats?.toolUses) ??
    readPositiveNumber(executionSummary?.['totalToolCalls']) ??
    (rootTool.subTools && rootTool.subTools.length > 0
      ? rootTool.subTools.length
      : undefined) ??
    (transcriptToolCount && transcriptToolCount > 0
      ? transcriptToolCount
      : undefined);

  const tokens = extractTokenMetrics(agentTask, rootTool, resolutionMetrics);

  const isBlocking = agentTask
    ? !agentTask.isBackgrounded
    : !isBackgroundSubAgentToolCall(rootTool);

  let activityHint: string | undefined;
  if (isRunning) {
    const latestActivity = agentTask?.recentActivities?.at(-1);
    if (latestActivity) {
      activityHint = sanitizeControlChars(
        latestActivity.description?.trim()
          ? `${latestActivity.name}: ${latestActivity.description.trim()}`
          : latestActivity.name,
      );
    } else {
      const hint = getAgentCurrentToolHint(rootTool, t);
      if (hint) activityHint = sanitizeControlChars(hint);
    }
  }

  return {
    durationMs,
    toolCallCount,
    tokens,
    depth: agentTask?.depth,
    parentName: agentTask?.parentName,
    isBlocking,
    activityHint,
  };
}

export interface SubagentOverviewBarProps {
  rootTool: ACPToolCall;
  agentTask?: DaemonSessionAgentTaskStatus;
  effectiveStatus: string;
  resolutionMetrics?: SubagentResolutionMetrics;
  transcriptToolCount?: number;
  onLocateInTranscript?: () => void;
  onAbandon?: () => Promise<void>;
}

export function SubagentOverviewBar({
  rootTool,
  agentTask,
  effectiveStatus,
  resolutionMetrics,
  transcriptToolCount,
  onLocateInTranscript,
  onAbandon,
}: SubagentOverviewBarProps) {
  const { t } = useI18n();
  const isRunning =
    effectiveStatus === 'running' || effectiveStatus === 'pending';
  const isPaused = effectiveStatus === 'paused';
  const now = useSharedNow(isRunning);
  const [abandoning, setAbandoning] = useState(false);
  const [abandonError, setAbandonError] = useState<string>();
  const mountedRef = useRef(true);
  const abandonSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abandonSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    abandonSeqRef.current += 1;
    setAbandoning(false);
    setAbandonError(undefined);
  }, [agentTask?.id, effectiveStatus, rootTool.callId]);

  const metrics = useMemo(
    () =>
      extractSubagentMetrics({
        agentTask,
        rootTool,
        effectiveStatus,
        now,
        t,
        resolutionMetrics,
        transcriptToolCount,
      }),
    [
      agentTask,
      effectiveStatus,
      now,
      resolutionMetrics,
      rootTool,
      t,
      transcriptToolCount,
    ],
  );

  const hasNesting =
    (metrics.depth !== undefined && metrics.depth > 0) ||
    Boolean(metrics.parentName);
  const nestingLabel = hasNesting
    ? metrics.parentName
      ? t('tasks.detail.nestingValue', {
          level: (metrics.depth ?? 0) + 1,
          parent: sanitizeControlChars(metrics.parentName),
        })
      : t('tasks.detail.nestingLevel', { level: (metrics.depth ?? 0) + 1 })
    : undefined;

  const showBlocking = metrics.isBlocking && (isRunning || isPaused);

  const tokenText = metrics.tokens
    ? metrics.tokens.input !== undefined && metrics.tokens.output !== undefined
      ? t('bgStatus.subagent.tokensBreakdown', {
          total: formatContextTokens(metrics.tokens.total),
          input: formatContextTokens(metrics.tokens.input),
          output: formatContextTokens(metrics.tokens.output),
          cached: metrics.tokens.cached
            ? formatContextTokens(metrics.tokens.cached)
            : '',
        })
      : t('tasks.detail.tokens', {
          count: formatContextTokens(metrics.tokens.total),
        })
    : undefined;

  const hasMetricsRow =
    metrics.durationMs !== undefined ||
    metrics.toolCallCount !== undefined ||
    Boolean(tokenText) ||
    Boolean(nestingLabel) ||
    showBlocking ||
    Boolean(onLocateInTranscript);

  const handleAbandon = () => {
    if (!onAbandon || abandoning) return;
    const seq = ++abandonSeqRef.current;
    setAbandoning(true);
    setAbandonError(undefined);
    void onAbandon().then(
      () => {
        if (mountedRef.current && abandonSeqRef.current === seq) {
          setAbandoning(false);
        }
      },
      (error: unknown) => {
        if (!mountedRef.current || abandonSeqRef.current !== seq) return;
        setAbandoning(false);
        const errorCode =
          error instanceof Error
            ? ((error as Error & { code?: unknown }).code ?? error.message)
                .toString()
                .trim()
            : '';
        if (errorCode === 'not_running' || errorCode === 'not_found') return;
        const knownRefusal =
          errorCode === 'disabled' ||
          errorCode === 'not_session_scoped' ||
          errorCode === 'ambiguous';
        setAbandonError(
          knownRefusal
            ? t('bgStatus.subagent.abandonFailed')
            : error instanceof Error && error.message
              ? sanitizeControlChars(error.message)
              : t('bgStatus.subagent.abandonFailed'),
        );
      },
    );
  };

  if (!hasMetricsRow && !metrics.activityHint && !isPaused) return null;

  return (
    <div className={styles.wrapper} data-testid="subagent-overview-bar">
      {hasMetricsRow && (
        <div className={styles.metricsRow}>
          <div className={styles.metricsList}>
            {showBlocking && (
              <span
                className={styles.blockingBadge}
                data-testid="subagent-blocking-badge"
                role="img"
                aria-label={t('bgStatus.subagent.blockingAria')}
                title={t('bgStatus.subagent.blockingAria')}
              >
                [{t('bgStatus.subagent.blocking')}]
              </span>
            )}
            {metrics.durationMs !== undefined && (
              <span
                className={styles.metric}
                data-testid="subagent-metric-duration"
              >
                <Clock3Icon size={12} aria-hidden="true" />
                <span>{formatRuntime(metrics.durationMs)}</span>
              </span>
            )}
            {metrics.toolCallCount !== undefined && (
              <span
                className={styles.metric}
                data-testid="subagent-metric-tools"
              >
                <WrenchIcon size={12} aria-hidden="true" />
                <span>
                  {t('tasks.detail.toolCalls', {
                    count: metrics.toolCallCount,
                  })}
                </span>
              </span>
            )}
            {tokenText && (
              <span
                className={styles.metric}
                data-testid="subagent-metric-tokens"
              >
                <CoinsIcon size={12} aria-hidden="true" />
                <span>{tokenText}</span>
              </span>
            )}
            {nestingLabel && (
              <span
                className={styles.metric}
                data-testid="subagent-metric-nesting"
              >
                <LayersIcon size={12} aria-hidden="true" />
                <span>{nestingLabel}</span>
              </span>
            )}
          </div>
          {onLocateInTranscript && (
            <button
              type="button"
              className={styles.locateButton}
              data-testid="subagent-locate-in-chat"
              onClick={onLocateInTranscript}
            >
              <CrosshairIcon size={12} aria-hidden="true" />
              <span>{t('bgStatus.subagent.locateInChat')}</span>
            </button>
          )}
        </div>
      )}

      {metrics.activityHint && (
        <div
          className={styles.activityRow}
          data-testid="subagent-activity-hint"
          title={metrics.activityHint}
        >
          <ActivityIcon
            size={12}
            className={styles.activityIcon}
            aria-hidden="true"
          />
          <span className={styles.activityText} dir="auto">
            {metrics.activityHint}
          </span>
        </div>
      )}

      {isPaused && (
        <div
          className={styles.pausedCallout}
          role="status"
          data-testid="subagent-paused-callout"
        >
          <div className={styles.pausedMessage}>
            <PauseCircleIcon
              size={14}
              className={styles.pausedIcon}
              aria-hidden="true"
            />
            <div className={styles.pausedText}>
              <span className={styles.pausedLabel}>
                {t('tasks.detail.resumeBlocked')}:
              </span>{' '}
              <span dir="auto">
                {agentTask?.resumeBlockedReason?.trim()
                  ? sanitizeControlChars(agentTask.resumeBlockedReason.trim())
                  : t('bgStatus.subagent.pausedFallback')}
              </span>
            </div>
          </div>
          {onAbandon && (
            <button
              type="button"
              className={styles.abandonButton}
              data-testid="subagent-abandon-button"
              disabled={abandoning}
              onClick={handleAbandon}
            >
              {abandoning
                ? t('bgStatus.subagent.abandoning')
                : t('tasks.action.abandon')}
            </button>
          )}
          {abandonError && (
            <div
              className={styles.abandonError}
              role="alert"
              data-testid="subagent-abandon-error"
            >
              {abandonError}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
