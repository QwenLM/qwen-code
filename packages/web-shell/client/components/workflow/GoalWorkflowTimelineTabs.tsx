import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  DaemonSessionArtifact,
  DaemonSessionGoalStage,
} from '@qwen-code/sdk/daemon';
import {
  ArrowDownIcon,
  ArrowUpRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PauseIcon,
  PlayIcon,
  SearchIcon,
  SkipBackIcon,
} from 'lucide-react';
import type { Message, TodoItem } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { GoalStageFlowGraph } from './GoalStageFlowGraph';
import type { GoalStageDetail } from './goal-stages-adapter';
import {
  buildGoalStageTimelineFrames,
  type GoalStageLogEntry,
} from './goal-stages-timeline';
import {
  buildSessionWorkflowProjection,
  workflowClock,
  type SessionWorkflowProjection,
} from './session-workflow-model';
import styles from './SessionWorkflowInspector.module.css';

const TIMELINE_PLAY_INTERVAL_MS = 900;

export interface GoalWorkflowLogTabProps {
  panelId: string;
  labelledById: string;
  logQuery: string;
  setLogQuery: Dispatch<SetStateAction<string>>;
  logEntries: readonly GoalStageLogEntry[];
  projection: SessionWorkflowProjection;
  onOpenArtifact?: (artifactId: string) => void;
  onSelectStage: (stageId: string) => void;
}

export function GoalWorkflowLogTab({
  panelId,
  labelledById,
  logQuery,
  setLogQuery,
  logEntries,
  projection,
  onOpenArtifact,
  onSelectStage,
}: GoalWorkflowLogTabProps) {
  const { language, t } = useI18n();
  const logListRef = useRef<HTMLDivElement>(null);

  const filteredEntries = useMemo(() => {
    const query = logQuery.trim().toLowerCase();
    if (!query) return logEntries;
    return logEntries.filter((entry) =>
      `${entry.title} ${entry.detail ?? ''} ${entry.actor} ${entry.kind}`
        .toLowerCase()
        .includes(query),
    );
  }, [logEntries, logQuery]);

  return (
    <div
      id={panelId}
      className={styles.tabPanel}
      role="tabpanel"
      aria-labelledby={labelledById}
      data-testid="workflow-panel-log"
    >
      <div className={styles.logSearchBar}>
        <SearchIcon aria-hidden="true" />
        <input
          type="search"
          className={styles.logSearchInput}
          value={logQuery}
          onChange={(event) => setLogQuery(event.target.value)}
          placeholder={t('workflow.goal.logSearchPlaceholder')}
          aria-label={t('workflow.goal.logSearchPlaceholder')}
          data-testid="workflow-log-search"
        />
      </div>

      <div
        className={styles.logList}
        ref={logListRef}
        data-testid="workflow-log-list"
      >
        {filteredEntries.length === 0 ? (
          <p className={styles.logEmpty}>{t('workflow.goal.logEmpty')}</p>
        ) : (
          filteredEntries.map((entry) => {
            const canOpenArtifact = Boolean(entry.artifactId && onOpenArtifact);
            const canSelectStage = Boolean(
              entry.stageId && projection.todosById.has(entry.stageId),
            );
            const body = (
              <>
                <div className={styles.logEntryHeader}>
                  <span className={styles.logKindPill} data-kind={entry.kind}>
                    {entry.actor}
                  </span>
                  <span className={styles.logMetaRight}>
                    <span className={styles.logSeq}>#{entry.seq}</span>
                    {entry.timestamp !== undefined && (
                      <>
                        <span aria-hidden="true">·</span>
                        <time
                          className={styles.logTime}
                          dateTime={new Date(entry.timestamp).toISOString()}
                        >
                          {workflowClock(entry.timestamp, language)}
                        </time>
                      </>
                    )}
                  </span>
                </div>
                <strong className={styles.logTitle}>{entry.title}</strong>
                {entry.detail && (
                  <p className={styles.logDetail}>{entry.detail}</p>
                )}
              </>
            );
            return canOpenArtifact || canSelectStage ? (
              <button
                key={entry.id}
                type="button"
                className={styles.logCard}
                data-testid={`workflow-log-entry-${entry.seq}`}
                onClick={() => {
                  if (canOpenArtifact && entry.artifactId) {
                    onOpenArtifact?.(entry.artifactId);
                  } else if (canSelectStage && entry.stageId) {
                    onSelectStage(entry.stageId);
                  }
                }}
              >
                {body}
              </button>
            ) : (
              <div
                key={entry.id}
                className={styles.logCard}
                data-testid={`workflow-log-entry-${entry.seq}`}
              >
                {body}
              </div>
            );
          })
        )}
        {filteredEntries.length > 0 && (
          <button
            type="button"
            className={styles.logLatestButton}
            data-testid="workflow-log-latest"
            onClick={() => {
              if (logListRef.current) {
                logListRef.current.scrollTop = logListRef.current.scrollHeight;
              }
            }}
          >
            <ArrowDownIcon aria-hidden="true" />
            <span>{t('workflow.goal.logLatest')}</span>
          </button>
        )}
      </div>
    </div>
  );
}

