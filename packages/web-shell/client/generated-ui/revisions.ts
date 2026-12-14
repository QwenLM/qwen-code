/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createContext } from 'react';
import type { Message } from '../adapters/types';
import { getMcpAppDisplay } from '../components/messages/McpApp';
import { isBundledGeneratedUi } from '../mcpAppHostContext';
import { generatedUiCardId } from './view-state';

const CARD_ID = /^gc_[A-Za-z0-9_-]{16,64}$/;

/** Where the card that replaced an earlier one is in the transcript. */
export interface GeneratedUiRevision {
  messageId: string;
  callId: string;
}

export interface GeneratedUiRevisions {
  /** Earlier card id → the latest later card that revises it. */
  replacedBy: ReadonlyMap<string, GeneratedUiRevision>;
  locate?(revision: GeneratedUiRevision): void;
}

export const GeneratedUiRevisionsContext = createContext<
  GeneratedUiRevisions | undefined
>(undefined);

function revisedCardId(toolResult: unknown): string | undefined {
  const meta = (toolResult as { _meta?: Record<string, unknown> } | undefined)
    ?._meta?.['qwen/generated-ui'];
  const revises = (meta as { revises?: unknown } | undefined)?.revises;
  return typeof revises === 'string' && CARD_ID.test(revises)
    ? revises
    : undefined;
}

/**
 * Scans loaded messages in order. A bundled card replaces an earlier loaded
 * bundled card it names in `revises`; the latest such card wins, and a name
 * with no earlier card changes nothing.
 */
export function collectCardRevisions(
  messages: readonly Message[],
): Map<string, GeneratedUiRevision> {
  const cards = new Set<string>();
  const replacedBy = new Map<string, GeneratedUiRevision>();
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      const display = getMcpAppDisplay(tool.rawOutput);
      if (!display || !isBundledGeneratedUi(display)) continue;
      const cardId = generatedUiCardId(display.toolResult);
      if (!cardId) continue;
      const revises = revisedCardId(display.toolResult);
      if (revises && cards.has(revises))
        replacedBy.set(revises, { messageId: message.id, callId: tool.callId });
      cards.add(cardId);
    }
  }
  return replacedBy;
}
