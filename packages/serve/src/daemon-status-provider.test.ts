/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-host integration tests for the `DaemonStatusProvider` seam
 * introduced in #4175 PR 22b/2. Rewritten to exercise the
 * `DaemonWorkspaceService` facade (which now owns env + preflight
 * status) rather than the removed bridge methods. The tests verify
 * that `createDaemonStatusProvider()` cells flow correctly through
 * the workspace service layer — the daemon-host-specific cells that
 * scan `$PATH` for git/npm/rg and read `process.env`.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import * as ripgrep from '@qwen-code/qwen-code-core/utils/ripgrepUtils.js';
import * as runtimeInfo from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import type { DaemonLogger } from './daemon-logger.js';
import { createDaemonStatusProvider } from './daemon-status-provider.js';
import { createDaemonWorkspaceService } from './workspace-service/index.js';
import type {
  DaemonWorkspaceServiceDeps,
  WorkspaceRequestContext,
} from './workspace-service/types.js';
import { WS_A } from '@qwen-code/acp-bridge/internal/testUtils';

/**
 * Minimal request context for status queries.
 */
const CTX: WorkspaceRequestContext = {
  route: 'GET /workspace/status',
  workspaceCwd: WS_A,
};

/**
 * Build a workspace service wired to the real `createDaemonStatusProvider()`
 * with a configurable `queryWorkspaceStatus` and `isChannelLive` for
 * controlling the ACP simulation layer.
 */
function makeWorkspaceServiceWithProvider(
  opts: {
    daemonLog?: Pick<DaemonLogger, 'error'>;
    isChannelLive?: () => boolean;
    queryWorkspaceStatus?: DaemonWorkspaceServiceDeps['queryWorkspaceStatus'];
  } = {},
) {
  const statusProvider = createDaemonStatusProvider({
    daemonLog: opts.daemonLog,
  });
  const noopQueryWorkspaceStatus: DaemonWorkspaceServiceDeps['queryWorkspaceStatus'] =
    async (_method, idle) => idle();

  return createDaemonWorkspaceService({
    boundWorkspace: WS_A,
    isWorkspaceTrusted: () => true,
    contextFilename: 'QWEN.md',
    statusProvider,
    isChannelLive: opts.isChannelLive ?? (() => false),
    persistDisabledTools: async () => {},
    persistDisabledSkills: async () => ({ changed: false, disabled: [] }),
    persistDisabledSkillsBatch: async () => ({
      outcomes: [],
      settingsChanges: [],
    }),
    queryWorkspaceStatus: opts.queryWorkspaceStatus ?? noopQueryWorkspaceStatus,
    invokeWorkspaceCommand: async () => {
      throw new Error('not wired');
    },
    publishWorkspaceEvent: () => {},
  });
}

describe('ACP CLI entry preflight', () => {
  async function checkEntry(entry: string) {
    const provider = createDaemonStatusProvider({
      env: { QWEN_CLI_ENTRY: entry },
    });
    const cells = await provider.getDaemonPreflightCells(import.meta.dirname);
    return cells.find((cell) => cell.kind === 'cli_entry');
  }

  it('flags missing scripts and directories without hiding the selected override', async () => {
    for (const path of [
      join(import.meta.dirname, 'missing-cli.js'),
      import.meta.dirname,
    ]) {
      expect(await checkEntry(path)).toMatchObject({
        status: 'error',
        errorKind: 'missing_binary',
        hint: expect.stringContaining('Unset QWEN_CLI_ENTRY'),
        detail: { path, source: 'QWEN_CLI_ENTRY' },
      });
    }
  });

  it('reports a permission failure without suggesting a missing binary', async () => {
    const error = Object.assign(new Error('Permission denied'), {
      code: 'EACCES',
    });
    const stat = vi.spyOn(fs, 'stat').mockRejectedValueOnce(error);
    try {
      const entry = await checkEntry(import.meta.filename);
      expect(entry).toMatchObject({
        status: 'error',
        errorKind: 'missing_file',
        error: error.message,
        detail: { path: import.meta.filename, source: 'QWEN_CLI_ENTRY' },
      });
      expect(entry).not.toHaveProperty('hint');
    } finally {
      stat.mockRestore();
    }
  });

  it('resolves a relative override from the ACP workspace', async () => {
    expect(await checkEntry('daemon-status-provider.test.ts')).toMatchObject({
      status: 'ok',
      detail: { path: import.meta.filename, source: 'QWEN_CLI_ENTRY' },
    });
  });

  it('checks the executable instead of the script in a compiled build', async () => {
    const compiled = vi
      .spyOn(runtimeInfo, 'isCompiledBun')
      .mockReturnValue(true);
    try {
      expect(await checkEntry('missing-cli.js')).toMatchObject({
        status: 'ok',
        detail: { path: process.execPath, source: 'process.execPath' },
      });
    } finally {
      compiled.mockRestore();
    }
  });
});

