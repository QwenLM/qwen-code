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
  bootstrapAndPromptV1: false,
  compiledExtensionIndexV1: false,
};

/**
 * Formats `GET /capabilities` `features` as a boolean map under
 * `--standby-only` mode, keeping every enabled serve feature set to `true`
 * alongside the explicit standby/prewarm capability booleans.
 */
export function formatStandbyCapabilitiesFeatures(
  features: ReadonlyArray<ServeFeature | string>,
  flags: StandbyCapabilityFlags,
): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  for (const feature of features) {
    result[feature] = true;
  }
  result['standbyBind'] = Boolean(flags.standbyBind);
  result['bootstrapAndPromptV1'] = Boolean(flags.bootstrapAndPromptV1);
  result['compiledExtensionIndexV1'] = Boolean(flags.compiledExtensionIndexV1);
  return result;
}
