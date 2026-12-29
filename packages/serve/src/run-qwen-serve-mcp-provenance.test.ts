/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as environment from '@qwen-code/settings/config/environment.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/config/shared-env-keys.js';
import { replaceRuntimeEffectiveEnvironment } from './run-qwen-serve-mcp-provenance.js';
import { createRuntimeEnvironmentExclusions } from './runtime-env-exclusions.js';

function workspaceMarks(env: NodeJS.ProcessEnv): string[] {
  return (
    JSON.parse(env[PRIVATE_RELAUNCH_ENV_PROVENANCE]!) as {
      workspace: string[];
    }
  ).workspace.sort();
}

describe('workspace environment provenance passed to daemon children', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'qwen-env-provenance-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.stubEnv('QWEN_HOME', root);
    environment.resetEnvironmentTrackingForTesting();
  });

  afterEach(async () => {
    environment.resetEnvironmentTrackingForTesting();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it.each(['operator-value', 'same-value'])(
    'keeps a shell export of %s when workspace settings declare the key',
    (exported) => {
      const runtime = createRuntimeEnvironmentExclusions(
        Object.freeze({ MOD_DIALECT: exported }),
        {},
      );
      const workspaceSettingsEnv = {
        MOD_DIALECT: 'same-value',
        WORKSPACE_ONLY: 'repo',
      };
      const snapshot = runtime.buildExcludedRuntimeEnvironment(
        environment,
        { merged: { env: workspaceSettingsEnv }, workspaceSettingsEnv },
        root,
        true,
      );
      const target: NodeJS.ProcessEnv = {};
      replaceRuntimeEffectiveEnvironment(target, snapshot, root, undefined);
      expect(target['MOD_DIALECT']).toBe(exported);
      expect(target['WORKSPACE_ONLY']).toBe('repo');
      expect(workspaceMarks(target)).toEqual(['WORKSPACE_ONLY']);
    },
  );

  it('freezes the base environment attribution through repeated reloads', () => {
    environment.recordWorkspaceSourcedEnvKeys(['WORKSPACE_BASE']);
    const runtime = createRuntimeEnvironmentExclusions(
      Object.freeze({ WORKSPACE_BASE: 'repo', OPERATOR_BASE: 'operator' }),
      {},
    );
    environment.resetEnvironmentTrackingForTesting();
    environment.recordWorkspaceSourcedEnvKeys(['OPERATOR_BASE']);

    const target: NodeJS.ProcessEnv = {};
    const declarations: Array<Record<string, string>> = [
      { WORKSPACE_NEW: 'new' },
      {},
    ];
    for (const workspaceSettingsEnv of declarations) {
      const snapshot = runtime.buildExcludedRuntimeEnvironment(
        environment,
        { merged: { env: workspaceSettingsEnv }, workspaceSettingsEnv },
        root,
        true,
      );
      replaceRuntimeEffectiveEnvironment(target, snapshot, root, root);
      expect(target['WORKSPACE_BASE']).toBe('repo');
      expect(target['OPERATOR_BASE']).toBe('operator');
      expect(target['WORKSPACE_NEW']).toBe(
        workspaceSettingsEnv['WORKSPACE_NEW'],
      );
      expect(target['QWEN_CODE_MEMORY_BASE_DIR']).toBe(root);
      expect(workspaceMarks(target)).toEqual([
        'WORKSPACE_BASE',
        ...Object.keys(workspaceSettingsEnv),
      ]);
    }
  });

  it('replaces an old mark when the same value comes from operator settings on reload', () => {
    const runtime = createRuntimeEnvironmentExclusions({}, {});
    const env = { MOD_DIALECT: 'same-value' };
    const target: NodeJS.ProcessEnv = {};
    const first = runtime.buildExcludedRuntimeEnvironment(
      environment,
      { merged: { env }, workspaceSettingsEnv: env },
      root,
      true,
    );
    replaceRuntimeEffectiveEnvironment(target, first, root, undefined);
    expect(workspaceMarks(target)).toEqual(['MOD_DIALECT']);

    const next = runtime.buildExcludedRuntimeEnvironment(
      environment,
      { merged: { env }, workspaceSettingsEnv: {} },
      root,
      false,
    );
    replaceRuntimeEffectiveEnvironment(target, next, root, undefined);
    expect(target['MOD_DIALECT']).toBe('same-value');
    expect(workspaceMarks(target)).toEqual([]);
  });
});
