/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface DaemonInboxAgentState {
  models: Array<{ id: string; label: string }>;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
}

export interface DaemonInboxEvent {
  id: string;
  version: string;
  kind: string;
  workspaceId?: string;
  sessionId?: string;
  summary: string;
  occurredAt: number;
}

export interface DaemonInboxAnalysis {
  answer: string;
  groups: Array<{
    title: string;
    reason: string;
    disposition: 'human' | 'watch' | 'info';
    eventIds: string[];
  }>;
  events: DaemonInboxEvent[];
  /** True when the server started this answer without prior conversation context. */
  reset?: boolean;
}

export function validateInboxState(value: unknown): DaemonInboxAgentState {
  const state = value as DaemonInboxAgentState;
  if (
    !Array.isArray(state?.models) ||
    !state.models.every(
      (m) => typeof m?.id === 'string' && m.id && typeof m.label === 'string',
    ) ||
    !Array.isArray(state.messages) ||
    !state.messages.every(
      (m) =>
        (m?.role === 'user' || m?.role === 'assistant') &&
        typeof m.text === 'string',
    )
  )
    throw new Error('Invalid inbox agent state');
  return state;
}

export function validateInboxAnalysis(value: unknown): DaemonInboxAnalysis {
  const result = value as DaemonInboxAnalysis;
  if (
    typeof result?.answer !== 'string' ||
    (result.reset !== undefined && typeof result.reset !== 'boolean') ||
    !Array.isArray(result.groups) ||
    !result.groups.every(
      (g) =>
        typeof g?.title === 'string' &&
        typeof g.reason === 'string' &&
        ['human', 'watch', 'info'].includes(g.disposition) &&
        Array.isArray(g.eventIds) &&
        g.eventIds.every((id) => typeof id === 'string'),
    ) ||
    !Array.isArray(result.events) ||
    !result.events.every(
      (e) =>
        typeof e?.id === 'string' &&
        typeof e.summary === 'string' &&
        typeof e.kind === 'string' &&
        typeof e.version === 'string' &&
        Number.isFinite(e.occurredAt) &&
        (e.workspaceId === undefined || typeof e.workspaceId === 'string') &&
        (e.sessionId === undefined || typeof e.sessionId === 'string'),
    ) ||
    new Set(result.events.map((e) => e.id)).size !== result.events.length
  )
    throw new Error('Invalid inbox analysis');
  return result;
}
