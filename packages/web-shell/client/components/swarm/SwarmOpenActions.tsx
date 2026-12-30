/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { HexagonIcon } from 'lucide-react';
import type { ACPToolCall, Message, UserMessage } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import styles from '../messages/tools/ToolChrome.module.css';
import { SwarmChatProgress, useSwarmEnabled } from './SwarmChatProgress';
import type { SwarmPanelTab } from './swarm-types';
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

const destinations = [
  ['overview', 'swarm.chat.overview'],
  ['board', 'swarm.tabBoard'],
  ['members', 'swarm.tabMembers'],
  ['graph', 'swarm.tabGraph'],
] as const satisfies ReadonlyArray<readonly [SwarmPanelTab, string]>;

export function swarmActivationId(promptId?: string) {
  return /^swarm:activate:([a-zA-Z0-9][a-zA-Z0-9._-]{0,127}):[a-f0-9-]{36}$/.exec(
    promptId ?? '',
  )?.[1];
}

export interface SwarmTurnIndex {
  swarmTurns: Map<string, string>;
  latestSwarmTurn?: string;
}

export function collectSwarmTurns(
  messages: readonly Message[],
): SwarmTurnIndex {
  const swarmTurns = new Map<string, string>();
  let latestSwarmTurn: string | undefined;
  for (const message of messages) {
    if (message.role !== 'user' || message.agentMessage?.sentTo) continue;
    const swarmId = swarmActivationId(message.promptId);
    if (swarmId) {
      swarmTurns.set(message.id, swarmId);
      latestSwarmTurn = message.id;
    }
  }
  return { swarmTurns, latestSwarmTurn };
}

export function wrapSwarmUserRow(
  row: ReactNode,
  message: Message,
  turns: SwarmTurnIndex,
  links: {
    sourceSessionId?: string;
    workspaceCwd?: string;
    onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
  },
): ReactNode {
  if (import.meta.env.MODE === 'transcript' || message.role !== 'user')
    return row;
  const swarmId = turns.swarmTurns.get(message.id);
  if (!swarmId) return row;
  return (
    <>
      {row}
      <SwarmChatActions
        showProgress={message.id === turns.latestSwarmTurn}
        swarmId={swarmId}
        message={message}
        {...links}
      />
    </>
  );
}

export function SwarmChatActions({
  swarmId,
  showProgress,
  message,
  sourceSessionId,
  workspaceCwd,
  onTurnOutputOpen,
}: {
  swarmId: string;
  showProgress?: boolean;
  message: UserMessage;
  sourceSessionId?: string;
  workspaceCwd?: string;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
}) {
  const { t } = useI18n();
  const mode = useTranscriptRenderMode();
  const enabled = useSwarmEnabled();
  if (!enabled || mode !== 'interactive' || !onTurnOutputOpen) return null;
  return (
    <div
      className="mt-2 flex flex-wrap items-center justify-end gap-1.5"
      role="group"
      aria-label={t('swarm.openAction')}
      data-testid="swarm-chat-actions"
    >
      {showProgress && sourceSessionId && (
        <SwarmChatProgress sessionId={sourceSessionId} swarmId={swarmId} />
      )}
      {destinations.map(([swarmTab, label]) => (
        <button
          key={swarmTab}
          type="button"
          className={styles.teamOpenButton}
          onClick={() =>
            onTurnOutputOpen({
              kind: 'swarm',
              id: buildSwarmTabId(sourceSessionId ?? '', swarmId),
              title:
                message.content.replace(/\s+/g, ' ').trim().slice(0, 60) ||
                swarmId,
              turnId: message.id,
              swarmId,
              swarmTab,
              sourceSessionId,
              workspaceCwd,
            })
          }
        >
          {swarmTab === 'overview' && <HexagonIcon aria-hidden="true" />}
          {t(label)}
        </button>
      ))}
    </div>
  );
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
  const enabled = useSwarmEnabled();
  if (!enabled || renderMode !== 'interactive' || !onTurnOutputOpen)
    return null;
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
  sourceSessionId,
  workspaceCwd,
  onTurnOutputOpen,
}: {
  tools: readonly ACPToolCall[];
  sourceSessionId?: string;
  workspaceCwd?: string;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
}) {
  const { t } = useI18n();
  const renderMode = useTranscriptRenderMode();
  const enabled = useSwarmEnabled();
  if (!enabled || renderMode !== 'interactive' || !onTurnOutputOpen)
    return null;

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
            onTurnOutputOpen({
              ...toSwarmOpenRequest(swarm, workspaceCwd),
              sourceSessionId,
            })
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
