/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import type { DaemonWorkflowActionInput } from './types.js';

export function encodeWorkflowAction(
  action: Parameters<DaemonClient['sessionWorkflowTaskAction']>[2],
  input?: DaemonWorkflowActionInput,
): object {
  const budget = input?.budget;
  if (action === 'run-saved-with-budget') {
    if (!budget) throw new Error('A workflow budget is required');
  } else if (budget !== undefined && action !== 'run-saved') {
    throw new Error('Only run-saved supports a workflow budget');
  }

  if (action === 'save-copy') return { action, script: input?.script };
  if (action === 'save-run' && input?.capture) {
    const { name, digest } = input.capture;
    return { action, capture: { name, digest } };
  }
  if (
    action !== 'run-script' &&
    action !== 'run-saved' &&
    action !== 'run-saved-with-budget'
  ) {
    return { action };
  }

  return {
    // An old daemon must reject this start, not silently drop its limits.
    action: budget !== undefined ? 'run-saved-with-budget' : action,
    ...(budget !== undefined ? { budget } : {}),
    ...(input?.args !== undefined ? { args: input.args } : {}),
    ...(input?.sourceRef !== undefined ? { sourceRef: input.sourceRef } : {}),
    ...(action === 'run-script' && input?.script !== undefined
      ? { script: input.script }
      : {}),
  };
}
