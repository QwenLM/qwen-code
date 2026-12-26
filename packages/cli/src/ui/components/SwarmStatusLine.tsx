/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  SwarmBoardMessage,
  SwarmMemberRecord,
  SwarmSnapshotResponse,
} from '@qwen-code/qwen-code-core/agents/swarm/types.js';
import type { SwarmManager } from '@qwen-code/qwen-code-core/agents/swarm/swarm-manager.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { sanitizeTerminalText } from '../utils/textUtils.js';

export interface SwarmStatusSummary {
  swarmId: string;
  title: string;
  head: number;
  workingCount: number;
  activeCount: number;
  awaitingApprovalCount: number;
  latestPost?: SwarmBoardMessage;
}

export function summarizeSwarmSnapshot(
  snapshot: SwarmSnapshotResponse | null | undefined,
): SwarmStatusSummary | null {
  if (
    !snapshot ||
    snapshot.state === 'not_found' ||
    snapshot.unchanged ||
    !snapshot.swarm
  ) {
    return null;
  }
  const nonCoordinator = snapshot.members.filter(
    (m: SwarmMemberRecord) => m.name !== 'coordinator' && m.state !== 'killed',
  );
  const workingCount = nonCoordinator.filter(
    (m: SwarmMemberRecord) => m.state === 'working',
  ).length;
  const awaitingApprovalCount = nonCoordinator.filter(
    (m: SwarmMemberRecord) => m.awaitingApproval === true,
  ).length;
  const latestPost =
    snapshot.posts.length > 0
      ? snapshot.posts[snapshot.posts.length - 1]
      : undefined;

  return {
    swarmId: snapshot.swarm.swarmId,
    title: snapshot.swarm.title || snapshot.swarm.swarmId,
    head: snapshot.head,
    workingCount,
    activeCount: nonCoordinator.length,
    awaitingApprovalCount,
    latestPost,
  };
}

function truncateInline(text: string, maxLen: number): string {
  const collapsed = sanitizeTerminalText(text).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1))}…`;
}

function getActiveSwarmManager(config: Config): SwarmManager | null {
  const getter = (config as { getSwarmManager?: () => SwarmManager | null })
    .getSwarmManager;
  if (typeof getter !== 'function') return null;
  try {
    return getter.call(config) ?? null;
  } catch {
    return null;
  }
}

export function useActiveSwarmSummary(
  config: Config,
): SwarmStatusSummary | null {
  const [summary, setSummary] = useState<SwarmStatusSummary | null>(null);

  useEffect(() => {
    let cancelled = false;
    let detachManagerListener: (() => void) | null = null;

    const refresh = async (manager: SwarmManager | null) => {
      if (!manager) {
        if (!cancelled) setSummary(null);
        return;
      }
      try {
        const snapshot = await manager.getSnapshot();
        if (!cancelled) {
          setSummary(summarizeSwarmSnapshot(snapshot));
        }
      } catch {
        // Ignore transient snapshot read errors during teardown
      }
    };

    const attachManager = (manager: SwarmManager | null) => {
      detachManagerListener?.();
      detachManagerListener = null;
      if (!manager) {
        if (!cancelled) setSummary(null);
        return;
      }
      void refresh(manager);
      const onUpdated = () => {
        void refresh(manager);
      };
      const emitter = manager as {
        on?: (event: string, listener: () => void) => unknown;
        off?: (event: string, listener: () => void) => unknown;
        events?: {
          on: (event: string, listener: () => void) => unknown;
          off: (event: string, listener: () => void) => unknown;
        };
      };
      if (
        typeof emitter.on === 'function' &&
        typeof emitter.off === 'function'
      ) {
        emitter.on('swarm_updated', onUpdated);
        detachManagerListener = () => emitter.off?.('swarm_updated', onUpdated);
      } else if (emitter.events) {
        emitter.events.on('swarm_updated', onUpdated);
        detachManagerListener = () =>
          emitter.events?.off('swarm_updated', onUpdated);
      }
    };

    const subscribe = (
      config as {
        onSwarmManagerChange?: (
          cb: ((m: SwarmManager | null) => void) | null,
          prev?: (m: SwarmManager | null) => void,
        ) => void;
      }
    ).onSwarmManagerChange;

    if (typeof subscribe === 'function') {
      subscribe.call(config, attachManager);
    }
    attachManager(getActiveSwarmManager(config));

    return () => {
      cancelled = true;
      detachManagerListener?.();
      if (typeof subscribe === 'function') {
        subscribe.call(config, null, attachManager);
      }
    };
  }, [config]);

  return summary;
}

export interface SwarmStatusLineContentProps {
  summary: SwarmStatusSummary | null;
  maxWidth?: number;
}

export const SwarmStatusLineContent: React.FC<SwarmStatusLineContentProps> = ({
  summary,
  maxWidth = 100,
}) => {
  if (!summary) return null;

  const latestText = summary.latestPost
    ? `#${summary.latestPost.seq} @${sanitizeTerminalText(summary.latestPost.agent)}: ${truncateInline(
        summary.latestPost.text,
        Math.max(18, Math.min(48, Math.floor(maxWidth * 0.38))),
      )}`
    : 'No posts yet';

  return (
    <Box paddingX={2} justifyContent="space-between" width="100%">
      <Box flexShrink={1} minWidth={0}>
        <Text wrap="truncate-end">
          <Text color={theme.text.accent} bold>
            {ICON.DIAMOND} Swarm: {truncateInline(summary.title, 28)}
          </Text>
          <Text color={theme.text.secondary}> · </Text>
          <Text
            color={
              summary.workingCount > 0
                ? theme.status.success
                : theme.text.secondary
            }
          >
            {summary.workingCount}/{summary.activeCount} working
          </Text>
          <Text color={theme.text.secondary}> · </Text>
          <Text color={theme.text.primary}>{summary.head} posts</Text>
          {summary.awaitingApprovalCount > 0 && (
            <>
              <Text color={theme.text.secondary}> · </Text>
              <Text color={theme.status.warning} bold>
                ⚠ {summary.awaitingApprovalCount} awaiting approval
              </Text>
            </>
          )}
          <Text color={theme.text.secondary}> · {latestText}</Text>
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text color={theme.text.secondary}> [Alt+S /swarm board]</Text>
      </Box>
    </Box>
  );
};

export interface SwarmStatusLineProps {
  maxWidth?: number;
}

export const SwarmStatusLine: React.FC<SwarmStatusLineProps> = ({
  maxWidth,
}) => {
  const config = useConfig();
  const summary = useActiveSwarmSummary(config);
  return <SwarmStatusLineContent summary={summary} maxWidth={maxWidth} />;
};
