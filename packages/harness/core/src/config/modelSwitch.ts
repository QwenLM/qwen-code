/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from './config.js';
import { CustomProviderAccessError } from './custom-provider-access.js';
import type { ModelSwitchFields } from '../hooks/types.js';

/** Internal switch execution controls; hook fields come from the committed transition. */
export interface ModelSwitchContext {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
}

export interface ModelSelectionTicket {
  readonly signal: AbortSignal;
  readonly fromModel: string;
  isCurrent(): boolean;
}

export type ModelApplyResult =
  | {
      status: 'applied' | 'unchanged';
      fromModel: string;
      toModel: string;
      persistence: 'not_requested' | 'saved' | 'failed';
    }
  | { status: 'cancelled'; reason: string };

export type ModelSwitchResult =
  | ModelApplyResult
  | { status: 'failed'; reason: string; accessError?: CustomProviderAccessError };

/** Explicit requests only. Automatic selection continues to use Config.setModel. */
export async function switchModel(
  config: Config,
  model: string,
  options: ModelSwitchContext & { isTemporary?: boolean } = {},
): Promise<ModelSwitchResult> {
  const ticket = config.beginModelSelection(options);
  try {
    const listed = await config.getModelProviderManager().getModel(model);
    const target = listed?.key ?? model;
    if (!ticket.isCurrent()) return cancelled();
    // A same-model request can still persist the selection or update preferences.
    if (target === ticket.fromModel) {
      return await config.setModelWithResult(target, options.isTemporary, ticket);
    }
    const fields: ModelSwitchFields = {
      from_model: ticket.fromModel,
      to_model: target,
    };
    const hooks = config.getHookSystem();
    // Hook verdicts and errors cannot veto a model switch.
    await hooks
      ?.firePreModelSwitchEvent(fields, ticket.signal)
      .catch(() => undefined);
    if (!ticket.isCurrent()) return cancelled();
    const result = await config.setModelWithResult(
      target,
      options.isTemporary,
      ticket,
    );
    if (result.status === 'unchanged' && target !== ticket.fromModel) {
      if (result.toModel !== ticket.fromModel) return cancelled();
      return {
        status: 'failed',
        reason: `Model switch to "${target}" did not take effect.`,
      };
    }
    if (result.status === 'applied') {
      // Capture the committed transition. Post errors never change its outcome.
      await hooks
        ?.firePostModelSwitchEvent(
          { from_model: ticket.fromModel, to_model: result.toModel },
          ticket.signal,
        )
        .catch(() => undefined);
    }
    return result;
  } catch (error) {
    if (!ticket.isCurrent()) return cancelled();
    if (error instanceof CustomProviderAccessError) {
      return { status: 'failed', reason: error.message, accessError: error };
    }
    return {
      status: 'failed',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function cancelled(): ModelApplyResult {
  return {
    status: 'cancelled',
    reason: 'Session target changed; model update cancelled.',
  };
}

/**
 * Returns false only when the model applied but persistence failed. Throws for
 * cancelled or failed switches.
 */
export function modelSwitchSaved(result: ModelSwitchResult): boolean {
  if (result.status === 'failed' && result.accessError) {
    throw result.accessError;
  }
  if (result.status === 'cancelled' || result.status === 'failed') {
    throw new Error(result.reason);
  }
  return result.persistence !== 'failed';
}
