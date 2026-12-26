import { randomUUID } from 'node:crypto';
import type {
  SetSessionModelRequest,
  SetSessionModelResponse,
} from '@agentclientprotocol/sdk';
import type { EventBus } from '../eventBus.js';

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

export class ModelTurnBoundary {
  private pending?: ModelTurnBoundaryPending;
  private takenPending?: ModelTurnBoundaryPending;
  private readonly epoch = randomUUID();
  private revision = 0;
  private readonly applying = new Set<Promise<void>>();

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

  async waitForApplying() {
    while (this.applying.size > 0) {
      await Promise.all([...this.applying]);
    }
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
    return this.select(owner, req, async (change) => {
      try {
        precheck();
      } catch (error) {
        owner.events.publish({
          type: 'model_switch_failed',
          data: {
            sessionId: owner.sessionId,
            requestedModelId: req.modelId,
            error: error instanceof Error ? error.message : String(error),
          },
          ...(originatorClientId ? { originatorClientId } : {}),
        });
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
      if (this.pending && cancel === this.pending.id) {
        this.pending = undefined;
        this.publish(owner);
      } else if (this.takenPending?.id === cancel) {
        this.takenPending = undefined;
      }
      return Promise.resolve({ _meta: { modelBoundary: this.snapshot() } });
    }
    if (meta?.['modelAtTurnBoundary'] !== true) return apply();
    if (owner.promptActive || owner.goalTurnActive || owner.backgroundTurn) {
      this.pending = {
        id: randomUUID(),
        modelId: req.modelId,
        apply,
      };
      this.publish(owner);
      return Promise.resolve({ _meta: { modelBoundary: this.snapshot() } });
    }
    return this.start(apply);
  }

  drain(owner: ModelTurnBoundaryOwner) {
    if (
      !this.pending ||
      owner.promptActive ||
      owner.goalTurnActive ||
      owner.backgroundTurn
    )
      return;
    const { apply } = this.pending;
    this.pending = undefined;
    this.publish(owner);
    void this.start(apply);
  }

  clearPending(owner: ModelTurnBoundaryOwner) {
    this.takePending(owner);
  }

  takePending(owner: ModelTurnBoundaryOwner) {
    const pending = this.pending;
    if (!pending) return undefined;
    this.pending = undefined;
    this.takenPending = pending;
    this.publish(owner);
    return pending;
  }

  restorePending(
    owner: ModelTurnBoundaryOwner,
    pending: ModelTurnBoundaryPending | undefined,
  ) {
    if (!pending || this.takenPending !== pending) return;
    this.takenPending = undefined;
    if (this.pending) return;
    this.pending = pending;
    this.publish(owner);
  }

  commitPending(pending: ModelTurnBoundaryPending | undefined) {
    if (pending && this.takenPending === pending) {
      this.takenPending = undefined;
    }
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
