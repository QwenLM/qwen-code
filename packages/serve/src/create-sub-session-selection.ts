/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  parseSessionStartupConfig,
  SessionStartupConfigError,
  type SessionStartupConfig,
} from '@qwen-code/acp-bridge/sessionStartupConfig';

export async function readCallerSelection(
  bridge: AcpSessionBridge,
  sessionId: string,
) {
  const { state } = await bridge.getSessionContextStatus(sessionId);
  const selected = (id: string) => {
    const option = state.configOptions?.find(
      (item) =>
        item && typeof item === 'object' && 'id' in item && item.id === id,
    );
    return option && typeof option === 'object' && 'currentValue' in option
      ? option.currentValue
      : undefined;
  };
  const modelServiceId = selected('model');
  if (
    modelServiceId === undefined ||
    modelServiceId === null ||
    (typeof modelServiceId === 'string' && !modelServiceId.trim())
  ) {
    return undefined;
  }
  return parseSessionStartupConfig({
    modelServiceId,
    reasoningEffort: selected('reasoning_effort'),
  });
}

/** Merge an explicit tool `model` / `reasoningEffort` onto inherited or policy
 * selection. Explicit effort requires a model id (`startupConfig` always does). */
export function withRequestedSubSessionSelection(
  resolved: SessionStartupConfig | undefined,
  model: string | undefined,
  reasoningEffort: SessionStartupConfig['reasoningEffort'] | undefined,
): {
  startupConfig?: SessionStartupConfig;
  modelServiceId?: string;
} {
  if (reasoningEffort === undefined) {
    if (model?.trim()) return { modelServiceId: model };
    return resolved ? { startupConfig: resolved } : {};
  }
  const modelServiceId = model?.trim() || resolved?.modelServiceId;
  if (!modelServiceId) {
    throw new SessionStartupConfigError(
      'invalid_startup_config',
      'reasoningEffort requires a model. Specify model explicitly for this launch.',
    );
  }
  return {
    startupConfig: parseSessionStartupConfig({
      modelServiceId,
      reasoningEffort,
    }),
  };
}

export function confirmRequestedReasoningEffortApplied(
  requested: SessionStartupConfig['reasoningEffort'] | undefined,
  startupConfig: SessionStartupConfig | undefined,
  applied: SessionStartupConfig['reasoningEffort'] | undefined,
): void {
  if (
    requested !== undefined &&
    startupConfig?.reasoningEffort !== undefined &&
    applied !== startupConfig.reasoningEffort
  ) {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      'The sub-session did not confirm the requested reasoning effort.',
    );
  }
}

export function requireLinkedRequestedReasoningEffort(
  daemon: string,
  reasoningEffort: SessionStartupConfig['reasoningEffort'] | undefined,
  supported: boolean | undefined,
): void {
  if (reasoningEffort !== undefined && !supported) {
    throw new Error(
      `Daemon "${daemon}" does not support per-launch reasoning effort. Upgrade the target daemon, or omit reasoningEffort.`,
    );
  }
}
