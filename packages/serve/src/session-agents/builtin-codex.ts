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

export function codexPrompt(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const pieces: string[] = [];
  let cursor = 0;
  let found = false;
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const name = match[1];
    if (!name || match.index === undefined) continue;
    if (text[match.index + match[0].length] === '/') continue;
    if (agentForToken([BUILTIN_CODEX], name)?.id !== BUILTIN_CODEX.id) continue;
    found = true;
    // Strip only the matched name: script continuations stay prompt text.
    let start = match.index;
    let end = start + 1 + BUILTIN_CODEX.name.length;
    if (end < text.length && /\s/.test(text[end]!)) {
      while (end < text.length && /\s/.test(text[end]!)) end += 1;
    } else if (start > cursor && /\s/.test(text[start - 1]!)) {
      while (start > cursor && /\s/.test(text[start - 1]!)) start -= 1;
    }
    pieces.push(text.slice(cursor, start));
    cursor = end;
  }
  if (!found) return undefined;
  pieces.push(text.slice(cursor));
  const prompt = pieces.join('').trim();
  return prompt.length > 0 ? prompt : undefined;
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
    | { displayText?: unknown; mentionedAgentIds?: unknown }
    | undefined;
  const targets = payload?.mentionedAgentIds;
  if (
    !Array.isArray(targets) ||
    targets.length !== 1 ||
    targets[0] !== BUILTIN_CODEX.id
  )
    return undefined;
  return codexPrompt(payload?.displayText);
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
