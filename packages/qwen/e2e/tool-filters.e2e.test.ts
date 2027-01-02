/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply, toolNames } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { SHELL_SCRIPT, runQwen, shellRan } from './helpers/run-qwen.js';

// The 0.28 flag names stay; tool names are the new ones (Bash, Read, ...).
// 0.28 tool names are rejected, see rejected.e2e.test.ts.
describe('0.28 tool filter flags', () => {
  it('[H-ARG-exclude-tools][H-PERM-tool-filters] --exclude-tools Bash removes the shell', async () => {
    const r = await runQwen({
      args: ['--exclude-tools', 'Bash', '-p', 'say hi'],
      model: [reply('hi')],
    });
    expect(r.exitCode, 'exit code').toBe(0);
    expect(r.model.requests[0]).toBeDefined();
    expect(toolNames(r.model.requests[0]!)).not.toContain('Bash');
  });

  // The kernel declares mcp_list / mcp_get / mcp_call under lazy MCP loading
  // even with no MCP server, and --tools only restricts built-in tools.
  pending(
    '[H-ARG-core-tools][H-PERM-tool-filters] --core-tools Read offers only that tool',
    [/to deeply equal \[ 'Read' \]/, /mcp_call/],
    async () => {
      const r = await runQwen({
        args: ['--core-tools', 'Read', '-p', 'say hi'],
        model: [reply('hi')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      expect(toolNames(r.model.requests[0]!)).toEqual(['Read']);
    },
  );

  it('[H-ARG-allowed-tools][H-PERM-tool-filters] --allowed-tools Bash runs the shell without asking', async () => {
    const r = await runQwen({
      args: ['--allowed-tools', 'Bash', '-p', 'go'],
      model: SHELL_SCRIPT,
    });
    expect(r.exitCode).toBe(0);
    expect(shellRan(r)).toBe(true);
  });

  it('preserves base tools when --core-tools contains specifier-qualified entries (#23692)', async () => {
    const r = await runQwen({
      args: ['--core-tools', 'Write,Bash(echo hi)', '-p', 'say hi'],
      model: [reply('hi')],
    });
    expect(r.exitCode, r.stderr).toBe(0);
    const names = toolNames(r.model.requests[0]!);
    expect(names).toContain('Write');
    expect(names).toContain('Bash');
    expect(names).not.toContain('Read');
    expect(names).not.toContain('Edit');
  });

  it('preserves base tools when settings.tools.core contains specifier-qualified entries (#23692)', async () => {
    const r = await runQwen({
      args: ['-p', 'say hi'],
      settings: { tools: { core: ['Write', 'Bash(echo hi)'] } },
      model: [reply('hi')],
    });
    expect(r.exitCode, r.stderr).toBe(0);
    const names = toolNames(r.model.requests[0]!);
    expect(names).toContain('Write');
    expect(names).toContain('Bash');
    expect(names).not.toContain('Read');
    expect(names).not.toContain('Edit');
  });
});
