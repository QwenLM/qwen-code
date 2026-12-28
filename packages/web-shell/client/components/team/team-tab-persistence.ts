/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import { buildTeamTabId } from './team-helpers';

export interface TeamPanelTabData {
  id: string;
  kind: 'team';
  title: string;
  sessionId: string;
  teamName: string;
  teamCreatedAt?: number;
  toolCallId?: string;
  workspaceCwd?: string;
}

export function parsePersistedTeamTab(
  tab: Record<string, unknown>,
  common: { id: string; title: string },
): TeamPanelTabData | undefined {
  if (
    typeof tab['sessionId'] !== 'string' ||
    typeof tab['teamName'] !== 'string' ||
    !tab['teamName'].trim()
  ) {
    return undefined;
  }
  return {
    ...common,
    kind: 'team',
    sessionId: tab['sessionId'],
    teamName: tab['teamName'],
    ...(typeof tab['teamCreatedAt'] === 'number' &&
    Number.isSafeInteger(tab['teamCreatedAt']) &&
    tab['teamCreatedAt'] > 0
      ? { teamCreatedAt: tab['teamCreatedAt'] }
      : {}),
    ...(typeof tab['toolCallId'] === 'string' && tab['toolCallId']
      ? { toolCallId: tab['toolCallId'] }
      : {}),
    ...(typeof tab['workspaceCwd'] === 'string'
      ? { workspaceCwd: tab['workspaceCwd'] }
      : {}),
  };
}

export function serializePersistedTeamTab(
  tab: TeamPanelTabData,
): TeamPanelTabData {
  return {
    id: tab.id,
    kind: 'team',
    title: tab.title,
    sessionId: tab.sessionId,
    teamName: tab.teamName,
    ...(tab.teamCreatedAt !== undefined
      ? { teamCreatedAt: tab.teamCreatedAt }
      : {}),
    ...(tab.toolCallId !== undefined ? { toolCallId: tab.toolCallId } : {}),
    ...(tab.workspaceCwd !== undefined
      ? { workspaceCwd: tab.workspaceCwd }
      : {}),
  };
}

export function restoreTeamTab(
  tab: TeamPanelTabData,
  sessionId: string | undefined,
): TeamPanelTabData | undefined {
  return tab.sessionId === sessionId ? tab : undefined;
}

export function createTeamPanelTab(
  request: Extract<TurnOutputOpenRequest, { kind: 'team' }>,
  fallbackSessionId: string | undefined,
  fallbackWorkspaceCwd: string | undefined,
): TeamPanelTabData | undefined {
  const sessionId = request.sourceSessionId ?? fallbackSessionId;
  if (!sessionId) return undefined;
  const workspaceCwd = request.workspaceCwd ?? fallbackWorkspaceCwd;
  return {
    id: buildTeamTabId(
      sessionId,
      request.teamName,
      request.teamCreatedAt,
      request.toolCallId,
    ),
    kind: 'team',
    title: request.title || request.teamName,
    sessionId,
    teamName: request.teamName,
    ...(request.teamCreatedAt !== undefined
      ? { teamCreatedAt: request.teamCreatedAt }
      : {}),
    ...(request.toolCallId !== undefined
      ? { toolCallId: request.toolCallId }
      : {}),
    ...(workspaceCwd ? { workspaceCwd } : {}),
  };
}

export function upsertTeamPanelTab<T extends { id: string }>(
  tabs: readonly T[],
  tab: T,
): T[] {
  return tabs.some((item) => item.id === tab.id) ? [...tabs] : [...tabs, tab];
}
