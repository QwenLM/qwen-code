/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
export function isLocalOverloadPaused(
  overloadPaused: boolean,
  managedMode: boolean,
): boolean {
  return overloadPaused && !managedMode;
}

export function canRetrySideTaskCatalog({
  overloadPaused,
  managedMode,
  requestGeneration,
  failedGeneration,
}: {
  overloadPaused: boolean;
  managedMode: boolean;
  requestGeneration: number;
  failedGeneration?: number;
}): boolean {
  return (
    !isLocalOverloadPaused(overloadPaused, managedMode) &&
    failedGeneration !== undefined &&
    requestGeneration === failedGeneration
  );
}
