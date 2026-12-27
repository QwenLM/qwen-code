/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  RequestError,
  type SetSessionModelRequest,
  type SetSessionModelResponse,
} from '@agentclientprotocol/sdk';
import {
  PromptDeadlineExceededError,
  SessionNotFoundError,
} from '../bridgeErrors.js';
import {
  INTERRUPTED_PROMPT_ABORT_REASON,
  USER_CANCEL_ABORT_REASON,
} from '../bridgeTypes.js';
import type { EventBus } from '../eventBus.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { hasModelSwitchGuard } from './model-switch-guard.js';

function modelSwitchTargetKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\([^()]+\)$/, '') || trimmed;
}

export interface ModelTurnBoundaryOwner {
  sessionId: string;
  events: EventBus;
  clientIds?: { has(clientId: string): boolean };
  promptActive: boolean;
  goalTurnActive?: boolean;
  backgroundTurn?: unknown;
}

type Apply = () => Promise<SetSessionModelResponse>;

export interface ModelTurnBoundaryPending {
  id: string;
  modelId: string;
  apply: () => Promise<SetSessionModelResponse>;
}

interface SwitchRecord {
  seq: number;
  guarded: boolean;
  pending?: ModelTurnBoundaryPending;
}

function abortWaitError(signal: AbortSignal): unknown {
  const reason = signal.reason;
  if (reason instanceof PromptDeadlineExceededError) return reason;
  return new DOMException('Prompt aborted', 'AbortError');
}

