/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeFeature } from './capabilities.js';

export interface StandbyCapabilityFlags {
  readonly standbyBind: boolean;
  readonly bootstrapAndPromptV1: boolean;
  readonly compiledExtensionIndexV1: boolean;
}

export const PR1_STANDBY_CAPABILITY_FLAGS: StandbyCapabilityFlags = {
  standbyBind: true,
  bootstrapAndPromptV1: true,
  compiledExtensionIndexV1: true,
};

/**
 * Formats `GET /capabilities` `features` as a deduplicated `string[]` under
 * `--standby-only` mode, keeping every enabled serve feature alongside the
 * enabled standby/prewarm capability names without changing the array wire
 * type expected by existing clients.
 */
export function formatStandbyCapabilitiesFeatures(
  features: ReadonlyArray<ServeFeature | string>,
  flags: StandbyCapabilityFlags,
): string[] {
  const result = new Set<string>(features);
  if (flags.standbyBind) result.add('standbyBind');
  if (flags.bootstrapAndPromptV1) result.add('bootstrapAndPromptV1');
  if (flags.compiledExtensionIndexV1) result.add('compiledExtensionIndexV1');
  return [...result];
}
