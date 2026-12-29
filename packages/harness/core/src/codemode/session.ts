/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ActiveConversation } from '../config/config.js';
import type { QueryLifecycle } from '../tools/tool-types.js';
import { CodeModeCell } from './cells.js';
import { restoreStore, type CodeModeStore } from './store.js';

interface StoreSlot {
  conversation?: ActiveConversation;
  revision?: number;
  /** A failed read is retried by the next script. */
  stale: boolean;
  store: Promise<CodeModeStore>;
}

interface AgentState {
  cell?: CodeModeCell;
  store?: StoreSlot;
  /** Receipts of cells whose results never reached the model; process-local. */
  receipts: string[];
}

/** An agent that is never resumed must not accumulate receipts without bound. */
const MAX_PENDING_RECEIPTS = 8;

interface SessionState {
  sessionId: string;
  agents: Map<string, AgentState>;
}

/**
 * A root query can run tools through an object that inherits from the session
 * Config, so the Config a caller holds does not identify the session.
 */
interface SessionOwner {
  getBuiltinSessionContext?(): object;
}

/** Keyed by the session's owner identity; a different session ID replaces all state. */
const sessions = new WeakMap<object, SessionState>();

const keyOf = (owner: SessionOwner): object =>
  owner.getBuiltinSessionContext?.() ?? owner;

function sessionOf(owner: SessionOwner, sessionId: string): SessionState {
  const key = keyOf(owner);
  let state = sessions.get(key);
  if (state?.sessionId !== sessionId) {
    if (state) void retireCells(state);
    state = { sessionId, agents: new Map() };
    sessions.set(key, state);
  }
  return state;
}

function agentOf(state: SessionState, agentId?: string): AgentState {
  const key = agentId ?? '';
  let agent = state.agents.get(key);
  if (!agent) state.agents.set(key, (agent = { receipts: [] }));
  return agent;
}

function retireCells(state: SessionState): Promise<void[]> {
  return Promise.all(
    [...state.agents.values()].flatMap((agent) =>
      agent.cell ? [agent.cell.retire('session_reset')] : [],
    ),
  );
}

export function getCodeModeCell(
  owner: SessionOwner,
  sessionId: string,
  agentId?: string,
): CodeModeCell | undefined {
  const state = sessions.get(keyOf(owner));
  return state?.sessionId === sessionId
    ? state.agents.get(agentId ?? '')?.cell
    : undefined;
}

export function createCodeModeCell(
  owner: SessionOwner,
  sessionId: string,
  agentId: string | undefined,
  lifecycle: QueryLifecycle,
): CodeModeCell {
  const agent = agentOf(sessionOf(owner, sessionId), agentId);
  if (agent.cell)
    throw new Error(
      'A CodeMode cell already exists for this agent. Wait for or cancel it before starting another script.',
    );
  const cell: CodeModeCell = new CodeModeCell(
    lifecycle,
    () => {
      if (agent.cell === cell) agent.cell = undefined;
    },
    (receipt) => {
      agent.receipts.push(receipt);
      if (agent.receipts.length > MAX_PENDING_RECEIPTS) agent.receipts.shift();
    },
  );
  agent.cell = cell;
  return cell;
}

/** Takes the receipts waiting for this agent's next turn. */
export function drainCodeModeReceipts(
  owner: SessionOwner,
  agentId?: string,
): string[] {
  return (
    sessions.get(keyOf(owner))?.agents.get(agentId ?? '')?.receipts.splice(0) ??
    []
  );
}

/**
 * One store per session and agent; new sessions on the same owner start empty.
 * Only the main agent (no agentId) is restored from `conversation`, and it
 * reloads whenever the conversation revision changes. Subagent state is
 * process-local.
 */
export async function loadStore(
  owner: SessionOwner,
  sessionId: string,
  agentId?: string,
  conversation?: ActiveConversation,
  signal?: AbortSignal,
): Promise<CodeModeStore> {
  signal?.throwIfAborted();
  const agent = agentOf(sessionOf(owner, sessionId), agentId);
  const durable = agentId === undefined ? conversation : undefined;
  const revision = durable?.revision();
  const current = agent.store;
  if (
    current &&
    !current.stale &&
    current.conversation === durable &&
    current.revision === revision
  )
    return current.store;
  const slot: StoreSlot = {
    conversation: durable,
    revision,
    stale: false,
    store: restoreStore(durable, signal).catch((error: unknown) => {
      // A cancelled read must not leave the next cell waiting on the same I/O.
      slot.stale = true;
      throw error;
    }),
  };
  agent.store = slot;
  return slot.store;
}

/** Session disposal/reset cancels live cells and drops every store. */
export async function resetCodeModeSession(
  owner: SessionOwner,
): Promise<void> {
  const key = keyOf(owner);
  const state = sessions.get(key);
  sessions.delete(key);
  if (state) await retireCells(state);
}
