import { randomUUID } from 'node:crypto';
import type {
  SetSessionModelRequest,
  SetSessionModelResponse,
} from '@agentclientprotocol/sdk';
import type { EventBus } from '../eventBus.js';
import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from '../bridgeTypes.js';

export interface ModelTurnBoundaryOwner {
  sessionId: string;
  events: EventBus;
  clientIds?: { has(clientId: string): boolean };
  promptActive: boolean;
  goalTurnActive?: boolean;
  backgroundTurn?: unknown;
}

type Apply = () => Promise<SetSessionModelResponse>;

export class ModelTurnBoundary {
  private pending?: {
    id: string;
    modelId: string;
    defaultScope?: string;
    apply: Apply;
  };
  private readonly epoch = randomUUID();
  private revision = 0;
  applying?: Promise<void>;

  snapshot() {
    const pending = this.pending;
    return {
      epoch: this.epoch,
      revision: this.revision,
      ...(pending && {
        id: pending.id,
        modelId: pending.modelId,
        defaultScope: pending.defaultScope,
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

  static requested(req: SetSessionModelRequest) {
    return (
      req._meta?.['modelAtTurnBoundary'] === true ||
      req._meta?.['cancelPendingModel'] !== undefined
    );
  }

  async waitForApplying() {
    while (this.applying) await this.applying;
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
      dispatch({ ...req, _meta: { ...meta, modelAtTurnBoundary: undefined } });
    const cancel = meta?.['cancelPendingModel'];
    if (cancel !== undefined) {
      if (this.pending && cancel === this.pending.id) {
        this.pending = undefined;
        this.publish(owner);
      }
      return Promise.resolve({ _meta: { modelBoundary: this.snapshot() } });
    }
    if (meta?.['modelAtTurnBoundary'] !== true) return apply();
    const scope = meta['modelDefaultScope'];
    const persistDefault =
      meta[SESSION_MODEL_PERSIST_DEFAULT_META_KEY] !== false;
    if (persistDefault && scope !== 'User' && scope !== 'Workspace') {
      throw new Error('Missing model default scope');
    }
    if (owner.promptActive || owner.goalTurnActive || owner.backgroundTurn) {
      this.pending = {
        id: randomUUID(),
        modelId: req.modelId,
        defaultScope:
          persistDefault && (scope === 'User' || scope === 'Workspace')
            ? scope
            : undefined,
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
    if (!this.pending) return;
    this.pending = undefined;
    this.publish(owner);
  }

  private start(apply: Apply) {
    const work = apply();
    // The model FIFO serializes all writes. Fence prompts on its newest tail,
    // but leave the original rejection visible to the caller and failure bus.
    const done = () => {
      if (this.applying === tail) this.applying = undefined;
    };
    const tail = work.then(done, done);
    this.applying = tail;
    return work;
  }
}
