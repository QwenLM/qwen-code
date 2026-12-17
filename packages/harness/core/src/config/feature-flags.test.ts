/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLUGIN_SKILL_OVERRIDES_ENV,
  WORKFLOWS_DISABLE_ENV,
  resolvePluginSkillOverridesEnabled,
  resolveWorkflowsEnabled,
} from './feature-flags.js';

afterEach(() => vi.unstubAllEnvs());

describe('independent workflow and plugin skill switches', () => {
  it.each([
    [undefined, true, false],
    ['', true, false],
    ['false', true, false],
    ['0', true, false],
    ['true', false, true],
    ['1', false, true],
  ] as const)(
    'resolves explicit boolean value %s',
    (value, workflowEnabled, overridesEnabled) => {
      vi.stubEnv(WORKFLOWS_DISABLE_ENV, value);
      vi.stubEnv(PLUGIN_SKILL_OVERRIDES_ENV, undefined);
      expect(resolveWorkflowsEnabled()).toBe(workflowEnabled);
      expect(resolvePluginSkillOverridesEnabled()).toBe(false);

      vi.stubEnv(WORKFLOWS_DISABLE_ENV, undefined);
      vi.stubEnv(PLUGIN_SKILL_OVERRIDES_ENV, value);
      expect(resolveWorkflowsEnabled()).toBe(true);
      expect(resolvePluginSkillOverridesEnabled()).toBe(overridesEnabled);
    },
  );
});
