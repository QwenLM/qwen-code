/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HexagonIcon } from 'lucide-react';
import type { ACPToolCall } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import styles from '../messages/tools/ToolChrome.module.css';
import {
  buildSwarmTabId,
  extractSwarmToolInfo,
  type OpenedSwarmToolInfo,
} from './swarm-helpers';

function toSwarmOpenRequest(
  swarm: OpenedSwarmToolInfo,
  workspaceCwd?: string,
): TurnOutputOpenRequest {
  return {
    id: buildSwarmTabId('', swarm.swarmId),
    kind: 'swarm',
    title: swarm.title,
    turnId: swarm.toolCallId,
    swarmId: swarm.swarmId,
    ...(swarm.createdAt !== undefined ? { createdAt: swarm.createdAt } : {}),
    toolCallId: swarm.toolCallId,
    ...(workspaceCwd ? { workspaceCwd } : {}),
  };
}

export function SwarmOpenInlineButton({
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
  const swarm = extractSwarmToolInfo(tool);
  if (!swarm) return null;
  return (
    <button
      type="button"
      className={`${styles.teamOpenButton} ${styles.teamOpenButtonInline}`}
      data-testid="open-swarm-inline-action"
      onClick={(event) => {
        event.stopPropagation();
        onTurnOutputOpen(toSwarmOpenRequest(swarm, workspaceCwd));
      }}
    >
      <HexagonIcon aria-hidden="true" />
      {t('swarm.openAction')}
    </button>
  );
}

export function SwarmOpenActionRow({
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

  // Deduplicate repeated tool calls for the same swarmId within one tool group
  // so the user sees a single clean Open Swarm button per swarm.
  const bySwarmId = new Map<string, OpenedSwarmToolInfo>();
  for (const tool of tools) {
    const info = extractSwarmToolInfo(tool);
    if (info) {
      bySwarmId.set(info.swarmId, info);
    }
  }
  const swarms = [...bySwarmId.values()];
  if (swarms.length === 0) return null;

  return (
    <div className={styles.teamOpenRow}>
      {swarms.map((swarm) => (
        <button
          key={swarm.swarmId}
          type="button"
          className={styles.teamOpenButton}
          data-testid="open-swarm-action"
          onClick={() =>
            onTurnOutputOpen(toSwarmOpenRequest(swarm, workspaceCwd))
          }
        >
          <HexagonIcon aria-hidden="true" />
          {swarms.length > 1
            ? `${t('swarm.openAction')} · ${swarm.title}`
            : t('swarm.openAction')}
        </button>
      ))}
    </div>
  );
}
