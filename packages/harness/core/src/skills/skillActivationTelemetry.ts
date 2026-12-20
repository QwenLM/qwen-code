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
  /** Skill frontmatter facts that are safe to include in product telemetry. */
  telemetryData?: Record<string, unknown>;
}
