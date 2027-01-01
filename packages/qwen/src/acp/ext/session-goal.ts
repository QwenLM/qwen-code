/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  GOAL_PAUSE_REASON_MAX_CHARACTERS,
  type GoalActivity,
  type GoalOrder,
  type GoalRecord,
  type GoalSnapshotV2,
  type GoalStateResponse,
  type GoalStatus,
  type SessionGoalClearResult,
  type SessionGoalResult,
} from '@qwen-code/acp-protocol/child/families/goal.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  asWireRecord,
  type ProtocolHandler,
  type ProtocolHandlerEntry,
} from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export type SessionGoalMethod =
  | typeof SERVE_CONTROL_EXT_METHODS.sessionGoalGet
  | typeof SERVE_CONTROL_EXT_METHODS.sessionGoalClear
  | typeof SERVE_CONTROL_EXT_METHODS.sessionGoalControl;

export const GOAL_STATE_VERSION = 2 as const;

export type WireGoalStatus = GoalStatus;
export type WireGoalActivity = GoalActivity;
export type WireGoalRecord = GoalRecord;
export type WireGoalOrder = GoalOrder;
export type WireGoalSnapshotV2 = GoalSnapshotV2;
export type WireBridgeSessionGoal = SessionGoalResult;

export interface HarnessGoalSnapshot {
  readonly id: string;
  readonly objective: string;
  readonly status: string;
  readonly max_turns?: number;
  readonly turns_used: number;
  readonly time_used_seconds: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly credits_budget?: number;
  readonly credits_used?: number;
}

export type ParsedGoalControlRequest =
  | { action: 'create'; objective: string; maxTurns?: number | null }
  | {
      action: 'replace';
      objective: string;
      expectedGoalId: string;
      expectedRevision: number;
      maxTurns?: number | null;
    }
  | {
      action: 'edit';
      objective: string;
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'pause';
      expectedGoalId: string;
      expectedRevision: number;
      reason?: string;
    }
  | {
      action: 'resume';
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'clear';
      expectedGoalId: string;
      expectedRevision: number;
    };

export interface SessionGoalHost {
  isLive(sessionId: string): boolean;
  isTurnRunning(sessionId: string): boolean;
  isTrusted(sessionId: string): boolean;
  getGoal(sessionId: string): Promise<{ goal: HarnessGoalSnapshot | null }>;
  setGoal(
    sessionId: string,
    goal: {
      objective?: string;
      status?: string;
    },
  ): Promise<{ goal: HarnessGoalSnapshot | null }>;
  resumeGoal(sessionId: string): Promise<{ goal: HarnessGoalSnapshot | null }>;
  clearGoal(sessionId: string): Promise<{ cleared: boolean }>;
  setGoalMaxTurns?(
    sessionId: string,
    maxTurns: number | null,
  ): Promise<{ goalMaxTurns: number }>;
  now?: () => number;
}

export interface SessionGoalController {
  handlers(): readonly [
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionGoalGet>,
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionGoalClear>,
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionGoalControl>,
  ];
  onThreadEvent(
    sessionId: string,
    event: {
      notice?: {
        kind: string;
        goal?: unknown;
        goalId?: unknown;
        reason?: unknown;
      };
    },
  ): boolean;
  cleanupSession(sessionId: string): void;
}

interface TrackedGoalState {
  goalId: string | null;
  objective: string | null;
  revision: number;
  lastReason: string | undefined;
  clearedGoal: WireGoalOrder | undefined;
}

const TRUST_GATED_ACTIONS = new Set<ParsedGoalControlRequest['action']>([
  'create',
  'replace',
  'edit',
  'resume',
]);

