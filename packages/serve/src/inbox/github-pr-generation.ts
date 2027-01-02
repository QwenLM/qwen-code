/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkspaceRuntimeGeneration } from '../workspace-registry.js';

// advancePolicyRevision replaces the wrapper without replacing the runtime.
export function pinPrGeneration({
  generationId,
  guard,
  runtime,
}: WorkspaceRuntimeGeneration) {
  const { bridge } = runtime;
  return (current: WorkspaceRuntimeGeneration | undefined) =>
    current !== undefined &&
    current.generationId === generationId &&
    current.guard === guard &&
    !guard.closed &&
    current.runtime === runtime &&
    runtime.bridge === bridge;
}
