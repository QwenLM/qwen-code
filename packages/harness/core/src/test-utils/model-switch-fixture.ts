/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type {
  ModelSwitchContext,
  ModelSelectionTicket,
  ModelApplyResult,
} from '../config/modelSwitch.js';

/** Adapt legacy host test doubles to the detailed Core contract. No hooks run. */
export function withModelSwitchFixture<T>(value: T): T {
  const config = value as T & Config;
  if (!config.getSessionId) Object.assign(config, { getSessionId: () => 'host-test' });
  if (!config.getWorkingDir) Object.assign(config, { getWorkingDir: () => '/workspace' });
  if (!config.getActiveSessionTranscriptPath) Object.assign(config, { getActiveSessionTranscriptPath: () => '' });
  if (!config.getModelProviderManager)
    Object.assign(config, {
      getModelProviderManager: () => ({ getModel: async () => undefined }),
    });
  Object.assign(config, {
    getHookSystem: () => undefined,
    beginModelSelection: (
      context: ModelSwitchContext = {},
    ): ModelSelectionTicket => {
      const identity = config.getModelRequestIdentity();
      return {
        fromModel: config.getModel(),
        signal: context.signal ?? new AbortController().signal,
        isCurrent: () =>
          identity === config.getModelRequestIdentity() &&
          !context.signal?.aborted &&
          (context.isCurrent?.() ?? true),
      };
    },
    setModelWithResult: async (
      model: string,
      temporary = true,
      ticket: ModelSelectionTicket,
    ): Promise<ModelApplyResult> => {
      const fromModel = config.getModel();
      const saved = await config.setModel(model, temporary);
      if (!ticket.isCurrent())
        return {
          status: 'cancelled',
          reason: '会话目标已变化，模型更新已取消。',
        };
      const toModel = config.getModel();
      const persistence = temporary
        ? 'not_requested'
        : saved
          ? 'saved'
          : 'failed';
      if (toModel !== model)
        return { status: 'unchanged', fromModel, toModel, persistence };
      return {
        status: fromModel === model ? 'unchanged' : 'applied',
        fromModel,
        toModel,
        persistence,
      };
    },
  });
  return value;
}