export function createSessionGoalController(
  host: SessionGoalHost,
): SessionGoalController {
  const states = new Map<string, TrackedGoalState>();
  const inFlight = new Map<string, Promise<unknown>>();
  const now = () => host.now?.() ?? Date.now();

  const runExclusive = async <T>(
    sessionKey: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = inFlight.get(sessionKey);
    const current = (
      previous ? previous.catch(() => {}) : Promise.resolve()
    ).then(fn);
    inFlight.set(sessionKey, current);
    try {
      return await current;
    } finally {
      if (inFlight.get(sessionKey) === current) {
        inFlight.delete(sessionKey);
      }
    }
  };

  const stateFor = (sessionKey: string): TrackedGoalState => {
    let state = states.get(sessionKey);
    if (!state) {
      state = {
        goalId: null,
        objective: null,
        revision: 0,
        lastReason: undefined,
        clearedGoal: undefined,
      };
      states.set(sessionKey, state);
    }
    return state;
  };

  const syncObservedGoal = (
    sessionKey: string,
    raw: HarnessGoalSnapshot | null,
    options?: {
      incrementRevision?: boolean;
      reason?: string;
      clearReason?: boolean;
      clearedOrder?: WireGoalOrder;
    },
  ): WireGoalSnapshotV2 => {
    const state = stateFor(sessionKey);
    if (!raw) {
      if (options?.clearedOrder) {
        state.clearedGoal = options.clearedOrder;
      } else if (state.goalId !== null && state.revision > 0) {
        state.clearedGoal = {
          goalId: state.goalId,
          revision: state.revision,
          updatedAt: now(),
        };
      }
      state.goalId = null;
      state.objective = null;
      state.lastReason = undefined;
      return {
        v: GOAL_STATE_VERSION,
        goal: null,
        activity: 'idle',
        ...(state.clearedGoal ? { clearedGoal: state.clearedGoal } : {}),
      };
    }

    const sameGoal = state.goalId === raw.id;
    if (!sameGoal) {
      state.goalId = raw.id;
      state.objective = raw.objective;
      state.revision = 1;
      state.lastReason = options?.reason;
      state.clearedGoal = undefined;
    } else {
      // Match canonical GoalReducer: revision tracks objective edits for a
      // goalId, not status transitions (pause/resume) or background turn ticks.
      if (
        options?.incrementRevision === true ||
        (state.objective !== null && state.objective !== raw.objective)
      ) {
        state.revision = Math.max(1, state.revision + 1);
      }
      state.objective = raw.objective;
      if (options?.clearReason) {
        state.lastReason = undefined;
      } else if (options?.reason !== undefined) {
        state.lastReason = options.reason;
      }
    }

    const record = projectGoalRecord(raw, state.revision, state.lastReason);
    const activity: WireGoalActivity =
      record.status === 'active' && host.isTurnRunning(sessionKey)
        ? 'running'
        : 'idle';
    return {
      v: GOAL_STATE_VERSION,
      goal: record,
      activity,
    };
  };

  const handleGoalGet: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionGoalGet
  > = async (params): Promise<SessionGoalResult> => {
    const sessionId = requireLiveSessionId(asWireRecord(params), host);
    const { goal } = await host.getGoal(sessionId);
    const snapshot = syncObservedGoal(sessionId, goal);
    return toBridgeSessionGoal(snapshot);
  };

  const handleGoalClear: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionGoalClear
  > = async (params): Promise<SessionGoalClearResult> => {
    const sessionId = requireLiveSessionId(asWireRecord(params), host);
    return runExclusive(sessionId, async () => {
      if (!host.isLive(sessionId)) {
        throw RequestError.invalidParams(
          undefined,
          `Session not found: ${sessionId}`,
        );
      }
      const beforeResult = await host.getGoal(sessionId);
      const beforeSnapshot = syncObservedGoal(sessionId, beforeResult.goal);
      const beforeGoal = beforeSnapshot.goal;

      await host.clearGoal(sessionId);
      const afterResult = await host.getGoal(sessionId);
      const clearedOrder: WireGoalOrder | undefined = beforeGoal
        ? {
            goalId: beforeGoal.goalId,
            revision: beforeGoal.revision,
            updatedAt: now(),
          }
        : undefined;
      const snapshot = syncObservedGoal(sessionId, afterResult.goal, {
        ...(clearedOrder ? { clearedOrder } : {}),
      });

      return {
        cleared: beforeGoal !== null,
        condition: beforeGoal?.objective,
        snapshot,
      };
    });
  };

  const handleGoalControl: ProtocolHandler<
    typeof SERVE_CONTROL_EXT_METHODS.sessionGoalControl
  > = async (params): Promise<GoalStateResponse> => {
    const raw = asWireRecord(params);
    const sessionId = requireLiveSessionId(raw, host);
    const request = parseGoalControlRequest(raw['request']);
    if (!request) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing Goal control request',
      );
    }

    if (TRUST_GATED_ACTIONS.has(request.action) && !host.isTrusted(sessionId)) {
      throw new RequestError(-32003, 'Workspace is not trusted.', {
        errorKind: 'untrusted_workspace',
        httpStatus: 403,
      });
    }

    return runExclusive(sessionId, async () => {
      if (!host.isLive(sessionId)) {
        throw RequestError.invalidParams(
          undefined,
          `Session not found: ${sessionId}`,
        );
      }
      const beforeResult = await host.getGoal(sessionId);
      const beforeSnapshot = syncObservedGoal(sessionId, beforeResult.goal);
      const current = beforeSnapshot.goal;

      if (request.action === 'create') {
        if (current) {
          throw goalConflictError(beforeSnapshot);
        }
        const created = await runGoalMutation(
          async () => {
            if (request.maxTurns !== undefined && host.setGoalMaxTurns) {
              await host.setGoalMaxTurns(sessionId, request.maxTurns);
            }
            return host.setGoal(sessionId, { objective: request.objective });
          },
          () => currentSnapshotForError(sessionId, beforeSnapshot),
        );
        const snapshot = syncObservedGoal(sessionId, created.goal, {
          clearReason: true,
        });
        return { snapshot };
      }

      if (
        !current ||
        current.goalId !== request.expectedGoalId ||
        current.revision !== request.expectedRevision
      ) {
        throw goalConflictError(beforeSnapshot);
      }

      if (request.action === 'clear') {
        await runGoalMutation(
          () => host.clearGoal(sessionId),
          () => currentSnapshotForError(sessionId, beforeSnapshot),
        );
        const after = await host.getGoal(sessionId);
        const snapshot = syncObservedGoal(sessionId, after.goal, {
          clearedOrder: {
            goalId: current.goalId,
            revision: current.revision,
            updatedAt: now(),
          },
        });
        return { snapshot };
      }

      if (request.action === 'replace') {
        const replaced = await runGoalMutation(
          async () => {
            if (request.maxTurns !== undefined && host.setGoalMaxTurns) {
              await host.setGoalMaxTurns(sessionId, request.maxTurns);
            }
            if (request.objective === current.objective) {
              await host.clearGoal(sessionId);
            }
            return host.setGoal(sessionId, {
              objective: request.objective,
              status: 'active',
            });
          },
          () => currentSnapshotForError(sessionId, beforeSnapshot),
        );
        const snapshot = syncObservedGoal(sessionId, replaced.goal, {
          clearReason: true,
        });
        return { snapshot };
      }

      if (request.action === 'edit') {
        if (current.status === 'complete') {
          throw goalInvalidTransitionError(
            'A completed Goal cannot be edited',
            beforeSnapshot,
          );
        }
        // Upstream GoalManager does not yet support in-place edit without
        // minting a new id; degrade edit to replace while keeping non-active
        // goals from unexpectedly activating.
        const preserveStatus =
          beforeResult.goal?.status && beforeResult.goal.status !== 'active'
            ? beforeResult.goal.status
            : 'active';
        const revisionBeforeEdit = current.revision;
        const updated = await runGoalMutation(
          () =>
            host.setGoal(sessionId, {
              objective: request.objective,
              status: preserveStatus,
            }),
          () => currentSnapshotForError(sessionId, beforeSnapshot),
        );
        const needsBump =
          updated.goal !== null &&
          updated.goal.id === current.goalId &&
          stateFor(sessionId).revision === revisionBeforeEdit;
        const snapshot = syncObservedGoal(sessionId, updated.goal, {
          ...(needsBump ? { incrementRevision: true } : {}),
          clearReason: true,
        });
        return { snapshot };
      }

      if (request.action === 'pause') {
        if (current.status !== 'active') {
          throw goalInvalidTransitionError(
            'Only an active Goal can be paused',
            beforeSnapshot,
          );
        }
        const paused = await runGoalMutation(
          () => host.setGoal(sessionId, { status: 'paused' }),
          () => currentSnapshotForError(sessionId, beforeSnapshot),
        );
        const snapshot = syncObservedGoal(sessionId, paused.goal, {
          ...(request.reason !== undefined
            ? { reason: request.reason }
            : { clearReason: true }),
        });
        return { snapshot };
      }

      // action === 'resume'
      if (current.status === 'complete') {
        throw goalInvalidTransitionError(
          'A completed Goal cannot be resumed',
          beforeSnapshot,
        );
      }
      if (current.status === 'active') {
        throw goalInvalidTransitionError(
          'An active Goal cannot be resumed',
          beforeSnapshot,
        );
      }
      const resumed = await runGoalMutation(
        () => host.resumeGoal(sessionId),
        () => currentSnapshotForError(sessionId, beforeSnapshot),
      );
      const snapshot = syncObservedGoal(sessionId, resumed.goal, {
        clearReason: true,
      });
      return { snapshot };
    });
  };

  const currentSnapshotForError = async (
    sessionId: string,
    fallback: WireGoalSnapshotV2,
  ): Promise<WireGoalSnapshotV2> => {
    try {
      const latest = await host.getGoal(sessionId);
      return syncObservedGoal(sessionId, latest.goal);
    } catch {
      return fallback;
    }
  };

  return {
    handlers: () =>
      [
        [SERVE_CONTROL_EXT_METHODS.sessionGoalGet, handleGoalGet],
        [SERVE_CONTROL_EXT_METHODS.sessionGoalClear, handleGoalClear],
        [SERVE_CONTROL_EXT_METHODS.sessionGoalControl, handleGoalControl],
      ] as const,
    onThreadEvent: (sessionId, event) => {
      const kind = event.notice?.kind;
      if (kind !== 'goalChanged' && kind !== 'goalCleared') return false;
      const key = normalizeSessionId(sessionId);
      if (kind === 'goalCleared') {
        syncObservedGoal(key, null);
        return true;
      }
      const noticeGoal = parseHarnessGoalSnapshot(event.notice?.goal);
      if (noticeGoal) {
        const noticeReason =
          typeof event.notice?.reason === 'string' &&
          event.notice.reason.trim().length > 0
            ? event.notice.reason.trim()
            : undefined;
        syncObservedGoal(key, noticeGoal, {
          ...(noticeReason !== undefined ? { reason: noticeReason } : {}),
        });
      }
      return true;
    },
    cleanupSession: (sessionId) => {
      const key = normalizeSessionId(sessionId);
      states.delete(key);
      inFlight.delete(key);
    },
  };
}

