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
  useState,
  type ReactNode,
} from 'react';
import {
  useActions,
  useConnection,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  buildSwarmTabId,
  getSwarmMemberColor,
  isEffectiveSwarmMember,
  isWorkItemVerifiedDone,
  isWorkItemInReview,
  isWorkItemVerificationFailed,
  dedupeWorkItems,
} from './swarm-helpers';
import type {
  SwarmHydratedSnapshot,
  SwarmMemberRecord,
  SwarmWorkItem,
} from './swarm-types';
import { useSwarmSnapshot } from './useSwarmSnapshot';

type Progress = Pick<
  ReturnType<typeof useSwarmSnapshot>,
  'snapshot' | 'connectionHealth'
>;
const SwarmEnabledContext = createContext(false);

export function useSwarmEnabled() {
  return useContext(SwarmEnabledContext);
}

const SwarmProgressContext = createContext<{
  sessionId?: string;
  panelId?: string | null;
  progress: Progress | null;
  publish: (progress: Progress | null) => void;
} | null>(null);

export function SwarmProgressProvider({
  enabled,
  sessionId,
  panelId,
  children,
}: {
  enabled: boolean;
  sessionId?: string;
  panelId?: string | null;
  children: ReactNode;
}) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const value = useMemo(
    () => ({ sessionId, panelId, progress, publish: setProgress }),
    [sessionId, panelId, progress],
  );
  return (
    <SwarmEnabledContext.Provider value={enabled}>
      <SwarmProgressContext.Provider value={enabled ? value : null}>
        {children}
      </SwarmProgressContext.Provider>
    </SwarmEnabledContext.Provider>
  );
}

export function usePublishSwarmProgress(
  snapshot: SwarmHydratedSnapshot | null,
  connectionHealth: Progress['connectionHealth'],
) {
  const publish = useContext(SwarmProgressContext)?.publish;
  useEffect(() => {
    if (!publish) return;
    publish({ snapshot, connectionHealth });
    return () => publish(null);
  }, [publish, snapshot, connectionHealth]);
}

function workerStatus(member: SwarmMemberRecord, tasks: SwarmWorkItem[]) {
  if (member.state === 'stopped') return 'swarm.members.state.stopped';
  if (member.awaitingApproval) return 'swarm.overview.badgeAwaitingApproval';
  if (
    tasks.some(
      (task) => task.status === 'blocked' && !isWorkItemVerifiedDone(task),
    )
  )
    return 'swarm.overview.threadStatus.blocked';
  if (member.state === 'working') return 'swarm.members.state.working';
  if (tasks.some(isWorkItemVerificationFailed))
    return 'swarm.overview.badgeVerificationFailed';
  if (tasks.some(isWorkItemInReview)) return 'swarm.overview.badgeInReview';
  if (tasks.length && tasks.every(isWorkItemVerifiedDone))
    return 'swarm.overview.threadStatus.done';
  return 'swarm.members.state.waiting';
}

function ProgressSummary({ snapshot, connectionHealth }: Progress) {
  const { t } = useI18n();
  if (!snapshot) return null;
  const workers = snapshot.members.filter(
    (member) => member.role !== 'coordinator' && isEffectiveSwarmMember(member),
  );
  const items = dedupeWorkItems(snapshot.plan);
  if (!workers.length && !items.length) return null;
  const failed = items.filter(isWorkItemVerificationFailed).length;
  return (
    <div
      className="flex w-full flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs text-muted-foreground"
      data-testid="swarm-chat-progress"
      role="status"
    >
      {connectionHealth !== 'live' && (
        <span>{t(`swarm.connection.${connectionHealth}`)}</span>
      )}
      {workers.length > 0 && (
        <span className="font-medium text-foreground">
          {t('swarm.chat.workers', { count: workers.length })}
        </span>
      )}
      {items.length > 0 && (
        <span className="tabular-nums">
          {t('swarm.overview.progressLabel', {
            done: items.filter(isWorkItemVerifiedDone).length,
            total: items.length,
          })}
        </span>
      )}
      {failed > 0 && (
        <span className="text-destructive">
          {t('swarm.overview.metricFailed', { count: failed })}
        </span>
      )}
      {workers.map((member) => {
        const tasks = items.filter((item) =>
          item.owners.some(
            (owner) => owner.toLowerCase() === member.name.toLowerCase(),
          ),
        );
        const status =
          connectionHealth === 'history'
            ? 'swarm.members.state.stopped'
            : workerStatus(member, tasks);
        return (
          <span
            key={member.name}
            className="inline-flex max-w-full flex-wrap items-center gap-1"
          >
            <span
              className="size-1.5 rounded-full"
              style={{ backgroundColor: getSwarmMemberColor(member) }}
              aria-hidden="true"
            />
            <bdi className="font-medium text-foreground">@{member.name}</bdi>{' '}
            {t(status)}
          </span>
        );
      })}
    </div>
  );
}

function ChatOnlyProgress({
  sessionId,
  swarmId,
}: {
  sessionId: string;
  swarmId: string;
}) {
  const connection = useConnection();
  const { getSwarm } = useActions();
  const { snapshot, connectionHealth } = useSwarmSnapshot({
    sessionId,
    swarmId,
    connectionStatus: connection.status,
    swarmUpdate: connection.swarmUpdate,
    getSwarm,
  });
  return (
    <ProgressSummary snapshot={snapshot} connectionHealth={connectionHealth} />
  );
}

export function SwarmChatProgress({
  sessionId,
  swarmId,
}: {
  sessionId: string;
  swarmId: string;
}) {
  const owner = useContext(SwarmProgressContext);
  if (owner?.sessionId !== sessionId) return null;
  const id = buildSwarmTabId(sessionId, swarmId);
  // Only subscribe here while the panel for this goal is closed.
  if (owner.panelId !== id) {
    return (
      <ChatOnlyProgress key={id} sessionId={sessionId} swarmId={swarmId} />
    );
  }
  const { progress } = owner;
  const swarm = progress?.snapshot?.swarm;
  if (!progress || swarm?.sessionId !== sessionId || swarm.swarmId !== swarmId)
    return null;
  return <ProgressSummary {...progress} />;
}
