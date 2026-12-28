/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import * as teamTabs from '../team/team-tab-persistence';
import { buildSwarmTabId } from './swarm-helpers';
import type { SwarmPanelTab } from './swarm-types';

export interface SwarmPanelTabData {
  id: string;
  kind: 'swarm';
  title: string;
  sessionId: string;
  swarmId: string;
  navigation?: { tab: SwarmPanelTab };
  workspaceCwd?: string;
}

export function parsePersistedSwarmTab(
  tab: Record<string, unknown>,
  common: { id: string; title: string },
): SwarmPanelTabData | undefined {
  if (
    typeof tab['sessionId'] !== 'string' ||
    !tab['sessionId'].trim() ||
    typeof tab['swarmId'] !== 'string' ||
    !tab['swarmId'].trim()
  ) {
    return undefined;
  }
  return {
    ...common,
    id: buildSwarmTabId(tab['sessionId'], tab['swarmId']),
    kind: 'swarm',
    sessionId: tab['sessionId'],
    swarmId: tab['swarmId'],
    ...(typeof tab['workspaceCwd'] === 'string'
      ? { workspaceCwd: tab['workspaceCwd'] }
      : {}),
  };
}

export function serializePersistedSwarmTab(
  tab: SwarmPanelTabData,
): SwarmPanelTabData {
  return {
    id: tab.id,
    kind: 'swarm',
    title: tab.title,
    sessionId: tab.sessionId,
    swarmId: tab.swarmId,
    ...(tab.workspaceCwd !== undefined
      ? { workspaceCwd: tab.workspaceCwd }
      : {}),
  };
}

export function restoreSwarmTab(
  tab: SwarmPanelTabData,
  sessionId: string | undefined,
): SwarmPanelTabData | undefined {
  return tab.sessionId === sessionId ? tab : undefined;
}

export function createSwarmPanelTab(
  request: Extract<TurnOutputOpenRequest, { kind: 'swarm' }>,
  fallbackSessionId: string | undefined,
  fallbackWorkspaceCwd: string | undefined,
): SwarmPanelTabData | undefined {
  const sessionId = request.sourceSessionId ?? fallbackSessionId;
  if (!sessionId || !request.swarmId.trim()) return undefined;
  const workspaceCwd = request.workspaceCwd ?? fallbackWorkspaceCwd;
  return {
    id: buildSwarmTabId(sessionId, request.swarmId),
    kind: 'swarm',
    title: request.title || request.swarmId,
    sessionId,
    swarmId: request.swarmId,
    ...(request.swarmTab ? { navigation: { tab: request.swarmTab } } : {}),
    ...(workspaceCwd ? { workspaceCwd } : {}),
  };
}

/**
 * Deduplicate strictly by `(sessionId, swarmId)` (encoded in `tab.id`),
 * refreshing the title if a newer tool call updated the swarm title.
 */
export function upsertSwarmPanelTab<T extends { id: string; title: string }>(
  tabs: readonly T[],
  tab: T,
): T[] {
  const existingIndex = tabs.findIndex((item) => item.id === tab.id);
  if (existingIndex === -1) {
    return [...tabs, tab];
  }
  const next = [...tabs];
  next[existingIndex] = { ...tabs[existingIndex], ...tab };
  return next;
}

export function applyTeamOrSwarmTab<T extends { id: string; title: string }>(
  request: Extract<TurnOutputOpenRequest, { kind: 'team' | 'swarm' }>,
  connection: { sessionId?: string; workspaceCwd?: string },
  setTabs: (updater: (tabs: T[]) => T[]) => void,
): string | undefined {
  const tab =
    request.kind === 'team'
      ? teamTabs.createTeamPanelTab(
          request,
          connection.sessionId,
          connection.workspaceCwd,
        )
      : createSwarmPanelTab(
          request,
          connection.sessionId,
          connection.workspaceCwd,
        );
  if (!tab) return undefined;
  setTabs((tabs) =>
    tab.kind === 'team'
      ? teamTabs.upsertTeamPanelTab(tabs, tab as unknown as T)
      : upsertSwarmPanelTab(tabs, tab as unknown as T),
  );
  return tab.id;
}
