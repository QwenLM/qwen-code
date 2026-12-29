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
import { bindRuntimeEffectiveEnvironment } from './run-qwen-serve-mcp-provenance.js';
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
      const { effectiveEnv: target } = bindRuntimeEffectiveEnvironment(
        snapshot,
        root,
        undefined,
      );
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
    expect(runtime.baseSnapshot.effectiveEnv).toMatchObject({
      WORKSPACE_BASE: 'repo',
      OPERATOR_BASE: 'operator',
    });
    expect(workspaceMarks(runtime.baseSnapshot.effectiveEnv)).toEqual([
      'WORKSPACE_BASE',
    ]);

    const declarations: Array<Record<string, string>> = [
      { WORKSPACE_NEW: 'new' },
      {},
    ];
    const snapshots = declarations.map((workspaceSettingsEnv) =>
      runtime.buildExcludedRuntimeEnvironment(
        environment,
        { merged: { env: workspaceSettingsEnv }, workspaceSettingsEnv },
        root,
        true,
      ),
    );
    const { effectiveEnv: target, replace } = bindRuntimeEffectiveEnvironment(
      snapshots[0]!,
      root,
      root,
    );
    for (const [index, snapshot] of snapshots.entries()) {
      replace(snapshot);
      const workspaceSettingsEnv = declarations[index]!;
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
    const first = runtime.buildExcludedRuntimeEnvironment(
      environment,
      { merged: { env }, workspaceSettingsEnv: env },
      root,
      true,
    );
    const { effectiveEnv: target, replace } = bindRuntimeEffectiveEnvironment(
      first,
      root,
      undefined,
    );
    expect(workspaceMarks(target)).toEqual(['MOD_DIALECT']);

    const next = runtime.buildExcludedRuntimeEnvironment(
      environment,
      { merged: { env }, workspaceSettingsEnv: {} },
      root,
      false,
    );
    replace(next);
    expect(target['MOD_DIALECT']).toBe('same-value');
    expect(workspaceMarks(target)).toEqual([]);
  });

  it.each(['workspace', 'operator', 'unset'])(
    'keeps the value and source of the initial %s memory path through reload',
    (source) => {
      const key = 'QWEN_CODE_MEMORY_BASE_DIR';
      const pinned = source === 'unset' ? undefined : root;
      const initialMarks = source === 'workspace' ? [key] : [];
      const { effectiveEnv: target, replace } = bindRuntimeEffectiveEnvironment(
        { effectiveEnv: { [key]: pinned }, workspaceOverlayKeys: initialMarks },
        root,
        pinned,
      );
      const changed = {
        effectiveEnv: { [key]: 'new-path' },
        workspaceOverlayKeys: [key],
      };
      for (const snapshot of [
        changed,
        { effectiveEnv: {}, workspaceOverlayKeys: [] },
      ]) {
        replace(snapshot);
        expect(target[key]).toBe(pinned);
        expect(workspaceMarks(target)).toEqual(initialMarks);
      }
    },
  );
});
