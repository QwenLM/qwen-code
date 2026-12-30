/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { UsersIcon } from 'lucide-react';
import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import styles from '../messages/tools/ToolChrome.module.css';
import {
  buildTeamTabId,
  extractCreatedTeamInfo,
  type CreatedTeamInfo,
} from './team-helpers';

function toTeamOpenRequest(
  team: CreatedTeamInfo,
  workspaceCwd?: string,
): TurnOutputOpenRequest {
  return {
    id: buildTeamTabId('', team.teamName, team.teamCreatedAt, team.toolCallId),
    kind: 'team',
    title: team.teamName,
    turnId: team.toolCallId,
    teamName: team.teamName,
    ...(team.teamCreatedAt !== undefined
      ? { teamCreatedAt: team.teamCreatedAt }
      : {}),
    toolCallId: team.toolCallId,
    ...(workspaceCwd ? { workspaceCwd } : {}),
  };
}

export function TeamOpenInlineButton({
  tool,
  workspaceCwd,
  onTurnOutputOpen,
}: {
  tool: ACPToolCall;
  workspaceCwd?: string;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
}) {
  const { t } = useI18n();
  const renderMode = useTranscriptRenderMode();
  if (renderMode !== 'interactive' || !onTurnOutputOpen) return null;
  const team = extractCreatedTeamInfo(tool);
  if (!team) return null;
  return (
    <button
      type="button"
      className={`${styles.teamOpenButton} ${styles.teamOpenButtonInline}`}
      data-testid="open-team-inline-action"
      onClick={(event) => {
        event.stopPropagation();
        onTurnOutputOpen(toTeamOpenRequest(team, workspaceCwd));
      }}
    >
      <UsersIcon aria-hidden="true" />
      {t('team.openAction')}
    </button>
  );
}

export function TeamOpenActionRow({
  tools,
  workspaceCwd,
  onTurnOutputOpen,
}: {
  tools: readonly ACPToolCall[];
  workspaceCwd?: string;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
}) {
  const { t } = useI18n();
  const renderMode = useTranscriptRenderMode();
  if (renderMode !== 'interactive' || !onTurnOutputOpen) return null;
  const teams = tools.flatMap((tool) => {
    const info = extractCreatedTeamInfo(tool);
    return info ? [info] : [];
  });
  if (teams.length === 0) return null;
  return (
    <div className={styles.teamOpenRow}>
      {teams.map((team) => (
        <button
          key={`${team.teamName}:${team.toolCallId}`}
          type="button"
          className={styles.teamOpenButton}
          data-testid="open-team-action"
          onClick={() =>
            onTurnOutputOpen(toTeamOpenRequest(team, workspaceCwd))
          }
        >
          <UsersIcon aria-hidden="true" />
          {teams.length > 1
            ? `${t('team.openAction')} · ${team.teamName}`
            : t('team.openAction')}
        </button>
      ))}
    </div>
  );
}
