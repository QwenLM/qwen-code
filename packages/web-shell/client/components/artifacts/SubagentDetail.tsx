import { randomUUID } from '../../utils/random-uuid.js';
import { useWorkspaceFileChanges } from './useWorkspaceFileChanges';
import { useDaemonAvailabilityController } from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DaemonSessionProvider,
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import {
  SubagentOverviewBar,
  findAgentTaskForSubagent,
  readExecutionSummary,
  readPositiveNumber,
  useSubagentDetailHost,
  type SubagentResolutionMetrics,
} from './SubagentOverviewBar';
import { agentSkillCalls } from '../../adapters/agentSkillCalls';
import type { ACPToolCall, Message } from '../../adapters/types';
import { WEB_SHELL_MAX_TRANSCRIPT_BLOCKS } from '../../constants/sessions';
import { useAnimationFrameTranscriptSnapshot } from '../../hooks/useAnimationFrameTranscriptBlocks';
import { useBackgroundTasks } from '../../hooks/useBackgroundTasks';
import { useMessagesFromBlocks } from '../../hooks/useMessages';
import { useSessionArtifacts } from '../../hooks/useSessionArtifacts';
import {
  OptionalShellDetailsProvider,
  useShellDetailsOpener,
  useShellDetailsValue,
} from '../../shellDetailsContext';
import {
  resolveWebShellBackendCapabilities,
  useWebShellCustomization,
} from '../../customization';
import {
  getTaskActivityKey,
  hasActiveTaskActivity,
} from '../../utils/taskActivity';
import { ReportedArtifactRegistration } from '../ReportedArtifactRegistration';
import { useI18n } from '../../i18n';
import {
  SubagentDetailsProvider,
  type OpenSubagentDetails,
} from '../../subagentDetailsContext';
import { MessageList } from '../MessageList';
import { getAgentDescription } from '../messages/toolFormatting';
import { TaskStatusActions } from '../../tasks-core/TaskStatusActions';
import { TaskStatusBadge } from '../../tasks-core/TaskStatusBadge';
import { TaskStopButton } from '../../tasks-core/TaskStopButton';
import { normalizeTaskStatus } from '../../tasks-core/task-status';
import type { TurnOutputOpenRequest } from './TurnOutputs';
import {
  getArtifactsByTurn,
  getFileChangesByTurn,
} from './turnOutputSelectors';
import { fileChangeOwnerSessionId } from './workspace-file-changes';
import styles from './SubagentDetail.module.css';

interface SubagentResolution {
  sessionId: string;
  taskId?: string;
  status: string;
  durationMs?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

function getSubagentMetrics(
  rootTool: ACPToolCall,
  resolution: SubagentResolution,
): SubagentResolutionMetrics & { status: string } {
  const summary = readExecutionSummary(rootTool);
  const summaryDuration = readPositiveNumber(summary?.['totalDurationMs']);

  return {
    status: resolution.status,
    durationMs:
      summaryDuration ??
      (rootTool.endTime && rootTool.startTime
        ? Math.max(0, rootTool.endTime - rootTool.startTime)
        : readPositiveNumber(resolution.durationMs)),
    totalTokens:
      readPositiveNumber(summary?.['totalTokens']) ??
      readPositiveNumber(resolution.totalTokens),
    inputTokens:
      readPositiveNumber(summary?.['inputTokens']) ??
      readPositiveNumber(resolution.inputTokens),
    outputTokens:
      readPositiveNumber(summary?.['outputTokens']) ??
      readPositiveNumber(resolution.outputTokens),
    cachedTokens:
      readPositiveNumber(summary?.['cachedTokens']) ??
      readPositiveNumber(resolution.cachedTokens),
  };
}

function createDetailClientId(): string {
  return `subagent-detail:${randomUUID()}`;
}

export function findSubagentRootTool(
  messages: readonly Message[],
  rootToolCallId: string,
): ACPToolCall | undefined {
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    const tool = message.tools.find(
      (candidate) => candidate.callId === rootToolCallId,
    );
    if (tool) return tool;
  }
  return undefined;
}

function statusLabel(status: string, t: ReturnType<typeof useI18n>['t']) {
  switch (normalizeTaskStatus(status)) {
    case 'completed':
      return t('subagent.completed');
    case 'failed':
      return t('subagent.failed');
    case 'cancelled':
      return t('subagent.cancelled');
    case 'paused':
      return t('subagent.paused');
    default:
      return t('subagent.running');
  }
}

