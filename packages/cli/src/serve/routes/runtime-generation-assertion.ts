/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

/**
 * Captures the generation-currency assertion for a session route: prefer the
 * registered generation's guard while it still owns this runtime, otherwise
 * fall back to the runtime's own guard. Shared by every session route so the
 * selection logic cannot drift between independent copies.
 */
export function captureRuntimeGenerationAssertion(
  workspaceRegistry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
): (() => void) | undefined {
  const registeredGeneration = workspaceRegistry.getManagedEntryByWorkspaceId(
    runtime.workspaceId,
  )?.current;
  const guard =
    registeredGeneration?.runtime === runtime
      ? registeredGeneration.guard
      : runtime.generationGuard;
  return guard ? () => guard.assertOpen() : undefined;
}