export function toBridgeSessionGoal(
  snapshot: WireGoalSnapshotV2,
): WireBridgeSessionGoal {
  const activeGoal = snapshot.goal?.status === 'active' ? snapshot.goal : null;
  return {
    snapshot,
    active: activeGoal
      ? {
          condition: activeGoal.objective,
          iterations: activeGoal.turnCount,
          setAt: activeGoal.createdAt,
          ...(activeGoal.lastReason !== undefined
            ? { lastReason: activeGoal.lastReason }
            : {}),
        }
      : null,
  };
}

export function parseGoalControlRequest(
  value: unknown,
): ParsedGoalControlRequest | undefined {
  if (!isPlainObject(value)) return undefined;
  const action = value['action'];
  switch (action) {
    case 'create': {
      if (!hasOnlyKeys(value, ['action', 'objective', 'maxTurns'])) {
        return undefined;
      }
      const objective = nonEmptyTrimmed(value['objective']);
      if (!objective) return undefined;
      const maxTurns = parseOptionalMaxTurns(value['maxTurns']);
      if (maxTurns === INVALID) return undefined;
      return {
        action: 'create',
        objective,
        ...(maxTurns !== undefined ? { maxTurns } : {}),
      };
    }
    case 'replace': {
      if (
        !hasOnlyKeys(value, [
          'action',
          'objective',
          'expectedGoalId',
          'expectedRevision',
          'maxTurns',
        ]) ||
        !hasExpectedVersion(value)
      ) {
        return undefined;
      }
      const objective = nonEmptyTrimmed(value['objective']);
      if (!objective) return undefined;
      const maxTurns = parseOptionalMaxTurns(value['maxTurns']);
      if (maxTurns === INVALID) return undefined;
      return {
        action: 'replace',
        objective,
        expectedGoalId: value['expectedGoalId'],
        expectedRevision: value['expectedRevision'],
        ...(maxTurns !== undefined ? { maxTurns } : {}),
      };
    }
    case 'edit': {
      if (
        !hasOnlyKeys(value, [
          'action',
          'objective',
          'expectedGoalId',
          'expectedRevision',
        ]) ||
        !hasExpectedVersion(value)
      ) {
        return undefined;
      }
      const objective = nonEmptyTrimmed(value['objective']);
      if (!objective) return undefined;
      return {
        action: 'edit',
        objective,
        expectedGoalId: value['expectedGoalId'],
        expectedRevision: value['expectedRevision'],
      };
    }
    case 'pause': {
      if (
        !hasOnlyKeys(value, [
          'action',
          'expectedGoalId',
          'expectedRevision',
          'reason',
        ]) ||
        !hasExpectedVersion(value)
      ) {
        return undefined;
      }
      const reason = value['reason'];
      if (reason !== undefined) {
        if (typeof reason !== 'string' || !isValidPauseReason(reason)) {
          return undefined;
        }
      }
      return {
        action: 'pause',
        expectedGoalId: value['expectedGoalId'],
        expectedRevision: value['expectedRevision'],
        ...(reason === undefined ? {} : { reason }),
      };
    }
    case 'resume':
    case 'clear': {
      if (
        !hasOnlyKeys(value, ['action', 'expectedGoalId', 'expectedRevision']) ||
        !hasExpectedVersion(value)
      ) {
        return undefined;
      }
      return {
        action,
        expectedGoalId: value['expectedGoalId'],
        expectedRevision: value['expectedRevision'],
      };
    }
    default:
      return undefined;
  }
}