function SubagentDetailContent({
  rootTool,
  resolution,
  agentTask,
  onStop,
  onAbandon,
  onLocateInTranscript,
  onRightPanelOpen,
  onArtifactsChange,
  onOpenSubagent,
  onError,
}: {
  rootTool: ACPToolCall;
  resolution: SubagentResolution;
  agentTask?: DaemonSessionAgentTaskStatus;
  onStop?: () => Promise<{ cancelled: boolean }>;
  onAbandon?: () => Promise<void>;
  onLocateInTranscript?: () => void;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onOpenSubagent?: OpenSubagentDetails;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const { t, language } = useI18n();
  const requestedSkills = useMemo(
    () => [...new Set(agentSkillCalls(rootTool).map(({ skill }) => skill))],
    [rootTool],
  );
  const requestsLabel = {
    en: 'Recorded skill requests',
    'zh-CN': '已记录的技能调用请求',
    'zh-TW': '已記錄的技能呼叫請求',
    ja: '記録されたスキル呼び出しリクエスト',
    ru: 'Записанные запросы на вызов навыков',
    ar: 'طلبات استدعاء المهارات المسجلة',
  }[language];
  const connection = useConnection();
  const actions = useActions();
  const { blocks, blockChangeSummary } = useAnimationFrameTranscriptSnapshot();
  const messages = useMessagesFromBlocks(t, blocks, blockChangeSummary);
  const { artifacts, hydrated, refresh } = useSessionArtifacts();
  const shellDetailsOpener = useShellDetailsOpener();
  const { backendCapabilities } = useWebShellCustomization();
  const tasksSupported = useMemo(
    () => resolveWebShellBackendCapabilities(backendCapabilities).tasks,
    [backendCapabilities],
  );
  const workflowsEnabled =
    connection.supportedCommands?.workflowsEnabled === true;
  const taskActivityKey = useMemo(
    () => getTaskActivityKey(messages),
    [messages],
  );
  const taskActivityActive = useMemo(
    () => hasActiveTaskActivity(messages, { workflowsEnabled }),
    [messages, workflowsEnabled],
  );
  const sessionTasks = useBackgroundTasks(
    connection.sessionId,
    taskActivityKey,
    taskActivityActive,
    tasksSupported && connection.status === 'connected',
    0,
    workflowsEnabled,
  );
  const shellDetails = useShellDetailsValue({
    tasks: sessionTasks,
    sessionId: connection.sessionId,
    sessionActions: actions,
    onOpenShell: shellDetailsOpener,
  });
  const artifactsByTurn = useMemo(
    () =>
      getArtifactsByTurn(messages, artifacts, connection.workspaceCwd || ''),
    [artifacts, connection.workspaceCwd, messages],
  );
  const fileChangesByTurn = useWorkspaceFileChanges(
    messages,
    artifactsByTurn,
    connection.workspaceCwd ||
      connection.standaloneSession?.projectlessOutputDirectory ||
      '',
    connection.sessionId
      ? fileChangeOwnerSessionId(connection.sessionId)
      : undefined,
    connection.workspaceCwd ? undefined : null,
  );
  const description = getAgentDescription(rootTool);
  const metrics = useMemo(
    () => getSubagentMetrics(rootTool, resolution),
    [resolution, rootTool],
  );
  const effectiveStatus =
    agentTask?.status === 'paused' && metrics.status !== 'cancelled'
      ? 'paused'
      : metrics.status;
  const isRunning = normalizeTaskStatus(effectiveStatus) === 'running';
  const transcriptToolCount = useMemo(
    () =>
      messages.reduce(
        (sum, msg) => sum + (msg.role === 'tool_group' ? msg.tools.length : 0),
        0,
      ),
    [messages],
  );
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');

  useEffect(() => {
    const sessionId = connection.sessionId;
    if (!sessionId) return;
    onArtifactsChange?.(sessionId, artifacts);
    return () => {
      onArtifactsChange?.(sessionId, []);
    };
  }, [artifacts, connection.sessionId, onArtifactsChange]);

  const reviewSourceRef = useRef({ messages, artifactsByTurn });
  reviewSourceRef.current = { messages, artifactsByTurn };
  const handleRightPanelOpen = useCallback(
    (request: TurnOutputOpenRequest) => {
      const source = reviewSourceRef.current;
      onRightPanelOpen?.({
        ...request,
        ...(request.kind === 'review'
          ? {
              unfilteredChanges:
                getFileChangesByTurn(
                  source.messages,
                  source.artifactsByTurn,
                  connection.workspaceCwd ||
                    connection.standaloneSession?.projectlessOutputDirectory ||
                    '',
                ).get(request.turnId) ?? request.changes,
            }
          : {}),
        sourceSessionId: connection.sessionId,
      });
    },
    [
      connection.sessionId,
      connection.workspaceCwd,
      connection.standaloneSession?.projectlessOutputDirectory,
      onRightPanelOpen,
    ],
  );

  useEffect(() => {
    if (isRunning) return;
    setStopping(false);
    setStopError('');
  }, [isRunning]);

  const handleStop = async () => {
    if (stopping || !onStop) return;
    setStopping(true);
    setStopError('');
    try {
      const result = await onStop();
      if (!result.cancelled) {
        setStopping(false);
      }
    } catch {
      setStopping(false);
      setStopError(t('tasks.cancelFailed'));
    }
  };

  const transcript = (
    <OptionalShellDetailsProvider value={shellDetails}>
      <MessageList
        messages={messages}
        pendingApproval={null}
        loadingTranscript={connection.loadingTranscript}
        catchingUp={connection.catchingUp}
        isResponding={isRunning}
        isChildSession
        activeTurnStartedAt={isRunning ? rootTool.startTime : undefined}
        workspaceCwd={connection.workspaceCwd || ''}
        hideSessionTimeline
        disableChatNoiseFilter
        firstTurnMetrics={metrics}
        includeSubagentToolUsageInMetrics={false}
        turnFileChanges={fileChangesByTurn}
        sourceSessionId={connection.sessionId}
        turnArtifacts={artifactsByTurn}
        onTurnOutputOpen={handleRightPanelOpen}
        onError={onError}
      />
    </OptionalShellDetailsProvider>
  );

  return (
    <div className={styles.detail}>
      {/* The detail view runs under its own DaemonSessionProvider for the
          subagent session; App's registration mount only covers the main
          session, so register this session's reported artifacts here. */}
      <ReportedArtifactRegistration
        registered={artifacts}
        hydrated={hydrated}
        refresh={refresh}
      />
      <div className={styles.overview}>
        <div className={styles.descriptionRow}>
          {description && (
            <div className={styles.description}>{description}</div>
          )}
          <TaskStatusActions>
            <TaskStatusBadge
              status={effectiveStatus}
              label={statusLabel(effectiveStatus, t)}
            />
            {isRunning && onStop && (
              <TaskStopButton
                busy={stopping}
                onClick={() => void handleStop()}
              />
            )}
          </TaskStatusActions>
        </div>
        {requestedSkills.length > 0 && (
          <section
            className={styles.skillRequests}
            aria-label={requestsLabel}
            tabIndex={0}
          >
            {requestsLabel}:{' '}
            {requestedSkills.map((skill, index) => (
              <span key={skill}>
                {index > 0 && ' · '}
                <bdi>{skill}</bdi>
              </span>
            ))}
          </section>
        )}
        {stopError && <div className={styles.stopError}>{stopError}</div>}
      </div>
      <SubagentOverviewBar
        rootTool={rootTool}
        agentTask={agentTask}
        effectiveStatus={effectiveStatus}
        resolutionMetrics={metrics}
        transcriptToolCount={transcriptToolCount}
        onLocateInTranscript={onLocateInTranscript}
        onAbandon={onAbandon}
      />
      <div className={styles.transcript}>
        {onOpenSubagent ? (
          <SubagentDetailsProvider onOpen={onOpenSubagent}>
            {transcript}
          </SubagentDetailsProvider>
        ) : (
          transcript
        )}
      </div>
    </div>
  );
}

export function SubagentDetail({
  sessionId,
  rootToolCallId,
  initialRootTool,
  workspaceCwd,
  onRightPanelOpen,
  onArtifactsChange,
  onOpenSubagent,
  onError,
}: {
  sessionId: string;
  rootToolCallId: string;
  initialRootTool: ACPToolCall;
  workspaceCwd?: string;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onOpenSubagent?: (
    tool: ACPToolCall,
    sessionId: string,
    workspaceCwd?: string,
  ) => void;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const { t } = useI18n();
  const host = useSubagentDetailHost();
  const workspace = useWorkspace();
  const parentConnection = useConnection();
  const { blocks: parentBlocks, blockChangeSummary: parentBlockChangeSummary } =
    useAnimationFrameTranscriptSnapshot();
  const parentMessages = useMessagesFromBlocks(
    t,
    parentBlocks,
    parentBlockChangeSummary,
  );
  const rootTool =
    (parentConnection.sessionId === sessionId
      ? findSubagentRootTool(parentMessages, rootToolCallId)
      : undefined) ?? initialRootTool;
  const [instance, setInstance] = useState(() => ({
    key: 0,
    clientId: createDetailClientId(),
  }));
  const availability = useDaemonAvailabilityController();
  const [resolution, setResolution] = useState<SubagentResolution>();
  const [loadError, setLoadError] = useState(false);
  const refreshResolutionRef = useRef<(() => void) | null>(null);
  const hostAgentTask =
    host && host.sessionId === sessionId
      ? findAgentTaskForSubagent(
          host.agentTasks,
          rootToolCallId,
          resolution?.taskId,
        )
      : undefined;
  const observedHostTaskRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const signature = hostAgentTask
      ? `${hostAgentTask.id}:${hostAgentTask.status}`
      : undefined;
    const previous = observedHostTaskRef.current;
    observedHostTaskRef.current = signature;
    if (previous !== undefined && previous !== signature) {
      refreshResolutionRef.current?.();
    }
  }, [hostAgentTask]);

  useEffect(() => {
    let cancelled = false;
    let hasResolved = false;
    let retryCount = 0;
    let lastResolvedRunning = false;
    let inFlight = false;
    let refreshOnRecovery = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    setResolution(undefined);
    setLoadError(false);
    const refresh = async () => {
      if (inFlight) return;
      if (availability && availability.getSnapshot() !== 'available') {
        refreshOnRecovery = true;
        return;
      }
      inFlight = true;
      try {
        const resolved = await workspace.client.resolveSubagentSession(
          sessionId,
          rootToolCallId,
        );
        if (cancelled) return;
        hasResolved = true;
        retryCount = 0;
        lastResolvedRunning = resolved.status === 'running';
        setResolution(resolved);
        setLoadError(false);
        if (
          resolved.status === 'running' &&
          (!availability || availability.getSnapshot() === 'available')
        ) {
          refreshTimer = setTimeout(() => void refresh(), 3_000);
        }
      } catch (error) {
        if (
          cancelled ||
          isDaemonUnavailableError(error) ||
          (availability && availability.getSnapshot() !== 'available')
        )
          return;
        if (retryCount < 3) {
          retryCount += 1;
          refreshTimer = setTimeout(() => void refresh(), 3_000);
        } else if (!hasResolved) {
          setLoadError(true);
        } else if (lastResolvedRunning) {
          refreshTimer = setTimeout(() => void refresh(), 30_000);
        }
      } finally {
        inFlight = false;
        if (
          refreshOnRecovery &&
          !cancelled &&
          (!availability || availability.getSnapshot() === 'available')
        ) {
          refreshOnRecovery = false;
          if (refreshTimer) clearTimeout(refreshTimer);
          void refresh();
        }
      }
    };
    const triggerRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      if (inFlight) {
        refreshOnRecovery = true;
      } else {
        void refresh();
      }
    };
    refreshResolutionRef.current = triggerRefresh;
    let wasAvailable = availability?.getSnapshot() === 'available';
    const unsubscribeAvailability = availability?.subscribe(() => {
      const available = availability.getSnapshot() === 'available';
      if (available === wasAvailable) return;
      wasAvailable = available;
      if (refreshTimer) clearTimeout(refreshTimer);
      if (
        available &&
        (refreshOnRecovery || !hasResolved || lastResolvedRunning)
      ) {
        if (inFlight) {
          refreshOnRecovery = true;
        } else {
          refreshOnRecovery = false;
          void refresh();
        }
      }
    });
    void refresh();
    return () => {
      cancelled = true;
      if (refreshResolutionRef.current === triggerRefresh) {
        refreshResolutionRef.current = null;
      }
      unsubscribeAvailability?.();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [availability, instance.key, rootToolCallId, sessionId, workspace.client]);

  if (loadError) {
    return (
      <div className={styles.state}>
        <div>{t('subagent.detailsLoadFailed')}</div>
        <button
          type="button"
          className={styles.retry}
          onClick={() =>
            setInstance((current) => ({
              key: current.key + 1,
              clientId: createDetailClientId(),
            }))
          }
        >
          {t('common.retry')}
        </button>
      </div>
    );
  }
  if (!resolution) {
    return <div className={styles.state}>{t('subagent.detailsLoading')}</div>;
  }

  const isWorkflowRoot = Boolean(
    initialRootTool.rawOutput &&
      typeof initialRootTool.rawOutput === 'object' &&
      'workflowRunId' in initialRootTool.rawOutput,
  );
  const resolvedAgentTask = hostAgentTask;
  const locateInTranscript =
    host?.onLocateToolCall && host.sessionId === sessionId
      ? () =>
          host.onLocateToolCall!(
            resolvedAgentTask &&
              rootToolCallId === resolvedAgentTask.id &&
              resolvedAgentTask.toolUseId
              ? resolvedAgentTask.toolUseId
              : rootToolCallId,
            sessionId,
          )
      : undefined;
  const markCancelled = () => {
    setResolution((current) =>
      current ? { ...current, status: 'cancelled' } : current,
    );
    refreshResolutionRef.current?.();
  };
  const handleAbandon =
    resolvedAgentTask && host?.onCancelAgentTask
      ? async () => {
          try {
            await host.onCancelAgentTask!(resolvedAgentTask.id);
            markCancelled();
          } catch (error) {
            const code = error instanceof Error ? error.message.trim() : '';
            if (code === 'not_running' || code === 'not_found') {
              refreshResolutionRef.current?.();
            }
            throw error;
          }
        }
      : isWorkflowRoot
        ? undefined
        : async () => {
            const result = await workspace.client.cancelSubagentSession(
              sessionId,
              rootToolCallId,
            );
            if (!result.cancelled) {
              refreshResolutionRef.current?.();
              throw new Error(t('tasks.alreadyStopped'));
            }
            markCancelled();
          };

  // A streamed round suppresses its canonical replay on the live connection.
  // Codex uses one round for all commentary, tools and the final answer.
  const rawExecutor =
    rootTool.rawOutput &&
    typeof rootTool.rawOutput === 'object' &&
    (rootTool.rawOutput as Record<string, unknown>)['type'] === 'task_execution'
      ? (rootTool.rawOutput as Record<string, unknown>)['executor']
      : undefined;
  const executesCodex =
    rawExecutor === 'codex' ||
    (rawExecutor === undefined && rootTool.args?.subagent_type === 'codex');
  const settledCodex =
    executesCodex &&
    resolution.status !== 'running' &&
    resolution.status !== 'paused';
  const clientId = settledCodex
    ? `${instance.clientId}-final`
    : instance.clientId;
  return (
    <DaemonSessionProvider
      key={`${clientId}:${resolution.sessionId}`}
      sessionId={resolution.sessionId}
      workspaceCwd={workspaceCwd}
      clientId={clientId}
      maxQueued={256}
      maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
      subagentTranscriptMode="full"
      suppressOwnUserEcho
    >
      <SubagentDetailContent
        rootTool={rootTool}
        resolution={resolution}
        agentTask={resolvedAgentTask}
        onLocateInTranscript={locateInTranscript}
        onAbandon={handleAbandon}
        onRightPanelOpen={onRightPanelOpen}
        onArtifactsChange={onArtifactsChange}
        onOpenSubagent={
          onOpenSubagent
            ? (tool, parentSessionId) =>
                onOpenSubagent(tool, parentSessionId ?? sessionId, workspaceCwd)
            : undefined
        }
        onError={onError}
        onStop={
          isWorkflowRoot
            ? undefined
            : () =>
                workspace.client.cancelSubagentSession(
                  sessionId,
                  rootToolCallId,
                )
        }
      />
    </DaemonSessionProvider>
  );
}