export interface GoalWorkflowGraphTabProps {
  panelId: string;
  labelledById: string;
  pinnedFrameIndex: number | null;
  setPinnedFrameIndex: Dispatch<SetStateAction<number | null>>;
  messages: readonly Message[];
  stages: readonly DaemonSessionGoalStage[];
  todos: readonly TodoItem[];
  pendingActionIds: ReadonlySet<string>;
  projection: SessionWorkflowProjection;
  stageDetails?: ReadonlyMap<string, GoalStageDetail>;
  artifacts: readonly DaemonSessionArtifact[];
  selectedTodoId?: string;
  onSelectStage: (stageId: string) => void;
  onExpandGraph: () => void;
}

export function GoalWorkflowGraphTab({
  panelId,
  labelledById,
  pinnedFrameIndex,
  setPinnedFrameIndex,
  messages,
  stages,
  todos,
  pendingActionIds,
  projection,
  stageDetails,
  artifacts,
  selectedTodoId,
  onSelectStage,
  onExpandGraph,
}: GoalWorkflowGraphTabProps) {
  const { t } = useI18n();
  // Playback ends when this tab unmounts, so only the pinned frame is lifted.
  const [isPlaying, setIsPlaying] = useState(false);

  const frames = useMemo(
    () =>
      todos.length > 0
        ? buildGoalStageTimelineFrames(
            messages,
            stages,
            todos,
            pendingActionIds,
          )
        : [],
    [messages, pendingActionIds, stages, todos],
  );

  const maxIndex = Math.max(0, frames.length - 1);
  const frameIndex =
    pinnedFrameIndex === null
      ? maxIndex
      : Math.min(Math.max(0, pinnedFrameIndex), maxIndex);
  const isLive = frameIndex === maxIndex;
  const activeFrame = frames[frameIndex];

  useEffect(() => {
    if (!isPlaying) return;
    if (maxIndex === 0 || isLive) {
      setIsPlaying(false);
      return;
    }
    const timer = window.setInterval(() => {
      setPinnedFrameIndex((prev) => {
        const next = (prev ?? maxIndex) + 1;
        return next >= maxIndex ? null : next;
      });
    }, TIMELINE_PLAY_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isLive, isPlaying, maxIndex, setPinnedFrameIndex]);

  // Only derive a replay projection when scrubbing a historical frame;
  // the live frame reuses `projection` with 0 extra builds.
  const activeProjection = useMemo(() => {
    if (isLive || !activeFrame) return projection;
    return buildSessionWorkflowProjection(
      activeFrame.todos,
      [],
      [],
      activeFrame.pendingActionTodoIds.size > 0
        ? { pendingActionTodoIds: activeFrame.pendingActionTodoIds }
        : undefined,
    );
  }, [activeFrame, isLive, projection]);

  if (!activeFrame) return null;

  const jumpTo = (index: number | null) => {
    setIsPlaying(false);
    setPinnedFrameIndex(index !== null && index >= maxIndex ? null : index);
  };

  const playLabel = t(
    isPlaying ? 'workflow.goal.timelinePause' : 'workflow.goal.timelinePlay',
  );
  const transportButtons = [
    {
      id: 'first',
      label: t('workflow.goal.timelineFirst'),
      disabled: frameIndex === 0,
      onClick: () => jumpTo(0),
      icon: <SkipBackIcon aria-hidden="true" />,
    },
    {
      id: 'prev',
      label: t('workflow.goal.timelinePrev'),
      disabled: frameIndex === 0,
      onClick: () => jumpTo(Math.max(0, frameIndex - 1)),
      icon: <ChevronLeftIcon aria-hidden="true" />,
    },
    {
      id: 'play',
      label: playLabel,
      disabled: maxIndex === 0,
      primary: true,
      onClick: () => {
        if (isPlaying) {
          setIsPlaying(false);
          return;
        }
        if (frameIndex >= maxIndex) setPinnedFrameIndex(0);
        setIsPlaying(true);
      },
      icon: isPlaying ? (
        <PauseIcon aria-hidden="true" />
      ) : (
        <PlayIcon aria-hidden="true" />
      ),
    },
    {
      id: 'next',
      label: t('workflow.goal.timelineNext'),
      disabled: isLive,
      onClick: () => jumpTo(frameIndex + 1),
      icon: <ChevronRightIcon aria-hidden="true" />,
    },
  ];

  return (
    <div
      id={panelId}
      className={styles.tabPanel}
      role="tabpanel"
      aria-labelledby={labelledById}
      data-testid="workflow-panel-graph"
    >
      <div className={styles.timelineBar} data-testid="workflow-graph-timeline">
        <div className={styles.timelineControls}>
          <div className={styles.timelineTransportGroup}>
            {transportButtons.map((btn) => (
              <button
                key={btn.id}
                type="button"
                className={
                  btn.primary
                    ? `${styles.timelineIconButton} ${styles.timelinePlayButton}`
                    : styles.timelineIconButton
                }
                aria-label={btn.label}
                title={btn.label}
                data-testid={`workflow-timeline-${btn.id}`}
                disabled={btn.disabled}
                onClick={btn.onClick}
              >
                {btn.icon}
              </button>
            ))}
          </div>
          <input
            type="range"
            className={styles.timelineSlider}
            min={0}
            max={maxIndex}
            value={frameIndex}
            aria-label={t('workflow.goal.tabGraph')}
            data-testid="workflow-timeline-scrubber"
            onChange={(event) => jumpTo(Number(event.target.value))}
          />
          <button
            type="button"
            className={styles.timelineLivePill}
            data-active={isLive || undefined}
            data-testid="workflow-timeline-live"
            title={t('workflow.goal.timelineJumpLive')}
            onClick={() => jumpTo(null)}
          >
            <span className={styles.timelineLiveDot} aria-hidden="true" />
            {t('workflow.goal.live')}
          </button>
        </div>
        <div
          className={styles.timelineReadout}
          data-testid="workflow-timeline-readout"
        >
          <span>
            {frameIndex + 1} / {frames.length} ·{' '}
            {isLive ? t('workflow.goal.live') : activeFrame.label}
          </span>
        </div>
      </div>

      <GoalStageFlowGraph
        todos={activeFrame.todos}
        projection={activeProjection}
        stageDetails={stageDetails}
        artifacts={artifacts}
        selectedTodoId={selectedTodoId}
        onSelectStage={onSelectStage}
        variant="inspector"
      />

      <div className={styles.graphFooter}>
        <div className={styles.graphLegend}>
          {(
            [
              ['done', 'workflow.goal.legendCompleted'],
              ['running', 'workflow.goal.legendActive'],
              ['attention', 'workflow.goal.legendAttention'],
            ] as const
          ).map(([tone, key]) => (
            <span key={tone}>
              <i
                className={styles.legendLine}
                data-tone={tone}
                aria-hidden="true"
              />
              {t(key)}
            </span>
          ))}
        </div>
        <button
          className={styles.graphFullscreenLink}
          data-plan-interactive
          onClick={onExpandGraph}
          type="button"
        >
          <span>{t('workflow.goal.fullscreenGraph')}</span>
          <ArrowUpRightIcon aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
