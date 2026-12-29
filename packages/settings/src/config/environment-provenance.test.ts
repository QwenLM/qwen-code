/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  applyInheritedEnvProvenanceFromEnv,
  isFileSourcedEnvKey,
  isWorkspaceSourcedEnvKey,
  resetEnvironmentTrackingForTesting,
} from './environment.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from './shared-env-keys.js';

describe('applyInheritedEnvProvenanceFromEnv', () => {
  afterEach(() => {
    resetEnvironmentTrackingForTesting();
  });

  it('is a no-op when provenance env var is absent', () => {
    const env: NodeJS.ProcessEnv = {};
    applyInheritedEnvProvenanceFromEnv(env);
    expect(env[PRIVATE_RELAUNCH_ENV_PROVENANCE]).toBeUndefined();
    expect(isWorkspaceSourcedEnvKey('WS_KEY')).toBe(false);
    expect(isFileSourcedEnvKey('HOME_KEY')).toBe(false);
  });

  it('merges provenance from env after standby bind and preserves normalized payload', () => {
    const env: NodeJS.ProcessEnv = {
      [PRIVATE_RELAUNCH_ENV_PROVENANCE]: JSON.stringify({
        dotEnv: ['HOME_KEY'],
        settingsEnv: ['USER_SETTING_KEY'],
        workspace: [],
      }),
    };
    applyInheritedEnvProvenanceFromEnv(env);
    expect(isFileSourcedEnvKey('HOME_KEY')).toBe(true);
    expect(isFileSourcedEnvKey('USER_SETTING_KEY')).toBe(true);
    expect(isWorkspaceSourcedEnvKey('WS_SECRET')).toBe(false);

    env[PRIVATE_RELAUNCH_ENV_PROVENANCE] = JSON.stringify({
      dotEnv: ['WS_SECRET'],
      settingsEnv: [],
      workspace: ['WS_SECRET'],
    });
    applyInheritedEnvProvenanceFromEnv(env);

    expect(isWorkspaceSourcedEnvKey('WS_SECRET')).toBe(true);
    expect(isFileSourcedEnvKey('WS_SECRET')).toBe(true);
    expect(isFileSourcedEnvKey('HOME_KEY')).toBe(true);
    expect(JSON.parse(env[PRIVATE_RELAUNCH_ENV_PROVENANCE]!)).toEqual({
      dotEnv: ['HOME_KEY', 'WS_SECRET'],
      settingsEnv: ['USER_SETTING_KEY'],
      workspace: ['WS_SECRET'],
    });
  });

  it('deletes malformed provenance and throws', () => {
    const badJson: NodeJS.ProcessEnv = {
      [PRIVATE_RELAUNCH_ENV_PROVENANCE]: '{not-json',
    };
    expect(() => applyInheritedEnvProvenanceFromEnv(badJson)).toThrow();
    expect(badJson[PRIVATE_RELAUNCH_ENV_PROVENANCE]).toBeUndefined();

    const badSchema: NodeJS.ProcessEnv = {
      [PRIVATE_RELAUNCH_ENV_PROVENANCE]: JSON.stringify({
        dotEnv: ['OK'],
        settingsEnv: [],
        workspace: [123],
      }),
    };
    expect(() => applyInheritedEnvProvenanceFromEnv(badSchema)).toThrow(
      'Invalid inherited environment provenance.',
    );
    expect(badSchema[PRIVATE_RELAUNCH_ENV_PROVENANCE]).toBeUndefined();
  });
});