const INVALID = Symbol('invalid');

function parseOptionalMaxTurns(
  value: unknown,
): number | null | undefined | typeof INVALID {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (
    typeof value === 'number' &&
    (value === -1 || (Number.isSafeInteger(value) && value > 0))
  ) {
    return value;
  }
  return INVALID;
}

function projectGoalRecord(
  raw: HarnessGoalSnapshot,
  revision: number,
  lastReason: string | undefined,
): WireGoalRecord {
  const { status, limitKind } = mapGoalStatus(raw.status);
  const turnCount =
    Number.isInteger(raw.turns_used) && raw.turns_used >= 0
      ? raw.turns_used
      : 0;
  const activeTimeMs =
    Number.isFinite(raw.time_used_seconds) && raw.time_used_seconds >= 0
      ? Math.round(raw.time_used_seconds * 1000)
      : 0;
  const turnBudget =
    typeof raw.max_turns === 'number' &&
    Number.isInteger(raw.max_turns) &&
    raw.max_turns > 0
      ? raw.max_turns
      : undefined;

  return {
    goalId: raw.id,
    revision: Math.max(1, revision),
    objective: raw.objective,
    status,
    evidenceCursor: { recordId: null },
    turnCount,
    activeTimeMs,
    tokensUsed: 0,
    ...(turnBudget !== undefined ? { turnBudget } : {}),
    createdAt: Number.isFinite(raw.created_at) ? raw.created_at : 0,
    updatedAt: Number.isFinite(raw.updated_at) ? raw.updated_at : 0,
    ...(lastReason !== undefined ? { lastReason } : {}),
    ...(limitKind !== undefined && status === 'usage_limited'
      ? { limitKind }
      : {}),
  };
}