async function waitForSettledPromise(
  promise: Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await promise;
    return;
  }
  if (signal.aborted) throw abortWaitError(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortWaitError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function goalTurnFenceTimeoutMsFor(
  initializeTimeoutMs = 10_000,
): number {
  return Math.min(2_147_483_647, Math.max(11_000, initializeTimeoutMs + 1_000));
}

export class ModelTurnBoundary {
  readonly goalTurnFenceTimeoutMs: number;
  private pending?: ModelTurnBoundaryPending;
  private takenPending?: ModelTurnBoundaryPending;
  private readonly pendingSeq = new WeakMap<ModelTurnBoundaryPending, number>();
  private readonly switchRecords: SwitchRecord[] = [];
  private heldSettledWaiters = new Set<() => void>();
  private sequence = 0;
  private readonly epoch = randomUUID();
  private revision = 0;
  private readonly applying = new Set<Promise<void>>();
  private readonly timedOutSwitchTargets = new Map<string, number>();

  constructor(initializeTimeoutMs = 10_000) {
    this.goalTurnFenceTimeoutMs =
      goalTurnFenceTimeoutMsFor(initializeTimeoutMs);
  }

  snapshot() {
    const pending = this.pending;
    return {
      epoch: this.epoch,
      revision: this.revision,
      ...(pending && {
        id: pending.id,
        modelId: pending.modelId,
      }),
    };
  }

  private publish(owner: ModelTurnBoundaryOwner) {
    this.revision++;
    owner.events.publish({
      type: 'model_pending_changed',
      data: { sessionId: owner.sessionId, ...this.snapshot() },
    });
    this.notifyHeldSettled();
  }

  private static cancelId(req: SetSessionModelRequest): string | undefined {
    const cancel = req._meta?.['cancelPendingModel'];
    return typeof cancel === 'string' && cancel.length > 0 ? cancel : undefined;
  }

  static requested(req: SetSessionModelRequest) {
    return (
      req._meta?.['modelAtTurnBoundary'] === true ||
      ModelTurnBoundary.cancelId(req) !== undefined
    );
  }

  private hasGuardedSwitch() {
    return this.switchRecords.some((record) => record.guarded);
  }

  private hasApplyingOrHeld() {
    return (
      this.applying.size > 0 ||
      this.takenPending !== undefined ||
      this.hasGuardedSwitch()
    );
  }

  async waitForApplying(abortSignal?: AbortSignal) {
    while (this.hasApplyingOrHeld()) {
      if (abortSignal?.aborted) throw abortWaitError(abortSignal);
      if (this.applying.size > 0) {
        await waitForSettledPromise(
          Promise.all([...this.applying]),
          abortSignal,
        );
      } else {
        await this.waitForHeldSettled(abortSignal);
      }
    }
  }

  async waitForGoalStart(
    owner: ModelTurnBoundaryOwner,
    abortSignal?: AbortSignal,
  ) {
    await Promise.resolve();
    for (;;) {
      if (abortSignal?.aborted) throw abortWaitError(abortSignal);
      if (
        !owner.promptActive &&
        !owner.goalTurnActive &&
        !owner.backgroundTurn
      ) {
        this.drain(owner);
      }
      if (this.hasApplyingOrHeld()) {
        await this.waitForApplying(abortSignal);
        await Promise.resolve();
        continue;
      }
      if (this.pending === undefined) return;
      await this.waitForHeldSettled(abortSignal);
      await Promise.resolve();
    }
  }

  private waitForHeldSettled(abortSignal?: AbortSignal): Promise<void> {
    if (abortSignal?.aborted)
      return Promise.reject(abortWaitError(abortSignal));
    if (!abortSignal) {
      return new Promise<void>((resolve) => {
        this.heldSettledWaiters.add(() => resolve());
      });
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.heldSettledWaiters.delete(done);
        reject(abortWaitError(abortSignal));
      };
      const done = () => {
        abortSignal.removeEventListener('abort', onAbort);
        resolve();
      };
      this.heldSettledWaiters.add(done);
      abortSignal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private notifyHeldSettled() {
    const waiters = [...this.heldSettledWaiters];
    this.heldSettledWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  run<TSource>(
    owner: ModelTurnBoundaryOwner,
    req: SetSessionModelRequest,
    originatorClientId: string | undefined,
    source: TSource,
    precheck: () => void,
    dispatch: (
      change: SetSessionModelRequest,
      source: TSource | undefined,
    ) => Promise<SetSessionModelResponse>,
  ): Promise<SetSessionModelResponse> {
    const publishFailure = (error: unknown) => {
      const attached =
        originatorClientId !== undefined &&
        (owner.clientIds === undefined ||
          owner.clientIds.has(originatorClientId));
      owner.events.publish({
        type: 'model_switch_failed',
        data: {
          sessionId: owner.sessionId,
          requestedModelId: req.modelId,
          error: error instanceof Error ? error.message : String(error),
        },
        ...(attached ? { originatorClientId } : {}),
      });
    };
    if (ModelTurnBoundary.cancelId(req) === undefined) {
      try {
        precheck();
      } catch (error) {
        publishFailure(error);
        return Promise.reject(error);
      }
    }
    return this.select(owner, req, async (change) => {
      try {
        precheck();
      } catch (error) {
        publishFailure(error);
        throw error;
      }
      const applySource =
        originatorClientId && owner.clientIds?.has(originatorClientId)
          ? source
          : undefined;
      return dispatch(change, applySource);
    });
  }

  select(
    owner: ModelTurnBoundaryOwner,
    req: SetSessionModelRequest,
    dispatch: (
      change: SetSessionModelRequest,
    ) => Promise<SetSessionModelResponse>,
  ): Promise<SetSessionModelResponse> {
    const meta = req._meta;
    const apply = () =>
      dispatch({
        ...req,
        _meta: {
          ...meta,
          modelAtTurnBoundary: undefined,
          cancelPendingModel: undefined,
        },
      });
    const cancel = ModelTurnBoundary.cancelId(req);
    if (cancel !== undefined) {
      let cancelled = false;
      if (this.pending && cancel === this.pending.id) {
        this.pending = undefined;
        this.publish(owner);
        cancelled = true;
      } else if (this.takenPending?.id === cancel) {
        this.takenPending = undefined;
        this.notifyHeldSettled();
        cancelled = true;
      }
      return Promise.resolve({
        _meta: {
          modelBoundary: this.snapshot(),
          ...(cancelled ? { modelBoundaryCancelled: true } : {}),
        },
      });
    }
    if (meta?.['modelAtTurnBoundary'] !== true) return apply();
    // A newer boundary request supersedes any intent held by an in-flight
    // guarded/config/attach switch so a later refusal cannot restore it.
    this.takenPending = undefined;
    this.notifyHeldSettled();
    if (owner.promptActive || owner.goalTurnActive || owner.backgroundTurn) {
      const pending: ModelTurnBoundaryPending = {
        id: randomUUID(),
        modelId: req.modelId,
        apply,
      };
      this.pendingSeq.set(pending, ++this.sequence);
      this.pending = pending;
      this.publish(owner);
      return Promise.resolve({ _meta: { modelBoundary: this.snapshot() } });
    }
    return this.start(apply);
  }

  private hasNewerGuardedSwitch(pending: ModelTurnBoundaryPending) {
    const seq = this.pendingSeq.get(pending);
    return (
      seq !== undefined &&
      this.switchRecords.some((record) => record.guarded && record.seq > seq)
    );
  }

  drain(owner: ModelTurnBoundaryOwner, preemptAutomatic = false) {
    if (
      !this.pending ||
      owner.promptActive ||
      (!preemptAutomatic && (owner.goalTurnActive || owner.backgroundTurn)) ||
      this.hasNewerGuardedSwitch(this.pending)
    )
      return;
    const { apply } = this.pending;
    this.pending = undefined;
    this.publish(owner);
    void this.start(apply);
  }

  clearPending(owner: ModelTurnBoundaryOwner) {
    const hadPending = this.pending !== undefined;
    this.pending = undefined;
    this.takenPending = undefined;
    this.notifyHeldSettled();
    if (hadPending) this.publish(owner);
  }

  takePending(owner: ModelTurnBoundaryOwner) {
    const pending = this.pending;
    if (!pending) return undefined;
    this.takenPending = pending;
    this.pending = undefined;
    this.publish(owner);
    return pending;
  }

  restorePending(
    owner: ModelTurnBoundaryOwner,
    pending: ModelTurnBoundaryPending | undefined,
  ) {
    if (!pending || this.takenPending !== pending) return;
    this.takenPending = undefined;
    this.notifyHeldSettled();
    if (this.pending) return;
    this.pending = pending;
    this.publish(owner);
  }

  commitPending(pending: ModelTurnBoundaryPending | undefined) {
    if (pending && this.takenPending === pending) {
      this.takenPending = undefined;
      this.notifyHeldSettled();
    }
  }

  prepareSwitch(
    owner: ModelTurnBoundaryOwner,
    guarded: boolean,
  ): ModelTurnBoundaryPending | undefined {
    const seq = ++this.sequence;
    if (!guarded) {
      this.clearPending(owner);
      this.switchRecords.push({ seq, guarded: false });
      return undefined;
    }
    const pending = this.takePending(owner);
    this.switchRecords.push(
      pending ? { seq, guarded: true, pending } : { seq, guarded: true },
    );
    return pending;
  }

  settleSwitch(
    owner: ModelTurnBoundaryOwner,
    pending: ModelTurnBoundaryPending | undefined,
    refused: boolean,
    supersede = false,
  ) {
    const record = this.takeSwitchRecord(pending);
    if (refused) {
      this.restorePending(owner, pending);
    } else {
      this.commitPending(pending);
      if (supersede) this.dropSupersededPending(owner, record?.seq);
    }
    this.notifyHeldSettled();
  }

  settleTimeout(
    owner: ModelTurnBoundaryOwner,
    pending: ModelTurnBoundaryPending | undefined,
    targetModelId?: unknown,
  ) {
    const key = modelSwitchTargetKey(targetModelId);
    if (key) {
      this.timedOutSwitchTargets.set(
        key,
        (this.timedOutSwitchTargets.get(key) ?? 0) + 1,
      );
    }
    this.settleSwitch(owner, pending, false, true);
  }

  promoteModel(owner: ModelTurnBoundaryOwner, modelId?: string) {
    const key = modelSwitchTargetKey(modelId);
    if (key) {
      const count = this.timedOutSwitchTargets.get(key);
      if (count !== undefined) {
        if (count <= 1) this.timedOutSwitchTargets.delete(key);
        else this.timedOutSwitchTargets.set(key, count - 1);
        return;
      }
    }
    this.clearPending(owner);
  }

  private takeSwitchRecord(pending: ModelTurnBoundaryPending | undefined) {
    if (pending) {
      const index = this.switchRecords.findIndex(
        (record) => record.pending === pending,
      );
      return index === -1 ? undefined : this.switchRecords.splice(index, 1)[0];
    }
    const index = this.switchRecords.findIndex(
      (record) => record.pending === undefined,
    );
    return index === -1 ? undefined : this.switchRecords.splice(index, 1)[0];
  }

  private dropSupersededPending(
    owner: ModelTurnBoundaryOwner,
    seq: number | undefined,
  ) {
    if (seq === undefined) return;
    const takenSeq = this.takenPending
      ? this.pendingSeq.get(this.takenPending)
      : undefined;
    if (takenSeq !== undefined && takenSeq < seq) {
      this.takenPending = undefined;
      this.notifyHeldSettled();
    }
    const pendingSeq = this.pending
      ? this.pendingSeq.get(this.pending)
      : undefined;
    if (pendingSeq !== undefined && pendingSeq < seq) {
      this.pending = undefined;
      this.publish(owner);
    }
  }

  async waitForApplyingAndRecheck<T extends ModelTurnBoundaryOwner>(
    sessionId: string,
    isClosing: () => boolean,
    assertLive: (sessionId: string, entry: T) => void,
    owner: T,
    abortSignal?: AbortSignal,
  ) {
    await Promise.resolve();
    let waited = false;
    const assertAdmissible = () => {
      assertLive(sessionId, owner);
      if (isClosing()) throw new SessionNotFoundError(sessionId);
    };
    for (;;) {
      assertAdmissible();
      if (!owner.promptActive && !abortSignal?.aborted) {
        this.drain(owner, true);
      }
      if (!this.hasApplyingOrHeld()) break;
      waited = true;
      await this.waitForApplying(abortSignal);
    }
    if (abortSignal?.aborted) {
      const reason = abortSignal.reason;
      const internalCancel =
        reason === USER_CANCEL_ABORT_REASON ||
        reason === INTERRUPTED_PROMPT_ABORT_REASON;
      if (waited || !internalCancel) {
        if (reason instanceof PromptDeadlineExceededError) throw reason;
        throw new DOMException('Prompt aborted', 'AbortError');
      }
    }
  }

  withSnapshot<T extends { state: Record<string, unknown> }>(status: T) {
    return {
      ...status,
      state: { ...status.state, modelBoundary: this.snapshot() },
    };
  }

  private start(apply: Apply) {
    const work = apply();
    // The model FIFO serializes all writes, but a fast-failing newer apply
    // must not clear the fence while an earlier switch is still in flight.
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    this.applying.add(settled);
    void settled.then(() => {
      this.applying.delete(settled);
    });
    return work;
  }
}

export async function waitForBackgroundModelBoundary(
  modelBoundary: ModelTurnBoundary,
  preceding: { promptId: string; promise: Promise<void> } | undefined,
  afterPromptId: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (preceding && preceding.promptId === afterPromptId) {
    try {
      await waitForSettledPromise(preceding.promise, signal);
    } catch {
      return false;
    }
  }
  try {
    await modelBoundary.waitForApplying(signal);
  } catch {
    return false;
  }
  return !signal?.aborted;
}

export function runModelSwitchBoundary<
  TEntry extends ModelTurnBoundaryOwner & {
    modelBoundary: ModelTurnBoundary;
    closing?: boolean;
  },
  TSource,
>(
  entry: TEntry,
  req: SetSessionModelRequest,
  originatorClientId: string | undefined,
  source: TSource | undefined,
  assertLive: (sessionId: string, entry: TEntry) => void,
  assertAdmits: (entry: TEntry) => void,
  isClosing: (entry: TEntry) => boolean,
  dispatch: (
    sessionId: string,
    change: SetSessionModelRequest,
    source: TSource | undefined,
  ) => Promise<SetSessionModelResponse>,
) {
  return entry.modelBoundary.run(
    entry,
    req,
    originatorClientId,
    source,
    () => {
      assertLive(entry.sessionId, entry);
      if (isClosing(entry)) throw new SessionNotFoundError(entry.sessionId);
      assertAdmits(entry);
    },
    (change, src) => dispatch(entry.sessionId, change, src),
  );
}

export function classifyModelSwitchRequest(req: SetSessionModelRequest) {
  const guardedSwitch = hasModelSwitchGuard(req);
  const boundaryRequested = ModelTurnBoundary.requested(req);
  const cancelValue = req._meta?.['cancelPendingModel'];
  const cancelling = typeof cancelValue === 'string' && cancelValue.length > 0;
  if (boundaryRequested && guardedSwitch) {
    throw RequestError.invalidParams(
      undefined,
      'modelAtTurnBoundary and cancelPendingModel cannot be combined with a model switch guard',
    );
  }
  if (
    boundaryRequested &&
    !cancelling &&
    (typeof req.modelId !== 'string' || req.modelId.length === 0)
  ) {
    throw RequestError.invalidParams(
      undefined,
      '`modelId` is required and must be a non-empty string',
    );
  }
  if (
    boundaryRequested &&
    cancelling &&
    typeof req.modelId === 'string' &&
    req.modelId.length > 0
  ) {
    throw RequestError.invalidParams(
      undefined,
      '`cancelPendingModel` requires an empty `modelId`',
    );
  }
  return { boundaryRequested, guardedSwitch };
}

export function getCanonicalModelId(
  response: unknown,
  fallback: string,
): string {
  if (
    typeof response !== 'object' ||
    response === null ||
    !('_meta' in response) ||
    typeof response._meta !== 'object' ||
    response._meta === null
  ) {
    return fallback;
  }
  const modelSwitch = (response._meta as Record<string, unknown>)[
    META_KEYS.modelSwitch
  ];
  if (typeof modelSwitch !== 'object' || modelSwitch === null) return fallback;
  const modelId = (modelSwitch as Record<string, unknown>)['modelId'];
  return typeof modelId === 'string' ? modelId : fallback;
}