describe('DaemonWorkspaceService — daemon-host status provider integration', () => {
  it('answers /workspace/env from process state without consulting ACP, idle or live', async () => {
    let queryCount = 0;
    const service = makeWorkspaceServiceWithProvider({
      isChannelLive: () => false,
      queryWorkspaceStatus: async (_method, idle) => {
        queryCount++;
        return idle();
      },
    });

    // Idle path — daemon answers env from `process.*`; no ACP query.
    const idle = await service.getWorkspaceEnvStatus(CTX);
    expect(idle).toMatchObject({
      v: 1,
      workspaceCwd: WS_A,
      initialized: true,
      acpChannelLive: false,
    });
    expect(idle.cells.length).toBeGreaterThan(0);
    // Env status is purely daemon-local — queryWorkspaceStatus must NOT be called.
    expect(queryCount).toBe(0);

    // Live path — workspace service still answers locally; no ACP round-trip.
    const liveService = makeWorkspaceServiceWithProvider({
      isChannelLive: () => true,
      queryWorkspaceStatus: async (_method, idle) => {
        queryCount++;
        return idle();
      },
    });
    queryCount = 0;
    const live = await liveService.getWorkspaceEnvStatus(CTX);
    expect(live.acpChannelLive).toBe(true);
    expect(live.cells.length).toBeGreaterThan(0);
    // Still no ACP query — env is always daemon-local.
    expect(queryCount).toBe(0);
  });

  it('logs a changed probe error and a recurrence after recovery independently per provider', async () => {
    const daemonLog = { error: vi.fn() };
    const first = createDaemonStatusProvider({ daemonLog });
    const second = createDaemonStatusProvider({ daemonLog });
    const denied = Object.assign(new Error('rg failed'), { code: 'EACCES' });
    const missing = Object.assign(new Error('rg failed'), { code: 'ENOENT' });
    const probe = vi
      .spyOn(ripgrep, 'canUseRipgrep')
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(missing)
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(missing);
    try {
      await first.getDaemonPreflightCells(WS_A);
      await first.getDaemonPreflightCells(WS_A);
      await second.getDaemonPreflightCells(WS_A);
      await first.getDaemonPreflightCells(WS_A);
      await first.getDaemonPreflightCells(WS_A);
      expect(daemonLog.error.mock.calls.map(([, error]) => error.code)).toEqual(
        ['EACCES', 'ENOENT', 'ENOENT', 'ENOENT'],
      );
    } finally {
      probe.mockRestore();
    }
  });

  it.each([true, false])(
    'keeps ripgrep diagnostics out of preflight and logs them when available (logger: %s)',
    async (hasLog) => {
      const daemonLog = { error: vi.fn() };
      const error = Object.assign(
        new Error('Command failed: /private/bin/rg\nprobe stderr'),
        { code: 'EACCES' },
      );
      const probe = vi
        .spyOn(ripgrep, 'canUseRipgrep')
        .mockRejectedValueOnce(error);
      try {
        const status = await makeWorkspaceServiceWithProvider(
          hasLog ? { daemonLog } : {},
        ).getWorkspacePreflightStatus(CTX);
        expect(probe).toHaveBeenCalledWith(true);
        if (hasLog) {
          expect(daemonLog.error).toHaveBeenCalledExactlyOnceWith(
            'Ripgrep availability check failed',
            error,
          );
        }
        expect(status.cells.find((cell) => cell.kind === 'ripgrep')).toEqual({
          kind: 'ripgrep',
          status: 'error',
          errorKind: 'missing_file',
          locality: 'daemon',
          error: 'Ripgrep could not run.',
          hint: hasLog
            ? 'Install a working rg on PATH for faster searches. See the daemon log for details.'
            : 'Install a working rg on PATH for faster searches.',
        });
        expect(JSON.stringify(status)).not.toContain('probe stderr');
      } finally {
        probe.mockRestore();
      }
    },
  );

  it('returns daemon preflight cells with not_started ACP cells when idle', async () => {
    const service = makeWorkspaceServiceWithProvider({
      isChannelLive: () => false,
    });

    const status = await service.getWorkspacePreflightStatus(CTX);
    expect(status).toMatchObject({
      v: 1,
      workspaceCwd: WS_A,
      initialized: true,
      acpChannelLive: false,
    });

    // Daemon-level cells are always populated.
    const daemonKinds = status.cells
      .filter((c) => c.locality === 'daemon')
      .map((c) => c.kind);
    expect(daemonKinds).toEqual(
      expect.arrayContaining([
        'node_version',
        'cli_entry',
        'workspace_dir',
        'ripgrep',
        'git',
        'npm',
      ]),
    );

    // ACP cells fall back to `not_started` placeholders without spawning.
    const acpCells = status.cells.filter((c) => c.locality === 'acp');
    expect(acpCells.map((c) => c.kind)).toEqual([
      'auth',
      'mcp_discovery',
      'skills',
      'providers',
      'tool_registry',
      'egress',
    ]);
    for (const cell of acpCells) {
      expect(cell.status).toBe('not_started');
    }
  });

  it('merges daemon cells with live ACP-side preflight cells when a channel is up', async () => {
    const acpCells = [
      { kind: 'auth', status: 'ok', locality: 'acp' },
      { kind: 'mcp_discovery', status: 'ok', locality: 'acp' },
      { kind: 'skills', status: 'ok', locality: 'acp' },
      { kind: 'providers', status: 'ok', locality: 'acp' },
      { kind: 'tool_registry', status: 'ok', locality: 'acp' },
      { kind: 'egress', status: 'not_started', locality: 'acp' },
    ];
    const service = makeWorkspaceServiceWithProvider({
      isChannelLive: () => true,
      queryWorkspaceStatus: (async (method: string, idle: () => unknown) => {
        if (method === 'qwen/status/workspace/preflight') {
          return { cells: acpCells };
        }
        return idle();
      }) as DaemonWorkspaceServiceDeps['queryWorkspaceStatus'],
    });

    const status = await service.getWorkspacePreflightStatus(CTX);
    expect(status.acpChannelLive).toBe(true);
    // Daemon cells precede ACP cells in the merged response.
    const daemonKinds = status.cells
      .filter((c) => c.locality === 'daemon')
      .map((c) => c.kind);
    expect(daemonKinds).toEqual(
      expect.arrayContaining([
        'node_version',
        'cli_entry',
        'workspace_dir',
        'ripgrep',
        'git',
        'npm',
      ]),
    );
    const liveAcpCells = status.cells.filter((c) => c.locality === 'acp');
    expect(liveAcpCells.map((c) => [c.kind, c.status])).toEqual([
      ['auth', 'ok'],
      ['mcp_discovery', 'ok'],
      ['skills', 'ok'],
      ['providers', 'ok'],
      ['tool_registry', 'ok'],
      ['egress', 'not_started'],
    ]);
    expect(status.errors).toBeUndefined();
  });

  it('falls back to idle ACP cells + envelope error when queryWorkspaceStatus throws mid-preflight', async () => {
    const service = makeWorkspaceServiceWithProvider({
      isChannelLive: () => true,
      queryWorkspaceStatus: async () => {
        throw new Error('agent channel closed mid-request');
      },
    });

    const status = await service.getWorkspacePreflightStatus(CTX);
    // Daemon cells must still render — that's the route's resilience contract.
    const daemonKinds = status.cells
      .filter((c) => c.locality === 'daemon')
      .map((c) => c.kind);
    expect(daemonKinds.length).toBeGreaterThan(0);
    // ACP cells fall back to `not_started` placeholders since the query rejected.
    const acpCells = status.cells.filter((c) => c.locality === 'acp');
    expect(acpCells.length).toBe(6);
    for (const cell of acpCells) {
      expect(cell.status).toBe('not_started');
    }
    // The envelope's `errors` array carries the failure description.
    expect(status.errors).toBeDefined();
    expect(status.errors![0]).toMatchObject({
      kind: 'preflight',
      status: 'error',
    });
    expect(status.errors![0]!.error).toBeTruthy();
  });
});
