/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DirectSkillActivationSource = 'slash_command' | 'selected_skills';

export interface DirectSkillActivation {
  skillName: string;
  activationSource: DirectSkillActivationSource;
  commit?: () => void;
  /** Model-only note delivered after a slash skill body. Never telemetry. */
  scopedVariantReminder?: string;
  bodyDedupHit?: boolean;
}
