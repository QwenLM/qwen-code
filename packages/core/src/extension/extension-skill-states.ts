/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { validateSkillName } from '../skills/types.js';

export function parseSkillStates(
  value: unknown,
): Record<string, boolean> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('"skillStates" must be an object of boolean values.');
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, enabled]) => {
      const normalizedName = name.trim().toLowerCase();
      validateSkillName(normalizedName);
      if (typeof enabled !== 'boolean') {
        throw new Error('"skillStates" must be an object of boolean values.');
      }
      return [normalizedName, enabled];
    }),
  );
}
