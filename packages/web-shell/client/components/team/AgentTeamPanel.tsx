/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  RefreshCwIcon,
  SquareArrowOutUpRightIcon,
  UsersIcon,
} from 'lucide-react';
import type {
  DaemonSessionTeamLifecycleState,
  DaemonSessionTeamMember,
  DaemonSessionTeamMemberStatus,
  DaemonSessionTeamQuery,
  DaemonSessionTeamResponse,
  DaemonSessionTeamSnapshot,
  DaemonSessionTeamTask,
  DaemonSessionTeamTaskStatus,
  DaemonSessionTeamTaskSubmissionState,
  DaemonSessionTeamTaskVerificationState,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import {
  buildTeamActivitySignature,
  countMemberOwnedTasks,
  findMemberSubagentTool,
  getActiveTaskBlockers,
  summarizeTeamTasks,
} from './team-helpers';
import styles from './AgentTeamPanel.module.css';

const LIVE_POLL_INTERVAL_MS = 3_000;
const EMPTY_TASKS: readonly DaemonSessionTeamTask[] = [];
const EMPTY_MEMBERS: readonly DaemonSessionTeamMember[] = [];

type TeamPanelTab = 'overview' | 'members';
type StaleReason = 'disconnected' | 'error' | null;

export interface AgentTeamPanelProps {
  sessionId: string;
  teamName: string;
  teamCreatedAt?: number;
  toolCallId?: string;
  workspaceCwd?: string;
  connectionStatus: string;
  messages: readonly Message[];
  getTeam: (
    query?: DaemonSessionTeamQuery,
    targetSessionId?: string,
  ) => Promise<DaemonSessionTeamResponse>;
  onOpenMemberSession?: (target: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
  onOpenMemberSubagent?: (tool: ACPToolCall, parentSessionId: string) => void;
}

function memberStatusTone(
  status: DaemonSessionTeamMemberStatus,
): 'live' | 'done' | 'error' | 'idle' {
  switch (status) {
    case 'running':
      return 'live';
    case 'completed':
      return 'done';
    case 'failed':
      return 'error';
    case 'idle':
    case 'cancelled':
      return 'idle';
  }
}

function taskStatusTone(
  status: DaemonSessionTeamTaskStatus,
): 'live' | 'done' | 'idle' {
  switch (status) {
    case 'in_progress':
      return 'live';
    case 'completed':
      return 'done';
    case 'pending':
      return 'idle';
  }
}

function submissionTone(
  state: DaemonSessionTeamTaskSubmissionState,
): 'attention' | 'error' | 'idle' {
  switch (state) {
    case 'submitted':
      return 'attention';
    case 'rejected':
      return 'error';
    case 'not_submitted':
      return 'idle';
  }
}

function verificationTone(
  state: DaemonSessionTeamTaskVerificationState,
): 'done' | 'live' | 'attention' | 'error' | 'idle' {
  switch (state) {
    case 'passed':
      return 'done';
    case 'in_progress':
      return 'live';
    case 'pending':
      return 'attention';
    case 'failed':
      return 'error';
    case 'unverified':
      return 'idle';
  }
}

function lifecycleTone(
  state: DaemonSessionTeamLifecycleState | null,
  staleReason: StaleReason,
): 'live' | 'attention' | 'idle' {
  if (staleReason) return 'attention';
  if (state === 'live') return 'live';
  if (state === 'replaced') return 'attention';
  return 'idle';
}

export function AgentTeamPanel({
  sessionId,
  teamName,
  teamCreatedAt,
  toolCallId,
  workspaceCwd,
  connectionStatus,
  messages,
  getTeam,
  onOpenMemberSession,
  onOpenMemberSubagent,
}: AgentTeamPanelProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<TeamPanelTab>('overview');
  const [snapshot, setSnapshot] = useState<DaemonSessionTeamSnapshot | null>(
    null,
  );
  const [lifecycleState, setLifecycleState] =
    useState<DaemonSessionTeamLifecycleState | null>(null);
  const [staleReason, setStaleReason] = useState<StaleReason>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const instanceKey = `${sessionId}:${teamName}:${teamCreatedAt ?? ''}:${toolCallId ?? ''}`;
  const instanceKeyRef = useRef(instanceKey);
  instanceKeyRef.current = instanceKey;
  const inFlightRef = useRef(false);

  const isConnected = connectionStatus === 'connected';
  const isConnectedRef = useRef(isConnected);
  isConnectedRef.current = isConnected;
  const activitySignature = useMemo(
    () => buildTeamActivitySignature(messages),
    [messages],
  );

  // Reset cached state whenever the panel switches to a distinct team instance
  // so a new team with the same name never reuses stale data from an older one.
  useEffect(() => {
    setSnapshot(null);
    setLifecycleState(null);
    setStaleReason(isConnectedRef.current ? null : 'disconnected');
    setLoading(isConnectedRef.current);
    setRefreshing(false);
    inFlightRef.current = false;
  }, [instanceKey]);

  const fetchTeam = useCallback(
    async (opts?: { manual?: boolean }) => {
      if (!isConnected) {
        setStaleReason('disconnected');
        setLoading(false);
        return;
      }
      if (inFlightRef.current && !opts?.manual) return;
      inFlightRef.current = true;
      const capturedKey = instanceKeyRef.current;
      setRefreshing(true);
      try {
        const response = await getTeam(
          {
            teamName,
            ...(teamCreatedAt !== undefined
              ? { createdAt: teamCreatedAt }
              : {}),
          },
          sessionId,
        );
        if (instanceKeyRef.current !== capturedKey) return;
        setLifecycleState(response.state);
        if (response.team) {
          setSnapshot(response.team);
        } else if (response.state === 'replaced') {
          setSnapshot(null);
        }
        setStaleReason(null);
      } catch {
        if (instanceKeyRef.current !== capturedKey) return;
        setStaleReason('error');
      } finally {
        if (instanceKeyRef.current === capturedKey) {
          inFlightRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [getTeam, isConnected, sessionId, teamCreatedAt, teamName],
  );

  // Preserve last view & mark stale on disconnect; the fetch effect below
  // automatically refreshes as soon as `isConnected` becomes true again.
  useEffect(() => {
    if (!isConnected) {
      setStaleReason('disconnected');
      setLoading(false);
    }
  }, [isConnected]);

  // Initial load and refresh when relevant tool calls finish in this session.
  useEffect(() => {
    if (!isConnected) return;
    void fetchTeam();
  }, [activitySignature, fetchTeam, instanceKey, isConnected]);

  // Periodic live polling while connected and not terminal/replaced.
  useEffect(() => {
    if (!isConnected) return;
    if (lifecycleState === 'ended' || lifecycleState === 'replaced') return;
    const timer = window.setInterval(() => {
      void fetchTeam();
    }, LIVE_POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [fetchTeam, isConnected, lifecycleState]);

  const tasks = snapshot?.tasks ?? EMPTY_TASKS;
  const members = snapshot?.members ?? EMPTY_MEMBERS;
  const taskById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );
  const memberByKey = useMemo(() => {
    const map = new Map<string, DaemonSessionTeamMember>();
    for (const member of members) {
      map.set(member.name.toLowerCase(), member);
      map.set(member.agentId.toLowerCase(), member);
    }
    return map;
  }, [members]);
  const taskSummary = useMemo(() => summarizeTeamTasks(tasks), [tasks]);
  const progressPercent =
    taskSummary.total > 0
      ? Math.round((taskSummary.completed / taskSummary.total) * 100)
      : 0;

  const badgeLabel = staleReason
    ? t('team.state.stale')
    : lifecycleState === 'live'
      ? t('team.state.live')
      : lifecycleState === 'persisted'
        ? t('team.state.persisted')
        : lifecycleState === 'ended'
          ? t('team.state.ended')
          : lifecycleState === 'replaced'
            ? t('team.state.replaced')
            : t('team.state.persisted');

  const renderTaskCard = (task: DaemonSessionTeamTask) => {
    const ownerMember = task.owner
      ? memberByKey.get(task.owner.toLowerCase())
      : undefined;
    const activeBlockers = getActiveTaskBlockers(task, taskById);
    const hasSubmission = task.submissionState !== undefined;
    const hasVerification = task.verificationState !== undefined;
    // If a worker submitted the task without an explicit verification state,
    // surface unverified separately so submission is never misread as a pass.
    const effectiveVerification:
      | DaemonSessionTeamTaskVerificationState
      | undefined =
      task.verificationState ??
      (task.submissionState === 'submitted' ? 'unverified' : undefined);

    return (
      <article
        key={task.id}
        className={styles.taskCard}
        data-testid={`team-task-${task.id}`}
      >
        <div className={styles.taskTop}>
          <div className={styles.taskTitleRow}>
            <span className={styles.taskId}>#{task.id}</span>
            <span className={styles.taskSubject}>{task.subject}</span>
          </div>
          <span
            className={styles.statePill}
            data-tone={taskStatusTone(task.status)}
          >
            {t(`team.taskStatus.${task.status}`)}
          </span>
        </div>

        <div className={styles.badgeRow}>
          <span className={styles.ownerBadge}>
            <span
              className={styles.colorDot}
              style={
                ownerMember?.color
                  ? { backgroundColor: ownerMember.color }
                  : undefined
              }
              aria-hidden="true"
            />
            {ownerMember?.name ?? task.owner ?? t('team.unassigned')}
          </span>

          {hasSubmission && task.submissionState && (
            <span
              className={styles.statePill}
              data-tone={submissionTone(task.submissionState)}
              data-testid={`team-task-${task.id}-submission`}
            >
              {t(`team.submission.${task.submissionState}`)}
            </span>
          )}

          {(hasVerification || effectiveVerification !== undefined) &&
            effectiveVerification && (
              <span
                className={styles.statePill}
                data-tone={verificationTone(effectiveVerification)}
                data-testid={`team-task-${task.id}-verification`}
              >
                {t(`team.verification.${effectiveVerification}`)}
              </span>
            )}

          {activeBlockers.length > 0 && (
            <span
              className={styles.blockerChip}
              data-testid={`team-task-${task.id}-blockers`}
            >
              {t('team.blockedBy', {
                ids: activeBlockers.map((id) => `#${id}`).join(', '),
              })}
            </span>
          )}

          {task.blocks.length > 0 && (
            <span className={styles.blocksChip}>
              {t('team.blocks', {
                ids: task.blocks.map((id) => `#${id}`).join(', '),
              })}
            </span>
          )}
        </div>

        {(task.activeForm || task.description) && (
          <p className={styles.taskDescription}>
            {task.status === 'in_progress' && task.activeForm
              ? task.activeForm
              : task.description}
          </p>
        )}

        {task.submissionSummary && (
          <p className={styles.taskSummaryNote}>{task.submissionSummary}</p>
        )}
        {task.verificationSummary && (
          <p className={styles.taskSummaryNote}>{task.verificationSummary}</p>
        )}
      </article>
    );
  };

  const renderMemberCard = (member: DaemonSessionTeamMember) => {
    const ownedCount = countMemberOwnedTasks(member, tasks);
    const matchingSubagentTool = findMemberSubagentTool(member, messages);
    const canOpenDedicatedSession =
      !member.isLead &&
      Boolean(
        member.sessionId &&
          member.sessionId !== sessionId &&
          workspaceCwd &&
          onOpenMemberSession,
      );
    const canOpenSubagent =
      !member.isLead &&
      !canOpenDedicatedSession &&
      Boolean(matchingSubagentTool && onOpenMemberSubagent);

    return (
      <article
        key={member.agentId}
        className={styles.memberCard}
        data-testid={`team-member-${member.name}`}
      >
        <div className={styles.memberTop}>
          <div className={styles.memberIdentity}>
            <span
              className={styles.colorDot}
              style={
                member.color ? { backgroundColor: member.color } : undefined
              }
              aria-hidden="true"
            />
            <span className={styles.memberName}>{member.name}</span>
            <span className={styles.roleBadge}>
              {member.isLead
                ? t('team.roleLead')
                : member.agentType || t('team.roleTeammate')}
            </span>
            {member.readOnly && (
              <span className={styles.roleBadge}>
                {t('team.badgeReadOnly')}
              </span>
            )}
            {member.planModeRequired && (
              <span className={styles.roleBadge}>
                {t('team.badgePlanMode')}
              </span>
            )}
          </div>

          <span
            className={styles.statePill}
            data-tone={memberStatusTone(member.status)}
            data-testid={`team-member-${member.name}-status`}
          >
            {t(`team.memberStatus.${member.status}`)}
          </span>
        </div>

        {member.currentActivity && (
          <p className={styles.memberActivity}>{member.currentActivity}</p>
        )}

        <div className={styles.memberFooter}>
          <div className={styles.memberMeta}>
            <span>{t('team.ownedTasks', { count: ownedCount })}</span>
            {member.model && <span>{member.model}</span>}
            {member.lastActivityAt && (
              <span>
                {formatRelativeTime(
                  new Date(member.lastActivityAt).toISOString(),
                  t,
                )}
              </span>
            )}
            {member.isLead && <span>{t('team.currentConversation')}</span>}
          </div>

          {canOpenDedicatedSession &&
            member.sessionId &&
            workspaceCwd &&
            onOpenMemberSession && (
              <button
                type="button"
                className={styles.openConversationButton}
                onClick={() =>
                  onOpenMemberSession({
                    sessionId: member.sessionId!,
                    workspaceCwd,
                    label: member.name,
                  })
                }
              >
                <SquareArrowOutUpRightIcon aria-hidden="true" />
                {t('team.openConversation')}
              </button>
            )}

          {canOpenSubagent && matchingSubagentTool && onOpenMemberSubagent && (
            <button
              type="button"
              className={styles.openConversationButton}
              onClick={() =>
                onOpenMemberSubagent(matchingSubagentTool, sessionId)
              }
            >
              <SquareArrowOutUpRightIcon aria-hidden="true" />
              {t('team.openConversation')}
            </button>
          )}
        </div>
      </article>
    );
  };

  return (
    <div className={styles.panel} data-testid="agent-team-panel">
      <header className={styles.headerCard}>
        <div className={styles.headerTop}>
          <div className={styles.headerIdentity}>
            <div className={styles.eyebrowRow}>
              <UsersIcon size={13} aria-hidden="true" />
              <span className={styles.eyebrow}>{t('team.eyebrow')}</span>
            </div>
            <h2 className={styles.teamName}>{snapshot?.name ?? teamName}</h2>
          </div>

          <div className={styles.headerActions}>
            <span
              className={styles.statePill}
              data-tone={lifecycleTone(lifecycleState, staleReason)}
              data-testid="agent-team-state-pill"
            >
              {badgeLabel}
            </span>
            <button
              type="button"
              className={styles.refreshButton}
              disabled={!isConnected || refreshing}
              onClick={() => void fetchTeam({ manual: true })}
              aria-label={t('team.refresh')}
            >
              <RefreshCwIcon
                className={refreshing ? styles.spinning : undefined}
                aria-hidden="true"
              />
              {refreshing ? t('team.refreshing') : t('team.refresh')}
            </button>
          </div>
        </div>

        {snapshot?.description && (
          <p className={styles.description}>{snapshot.description}</p>
        )}

        {staleReason && (
          <div
            className={styles.noticeBanner}
            role="status"
            data-testid="agent-team-stale-banner"
          >
            <AlertTriangleIcon aria-hidden="true" />
            <span>
              {staleReason === 'disconnected'
                ? t('team.staleDisconnected')
                : t('team.staleError')}
            </span>
          </div>
        )}

        {!staleReason && lifecycleState === 'ended' && (
          <div
            className={styles.noticeBanner}
            role="status"
            data-testid="agent-team-ended-banner"
          >
            <AlertTriangleIcon aria-hidden="true" />
            <span>{t('team.endedNotice')}</span>
          </div>
        )}

        {!staleReason && lifecycleState === 'replaced' && (
          <div
            className={styles.noticeBanner}
            role="status"
            data-testid="agent-team-replaced-banner"
          >
            <AlertTriangleIcon aria-hidden="true" />
            <span>{t('team.replacedNotice')}</span>
          </div>
        )}
      </header>

      <div className={styles.tabBar} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'overview'}
          className={styles.tabButton}
          onClick={() => setActiveTab('overview')}
        >
          {t('team.tabOverview')}
          <span className={styles.tabCount}>{tasks.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'members'}
          className={styles.tabButton}
          onClick={() => setActiveTab('members')}
        >
          {t('team.tabMembers')}
          <span className={styles.tabCount}>{members.length}</span>
        </button>
      </div>

      {loading && !snapshot ? (
        <div className={styles.emptyCard} role="status">
          {t('team.loading')}
        </div>
      ) : !snapshot ? (
        <div className={styles.emptyCard} role="status">
          {lifecycleState === 'replaced'
            ? t('team.replacedNotice')
            : lifecycleState === 'ended'
              ? t('team.endedNotice')
              : t('team.notFound')}
        </div>
      ) : activeTab === 'overview' ? (
        <>
          <section className={styles.progressSection}>
            <div className={styles.progressHeader}>
              <span className={styles.progressTitle}>
                {t('team.progressLabel', {
                  completed: taskSummary.completed,
                  total: taskSummary.total,
                })}
              </span>
              <span className={styles.updatedMeta}>
                {t('team.lastUpdated', {
                  time: formatRelativeTime(
                    new Date(snapshot.updatedAt).toISOString(),
                    t,
                  ),
                })}
              </span>
            </div>

            <div className={styles.progressTrack} aria-hidden="true">
              <span
                className={styles.progressFill}
                style={{ width: `${progressPercent}%` }}
              />
            </div>

            <div className={styles.metricsRow}>
              <span className={styles.metricChip} data-tone="running">
                {t('team.metricInProgress', { count: taskSummary.inProgress })}
              </span>
              <span className={styles.metricChip}>
                {t('team.metricPending', { count: taskSummary.pending })}
              </span>
              {taskSummary.blocked > 0 && (
                <span className={styles.metricChip} data-tone="attention">
                  {t('team.metricBlocked', { count: taskSummary.blocked })}
                </span>
              )}
              {taskSummary.hasVerificationSignals && (
                <>
                  <span className={styles.metricChip} data-tone="done">
                    {t('team.metricVerified', {
                      count: taskSummary.verifiedPassed,
                    })}
                  </span>
                  {taskSummary.submittedAwaitingVerification > 0 && (
                    <span className={styles.metricChip} data-tone="attention">
                      {t('team.metricSubmittedUnverified', {
                        count: taskSummary.submittedAwaitingVerification,
                      })}
                    </span>
                  )}
                  {taskSummary.verificationFailed > 0 && (
                    <span className={styles.metricChip} data-tone="error">
                      {t('team.metricVerificationFailed', {
                        count: taskSummary.verificationFailed,
                      })}
                    </span>
                  )}
                </>
              )}
            </div>
          </section>

          <section className={styles.listSection}>
            <div className={styles.sectionHeading}>
              <span>{t('team.tasksHeading')}</span>
              <span>{tasks.length}</span>
            </div>
            {tasks.length === 0 ? (
              <div className={styles.emptyCard}>{t('team.noTasks')}</div>
            ) : (
              <div className={styles.cardList}>{tasks.map(renderTaskCard)}</div>
            )}
          </section>
        </>
      ) : (
        <section className={styles.listSection}>
          <div className={styles.sectionHeading}>
            <span>{t('team.membersHeading')}</span>
            <span>{members.length}</span>
          </div>
          {members.length === 0 ? (
            <div className={styles.emptyCard}>{t('team.noMembers')}</div>
          ) : (
            <div className={styles.cardList}>
              {members.map(renderMemberCard)}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
