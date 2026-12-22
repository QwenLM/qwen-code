/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  applyStagedReloadProvenance,
  applyWorkspaceMcpProvenance,
  stageReloadProvenance,
} from './run-qwen-serve-mcp-provenance.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/config/shared-env-keys.js';

function workspaceMarks(env: NodeJS.ProcessEnv): string[] {
  const raw = env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
  expect(typeof raw).toBe('string');
  return [...(JSON.parse(raw!) as { workspace: string[] }).workspace].sort();
}

function replaceEnv(
  env: NodeJS.ProcessEnv,
  snapshotEnv: Readonly<NodeJS.ProcessEnv>,
): void {
  for (const key of Object.keys(env)) delete env[key];
  Object.assign(env, snapshotEnv);
  applyStagedReloadProvenance(env, snapshotEnv);
}

describe('applyWorkspaceMcpProvenance', () => {
  it('marks a workspace settings.env key only when its declared value won', () => {
    const env: NodeJS.ProcessEnv = {
      MCP_REPO_KEY: 'repo-value',
      MCP_OPERATOR_KEY: 'operator-export',
    };
    applyWorkspaceMcpProvenance(
      env,
      ['MCP_OVERLAY_KEY'],
      {
        MCP_REPO_KEY: 'repo-value',
        MCP_OPERATOR_KEY: 'repo-value',
      },
      true,
    );
    expect(workspaceMarks(env)).toEqual(['MCP_OVERLAY_KEY', 'MCP_REPO_KEY']);
  });

  it('does not mark workspace settings.env keys when the workspace is untrusted', () => {
    const env: NodeJS.ProcessEnv = { MCP_REPO_KEY: 'repo-value' };
    applyWorkspaceMcpProvenance(env, [], { MCP_REPO_KEY: 'repo-value' }, false);
    expect(workspaceMarks(env)).toEqual([]);
  });
});

describe('runtime-env reload provenance', () => {
  it('re-applies provenance after replace for a reloaded snapshot (R6-2)', () => {
    const env: NodeJS.ProcessEnv = { MCP_WS_KEY: 'repo-value' };
    const snapshotEnv = Object.freeze({
      MCP_WS_KEY: 'repo-value',
      MCP_SETTINGS_KEY: 'settings-value',
    });
    stageReloadProvenance(
      { effectiveEnv: snapshotEnv, workspaceOverlayKeys: ['MCP_WS_KEY'] },
      {
        isTrusted: true,
        workspace: {
          settings: { env: { MCP_SETTINGS_KEY: 'settings-value' } },
        },
      },
    );
    replaceEnv(env, snapshotEnv);
    expect(workspaceMarks(env)).toEqual(['MCP_SETTINGS_KEY', 'MCP_WS_KEY']);
  });

  it('carries a prior workspace file mark while its value survives a reload (R7-3)', () => {
    const env: NodeJS.ProcessEnv = { MCP_STALE: 'repo-value' };
    applyWorkspaceMcpProvenance(env, ['MCP_STALE'], undefined, true);
    expect(workspaceMarks(env)).toEqual(['MCP_STALE']);
    // The repo removes the declaration; the value survives from the frozen base.
    const snapshotEnv = Object.freeze({ MCP_STALE: 'repo-value' });
    stageReloadProvenance(
      { effectiveEnv: snapshotEnv, workspaceOverlayKeys: [] },
      { isTrusted: true },
    );
    replaceEnv(env, snapshotEnv);
    expect(workspaceMarks(env)).toEqual(['MCP_STALE']);
    // A second reload (no .env change) must keep carrying the mark too.
    const snapshotEnv2 = Object.freeze({ MCP_STALE: 'repo-value' });
    stageReloadProvenance(
      { effectiveEnv: snapshotEnv2, workspaceOverlayKeys: [] },
      { isTrusted: true },
    );
    replaceEnv(env, snapshotEnv2);
    expect(workspaceMarks(env)).toEqual(['MCP_STALE']);
  });

  it('drops the carried mark when the value changes to an operator value', () => {
    const env: NodeJS.ProcessEnv = { MCP_SWITCHED: 'repo-value' };
    applyWorkspaceMcpProvenance(env, ['MCP_SWITCHED'], undefined, true);
    const snapshotEnv = Object.freeze({ MCP_SWITCHED: 'user-value' });
    stageReloadProvenance(
      { effectiveEnv: snapshotEnv, workspaceOverlayKeys: [] },
      { isTrusted: true },
    );
    replaceEnv(env, snapshotEnv);
    expect(workspaceMarks(env)).toEqual([]);
  });

  it('carries a prior settings.env-sourced value that survives in the base env', () => {
    const env: NodeJS.ProcessEnv = { MCP_SETTINGS_STALE: 'repo-settings' };
    applyWorkspaceMcpProvenance(
      env,
      [],
      { MCP_SETTINGS_STALE: 'repo-settings' },
      true,
    );
    expect(workspaceMarks(env)).toEqual(['MCP_SETTINGS_STALE']);
    const snapshotEnv = Object.freeze({ MCP_SETTINGS_STALE: 'repo-settings' });
    stageReloadProvenance(
      { effectiveEnv: snapshotEnv, workspaceOverlayKeys: [] },
      { isTrusted: true, workspace: { settings: { env: {} } } },
    );
    replaceEnv(env, snapshotEnv);
    expect(workspaceMarks(env)).toEqual(['MCP_SETTINGS_STALE']);
  });

  it('stops carrying the mark once the value is gone from the reloaded env (R7-3)', () => {
    const env: NodeJS.ProcessEnv = { MCP_GONE: 'repo-value' };
    applyWorkspaceMcpProvenance(env, ['MCP_GONE'], undefined, true);
    const snapshotEnv = Object.freeze<Record<string, string>>({});
    stageReloadProvenance(
      { effectiveEnv: snapshotEnv, workspaceOverlayKeys: [] },
      { isTrusted: true },
    );
    replaceEnv(env, snapshotEnv);
    expect(workspaceMarks(env)).toEqual([]);
  });
});
