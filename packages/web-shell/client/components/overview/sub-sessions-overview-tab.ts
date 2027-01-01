/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface SubSessionsOverviewPanelTabData {
  id: string;
  kind: 'sub_sessions';
  title: string;
  sessionId: string;
  workspaceCwd: string;
}

export interface SubSessionsOverviewTabValidityContext {
  managedMode: boolean;
  sessionId?: string;
  workspaceCwd?: string;
  lockedWorkspaceCwd?: string;
}

export function subSessionsOverviewTabId(sessionId: string): string {
  return `sub-sessions:${sessionId}`;
}

export function createSubSessionsOverviewTab(
  sessionId: string,
  workspaceCwd: string,
  title: string,
): SubSessionsOverviewPanelTabData {
  return {
    id: subSessionsOverviewTabId(sessionId),
    kind: 'sub_sessions',
    title,
    sessionId,
    workspaceCwd,
  };
}

export function parsePersistedSubSessionsOverviewTab(
  tab: Record<string, unknown>,
  common: { id: string; title: string },
): SubSessionsOverviewPanelTabData | undefined {
  if (
    typeof tab['sessionId'] !== 'string' ||
    !tab['sessionId'].trim() ||
    typeof tab['workspaceCwd'] !== 'string' ||
    !tab['workspaceCwd'].trim()
  ) {
    return undefined;
  }
  return {
    ...common,
    id: subSessionsOverviewTabId(tab['sessionId']),
    kind: 'sub_sessions',
    sessionId: tab['sessionId'],
    workspaceCwd: tab['workspaceCwd'],
  };
}

export function serializePersistedSubSessionsOverviewTab(
  tab: SubSessionsOverviewPanelTabData,
): SubSessionsOverviewPanelTabData {
  return {
    id: tab.id,
    kind: 'sub_sessions',
    title: tab.title,
    sessionId: tab.sessionId,
    workspaceCwd: tab.workspaceCwd,
  };
}

export function isSubSessionsOverviewTabValid(
  tab: Pick<SubSessionsOverviewPanelTabData, 'sessionId' | 'workspaceCwd'>,
  context: SubSessionsOverviewTabValidityContext,
): boolean {
  return (
    !context.managedMode &&
    tab.sessionId === context.sessionId &&
    tab.workspaceCwd === context.workspaceCwd &&
    (!context.lockedWorkspaceCwd ||
      context.lockedWorkspaceCwd === tab.workspaceCwd)
  );
}

export function restoreSubSessionsOverviewTab(
  tab: SubSessionsOverviewPanelTabData,
  context: SubSessionsOverviewTabValidityContext,
): SubSessionsOverviewPanelTabData | undefined {
  return isSubSessionsOverviewTabValid(tab, context) ? tab : undefined;
}
