/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReasoningSelection } from '@qwen-code/sdk/daemon';
import type { DaemonReasoningControls } from '../../daemon/session/types';
import type {
  ManagedModelOption,
  ManagedModelSelection,
  ManagedReasoningEffort,
  ManagedReasoningSelection,
  ManagedSessionModels,
} from './managed-agent-provider';

const MANAGED_REASONING_EFFORTS: ReadonlySet<string> = new Set<string>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export function isManagedReasoningEffort(
  value: unknown,
): value is ManagedReasoningEffort {
  return typeof value === 'string' && MANAGED_REASONING_EFFORTS.has(value);
}

export function isManagedReasoningSelection(
  value: unknown,
): value is ManagedReasoningSelection {
  return value === 'none' || isManagedReasoningEffort(value);
}

function validModelEfforts(
  model: ManagedModelOption | undefined,
): ManagedReasoningEffort[] {
  if (!model || model.reasoning?.toggleOnly === true) return [];
  if (!Array.isArray(model.reasoningEfforts)) return [];
  return model.reasoningEfforts.filter(isManagedReasoningEffort);
}

export function managedModelSupportsEffort(
  model: ManagedModelOption | undefined,
  effort: ManagedReasoningSelection,
): boolean {
  if (!model) return false;
  if (effort === 'none') return model.reasoning?.canDisable === true;
  return validModelEfforts(model).includes(effort);
}

/**
 * Preserves the current session's reasoning selection across a model switch
 * whenever the target model supports it; drops it to model default otherwise so
 * switching to a less capable model never fails with a 400.
 */
export function carryManagedReasoningEffort(
  targetModel: ManagedModelOption | undefined,
  currentEffort: ManagedReasoningSelection | undefined,
  reasoningEffortSupported: boolean | undefined,
): ManagedReasoningSelection | undefined {
  if (reasoningEffortSupported !== true || !currentEffort || !targetModel) {
    return undefined;
  }
  return managedModelSupportsEffort(targetModel, currentEffort)
    ? currentEffort
    : undefined;
}

export function toManagedReasoningControls(
  model: ManagedModelOption | undefined,
  selectedEffort: ManagedReasoningSelection | undefined,
  reasoningEffortSupported: boolean | undefined,
): DaemonReasoningControls | undefined {
  if (reasoningEffortSupported !== true || !model) return undefined;
  if (model.reasoning?.toggleOnly === true) {
    const canDisable = model.reasoning.canDisable === true;
    const enabled = canDisable ? selectedEffort !== 'none' : true;
    return {
      enabled,
      effort: 'default',
      efforts: [],
      ...(canDisable ? {} : { canDisable: false }),
    };
  }
  const efforts = validModelEfforts(model);
  if (efforts.length === 0) return undefined;
  const canDisable = model.reasoning?.canDisable === true;
  const defaultEffort =
    model.reasoning?.defaultEffort &&
    efforts.includes(model.reasoning.defaultEffort)
      ? model.reasoning.defaultEffort
      : undefined;
  const enabled = canDisable && selectedEffort === 'none' ? false : true;
  const effort =
    enabled &&
    selectedEffort &&
    selectedEffort !== 'none' &&
    efforts.includes(selectedEffort)
      ? selectedEffort
      : (defaultEffort ?? 'default');
  return {
    enabled,
    effort,
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(canDisable ? {} : { canDisable: false }),
  };
}

export function toManagedReasoningPreview(
  model: ManagedModelOption,
  reasoningEffortSupported: boolean | undefined,
): DaemonReasoningControls | undefined {
  return toManagedReasoningControls(model, undefined, reasoningEffortSupported);
}

export function toManagedAvailableModel(
  id: string,
  label: string,
  catalogModel: ManagedModelOption | undefined,
  reasoningEffortSupported: boolean | undefined,
): {
  id: string;
  label: string;
  reasoningPreview?: DaemonReasoningControls;
} {
  const reasoningPreview = catalogModel
    ? toManagedReasoningPreview(catalogModel, reasoningEffortSupported)
    : undefined;
  return { id, label, ...(reasoningPreview ? { reasoningPreview } : {}) };
}

export function toManagedSessionModelProps(
  options: ManagedSessionModels | undefined,
  selection: ManagedModelSelection | undefined,
  fallbackModelId: string | undefined,
) {
  const activeModel = options?.supported
    ? options.models.find(
        (model) => model.modelId === (selection?.modelId ?? fallbackModelId),
      )
    : undefined;
  return {
    activeModelId: activeModel?.modelId,
    reasoning: toManagedReasoningControls(
      activeModel,
      selection?.reasoningEffort,
      options?.reasoningEffortSupported,
    ),
    availableModels: options?.supported
      ? options.models.map((model) =>
          toManagedAvailableModel(
            model.modelId,
            model.label,
            model,
            options.reasoningEffortSupported,
          ),
        )
      : [],
  };
}

export function resolveManagedReasoningSelection(
  model: ManagedModelOption | undefined,
  value: ReasoningSelection,
  reasoningEffortSupported: boolean | undefined,
):
  | { valid: true; reasoningEffort: ManagedReasoningSelection | undefined }
  | { valid: false } {
  if (reasoningEffortSupported !== true || !model) return { valid: false };
  if (value === 'default') {
    return toManagedReasoningControls(model, undefined, true)
      ? { valid: true, reasoningEffort: undefined }
      : { valid: false };
  }
  if (!managedModelSupportsEffort(model, value)) return { valid: false };
  return { valid: true, reasoningEffort: value };
}
