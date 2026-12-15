/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { applyWorkspaceMcpProvenance } from './run-qwen-serve-mcp-provenance.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/config/shared-env-keys.js';

function workspaceMarks(env: NodeJS.ProcessEnv): string[] {
  const raw = env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
  expect(typeof raw).toBe('string');
  return [...(JSON.parse(raw!) as { workspace: string[] }).workspace].sort();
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