function mapGoalStatus(status: string): {
  status: WireGoalStatus;
  limitKind?: WireGoalRecord['limitKind'];
} {
  switch (status) {
    case 'active':
    case 'paused':
    case 'blocked':
    case 'usage_limited':
    case 'complete':
      return { status };
    case 'budget_limited':
      return { status: 'usage_limited', limitKind: 'token_budget' };
    default:
      return { status: 'paused' };
  }
}

function parseHarnessGoalSnapshot(
  value: unknown,
): HarnessGoalSnapshot | undefined {
  if (!isPlainObject(value)) return undefined;
  if (
    typeof value['id'] !== 'string' ||
    !value['id'] ||
    typeof value['objective'] !== 'string' ||
    typeof value['status'] !== 'string' ||
    typeof value['turns_used'] !== 'number' ||
    typeof value['time_used_seconds'] !== 'number' ||
    typeof value['created_at'] !== 'number' ||
    typeof value['updated_at'] !== 'number'
  ) {
    return undefined;
  }
  return value as unknown as HarnessGoalSnapshot;
}

function requireLiveSessionId(
  params: Record<string, unknown>,
  host: Pick<SessionGoalHost, 'isLive'>,
): string {
  const raw = params['sessionId'];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(raw);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }
  return sessionId;
}

function goalConflictError(current: WireGoalSnapshotV2): RequestError {
  return new RequestError(
    -32009,
    'Goal version does not match the current session Goal',
    { errorKind: 'goal_conflict', current },
  );
}

function goalInvalidTransitionError(
  message: string,
  current: WireGoalSnapshotV2,
): RequestError {
  return new RequestError(-32009, message, {
    errorKind: 'goal_invalid_transition',
    current,
  });
}

async function runGoalMutation<T>(
  fn: () => Promise<T>,
  getCurrentSnapshot: () => Promise<WireGoalSnapshotV2>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    const current = await getCurrentSnapshot();
    throw new RequestError(
      -32603,
      error instanceof Error ? error.message : 'Goal persistence failed',
      { errorKind: 'goal_persist_failed', current },
    );
  }
}

function isValidPauseReason(reason: string): boolean {
  if (!reason.trim()) return false;
  if (reason.length <= GOAL_PAUSE_REASON_MAX_CHARACTERS) return true;
  let count = 0;
  for (const _cp of reason) {
    if (++count > GOAL_PAUSE_REASON_MAX_CHARACTERS) return false;
  }
  return true;
}

function hasExpectedVersion(value: Record<string, unknown>): value is Record<
  string,
  unknown
> & {
  expectedGoalId: string;
  expectedRevision: number;
} {
  return (
    typeof value['expectedGoalId'] === 'string' &&
    value['expectedGoalId'].length > 0 &&
    typeof value['expectedRevision'] === 'number' &&
    Number.isInteger(value['expectedRevision']) &&
    value['expectedRevision'] > 0
  );
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}
