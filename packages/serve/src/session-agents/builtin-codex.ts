/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkspaceAgent } from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';
import {
  MENTION_PATTERN,
  agentForToken,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/mentions.js';
import type {
  AgentAdapter,
  AgentAdapterTurnInput,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { ConversationRecordLike } from '@qwen-code/qwen-code-core/agents/session-agents/conversation-delta.js';

// ':' cannot occur in a workspace agent id.
export const BUILTIN_CODEX: WorkspaceAgent = {
  id: 'builtin:codex',
  name: 'Codex',
  createdAt: 0,
  execution: { mode: 'local', provider: 'codex' },
};

export function codexPrompt(
  text: unknown,
  offset?: unknown,
): string | undefined {
  if (typeof text !== 'string') return undefined;
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const name = match[1];
    if (!name || match.index === undefined) continue;
    if (offset !== undefined && match.index !== offset) continue;
    if (text[match.index + match[0].length] === '/') continue;
    if (agentForToken([BUILTIN_CODEX], name)?.id !== BUILTIN_CODEX.id) continue;
    // Older clients only sent the text. Treat the first match as the chip.
    const start = match.index;
    const end = start + 1 + BUILTIN_CODEX.name.length;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const prompt = /^\s/.test(after)
      ? before + after.trimStart()
      : before.trimEnd() + after;
    return prompt.trim() || undefined;
  }
  return undefined;
}

export function originalCodexPrompt(
  records: readonly ConversationRecordLike[],
  ids: readonly string[],
) {
  if (ids.length !== 1) return undefined;
  const pending = ids[0].startsWith('pending:')
    ? ids[0].slice('pending:'.length)
    : undefined;
  const record = records.find(
    (item) =>
      item.subtype === 'agent_mention' &&
      (item.uuid === ids[0] ||
        (pending !== undefined && item.externalRecordKey === pending)),
  );
  const payload = record?.systemPayload as
    | {
        displayText?: unknown;
        mentionedAgentIds?: unknown;
        codexOffset?: unknown;
      }
    | undefined;
  const targets = payload?.mentionedAgentIds;
  if (
    !Array.isArray(targets) ||
    targets.length !== 1 ||
    targets[0] !== BUILTIN_CODEX.id
  )
    return undefined;
  return codexPrompt(payload?.displayText, payload?.codexOffset);
}

export async function runBuiltinCodex(
  adapter: AgentAdapter,
  {
    cwd,
    prompt,
    signal,
    onEvent,
    awaitPermission,
  }: Pick<
    AgentAdapterTurnInput,
    'cwd' | 'prompt' | 'signal' | 'onEvent' | 'awaitPermission'
  >,
) {
  const { status, outputText, error, totalTokens } = await adapter.runTurn({
    cwd,
    prompt,
    signal,
    awaitPermission,
    onEvent(event) {
      if (event.type !== 'session_send' && event.type !== 'native_session')
        onEvent(event);
    },
  });
  return { status, outputText, error, totalTokens };
}
