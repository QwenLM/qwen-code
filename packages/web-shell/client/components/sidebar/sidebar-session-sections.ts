/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionGroup,
  DaemonSessionGroupColor,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { partitionScheduledTaskSessions } from './scheduled-task-session-groups';
import { partitionSessionsByColor } from './sessionColorGroups';

export const RECENT_SESSION_SECTION_ID = 'recent';

export type SessionSectionKind =
  | 'color'
  | 'group'
  | 'scheduled-task'
  | 'recent';

export interface SessionSection {
  id: string;
  kind: SessionSectionKind;
  label: string;
  countLabel?: string;
  color?: DaemonSessionGroupColor;
  group?: DaemonSessionGroup;
  sessions: DaemonSessionSummary[];
  /** Rendered as a plain list directly under the workspace. */
  hideHeader?: boolean;
}

export function buildSessionSections(
  sessionList: readonly DaemonSessionSummary[],
  {
    groups,
    organizationEnabled,
    selectedSessionSource,
    colorLabel,
    ungroupedLabel,
  }: {
    groups: readonly DaemonSessionGroup[];
    organizationEnabled: boolean;
    selectedSessionSource?: string;
    colorLabel: (color: DaemonSessionGroupColor) => string;
    ungroupedLabel: string;
  },
): SessionSection[] {
  const { colorSections, remainingSessions } = partitionSessionsByColor(
    sessionList,
    organizationEnabled,
  );
  const validGroupIds = new Set(groups.map((group) => group.id));
  const sessionsByGroupId = new Map<string, DaemonSessionSummary[]>();
  for (const group of groups) {
    sessionsByGroupId.set(group.id, []);
  }
  const ungroupedSessions: DaemonSessionSummary[] = [];
  // Color partitioning and this pass both preserve catalog order, pinned rows
  // included. Pinned members still count in their color/group section even
  // when the rows are lifted into the Pinned section (#10391).
  for (const session of remainingSessions) {
    const groupSessions =
      session.groupId && validGroupIds.has(session.groupId)
        ? sessionsByGroupId.get(session.groupId)
        : undefined;
    if (groupSessions) {
      groupSessions.push(session);
      continue;
    }
    ungroupedSessions.push(session);
  }
  const { scheduledSections, otherSessions } = partitionScheduledTaskSessions(
    ungroupedSessions,
    [
      ...colorSections,
      ...[...sessionsByGroupId.values()].map((sessions) => ({ sessions })),
    ],
  );
  // On sources with a Pinned section, a pinned session without a
  // (renderable) group stays Pinned-section-only; it never spills into
  // Ungrouped. The channel source has no Pinned section, so its pinned
  // rows keep the normal Ungrouped bucket.
  const recentSessions = otherSessions.filter(
    (session) => !session.isPinned || selectedSessionSource === 'channel',
  );
  const sections: SessionSection[] = [];
  // Color buckets first, in palette order; only render non-empty ones so the
  // sidebar never shows six empty color headers.
  for (const { id, color, sessions: colorSessions } of colorSections) {
    sections.push({
      id,
      kind: 'color',
      label: colorLabel(color),
      countLabel: String(colorSessions.length),
      color,
      sessions: colorSessions,
    });
  }
  // Named groups next, kept visible even when empty.
  for (const group of groups) {
    const groupSessions = sessionsByGroupId.get(group.id) ?? [];
    sections.push({
      id: `group:${group.id}`,
      kind: 'group',
      label: group.name,
      countLabel: String(groupSessions.length),
      color: group.color,
      group,
      sessions: groupSessions,
    });
  }
  // The user's own sessions come before automated runs, and only need an
  // "Ungrouped" header when there are colors or groups to tell them apart from.
  const hasOrganizedSections = sections.length > 0;
  if (
    recentSessions.length > 0 &&
    (hasOrganizedSections || scheduledSections.length > 0)
  ) {
    sections.push({
      id: RECENT_SESSION_SECTION_ID,
      kind: 'recent',
      label: ungroupedLabel,
      countLabel: String(recentSessions.length),
      sessions: recentSessions,
      hideHeader: !hasOrganizedSections,
    });
  }
  for (const section of scheduledSections) {
    sections.push({ ...section, kind: 'scheduled-task' });
  }
  return sections;
}

export function collectSessionSectionIds(
  sections: readonly SessionSection[],
): string[] {
  return sections.map((section) => section.id);
}
