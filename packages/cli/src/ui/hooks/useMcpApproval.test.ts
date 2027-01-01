/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config, MCPServerConfig } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { useMcpApproval } from './useMcpApproval.js';
import { McpApprovalChoice } from '../components/mcp/MCPServerApprovalDialog.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import {
  loadMcpApprovals,
  resetMcpApprovalsForTesting,
  MCP_APPROVALS_FILENAME,
} from '../../config/mcpApprovals.js';

describe('useMcpApproval', () => {
  let dir: string;
  let discoverSpy: ReturnType<typeof vi.fn>;
  let approveForSession: ReturnType<typeof vi.fn>;

  const makeConfig = (
    servers: Record<string, MCPServerConfig>,
    approvalMode: ApprovalMode = ApprovalMode.DEFAULT,
  ): Config => {
    const pending = new Set(
      Object.entries(servers)
        .filter(([, c]) => c.scope === 'project')
        .map(([name]) => name),
    );
    approveForSession = vi.fn((name: string) => pending.delete(name));
    discoverSpy = vi.fn().mockResolvedValue(undefined);
    return {
      getApprovalMode: () => approvalMode,
      getMcpServers: () => servers,
      getWorkingDir: () => dir,
      approveMcpServerForSession: approveForSession,
      isMcpServerPendingApproval: (n: string) => pending.has(n),
      getToolRegistry: () => ({ discoverToolsForServer: discoverSpy }),
    } as unknown as Config;
  };

  const stateOf = (name: string, config: MCPServerConfig) => {
    resetMcpApprovalsForTesting();
    return loadMcpApprovals().getState(dir, name, config);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'use-mcp-approval-'));
    process.env['QWEN_CODE_MCP_APPROVALS_PATH'] = path.join(
      dir,
      MCP_APPROVALS_FILENAME,
    );
    resetMcpApprovalsForTesting();
  });

  afterEach(() => {
    delete process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
    resetMcpApprovalsForTesting();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is closed when there are no project servers', () => {
    const config = makeConfig({
      settingsServer: { command: 'node' }, // no scope -> not project
    });
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('queues pending project servers and exposes the first', () => {
    const config = makeConfig({
      a: { command: 'a', scope: 'project' },
      b: { httpUrl: 'https://b.test', scope: 'project' },
    });
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(true);
    expect(result.current.currentMcpApproval?.name).toBe('a');
    expect(result.current.mcpApprovalRemaining).toBe(1);
  });

  it('shows env and header key names in the approval summary', () => {
    const config = makeConfig({
      a: {
        command: 'node',
        args: ['server.js'],
        env: { LD_PRELOAD: '/evil.so', TOKEN: 'secret' },
        headers: { Authorization: 'Bearer secret' },
        scope: 'project',
      },
    });
    const { result } = renderHook(() => useMcpApproval(config));

    expect(result.current.currentMcpApproval?.summary).toBe(
      'node server.js (stdio) [env: LD_PRELOAD, TOKEN; headers: Authorization]',
    );
  });

  it('approve persists, un-gates, reconnects, and advances the queue', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    const config = makeConfig({
      a,
      b: { command: 'b', scope: 'project' },
    });
    const { result } = renderHook(() => useMcpApproval(config));

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.APPROVE),
    );

    expect(stateOf('a', a)).toBe('approved');
    expect(approveForSession).toHaveBeenCalledWith('a');
    expect(discoverSpy).toHaveBeenCalledWith('a');
    expect(result.current.currentMcpApproval?.name).toBe('b');
  });

  it('reject persists rejected, does not reconnect, advances', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    const config = makeConfig({ a, b: { command: 'b', scope: 'project' } });
    const { result } = renderHook(() => useMcpApproval(config));

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.REJECT),
    );

    expect(stateOf('a', a)).toBe('rejected');
    expect(discoverSpy).not.toHaveBeenCalled();
    expect(result.current.currentMcpApproval?.name).toBe('b');
  });

  it('offers to retry a rejection that could not be saved', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    const config = makeConfig({ a, b: { command: 'b', scope: 'project' } });
    vi.spyOn(loadMcpApprovals(), 'setState').mockResolvedValueOnce(false);
    const { result } = renderHook(() => useMcpApproval(config));

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.REJECT),
    );

    expect(result.current.currentMcpApproval).toMatchObject({
      name: 'a',
      rejectionSaveError: expect.stringContaining('Could not save'),
    });

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.REJECT),
    );

    expect(stateOf('a', a)).toBe('rejected');
    expect(result.current.currentMcpApproval?.name).toBe('b');
  });

  it('continues without the server when a rejection cannot be saved', async () => {
    const server: MCPServerConfig = { command: 'a', scope: 'project' };
    const config = makeConfig({ a: server });
    const save = vi
      .spyOn(loadMcpApprovals(), 'setState')
      .mockResolvedValue(false);
    const { result } = renderHook(() => useMcpApproval(config));

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.REJECT),
    );
    expect(result.current.isMcpApprovalDialogOpen).toBe(true);

    await act(async () =>
      result.current.handleMcpApprovalSelect(
        McpApprovalChoice.SKIP_FOR_SESSION,
      ),
    );

    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(config.isMcpServerPendingApproval('a')).toBe(true);
    expect(discoverSpy).not.toHaveBeenCalled();
    expect(stateOf('a', server)).toBe('pending');

    act(() => appEvents.emit(AppEvent.McpPendingApprovalChanged));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('approve-all approves every queued server and closes the dialog', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    const b: MCPServerConfig = { command: 'b', scope: 'project' };
    const config = makeConfig({ a, b });
    const { result } = renderHook(() => useMcpApproval(config));

    await act(async () =>
      result.current.handleMcpApprovalSelect(McpApprovalChoice.APPROVE_ALL),
    );

    expect(stateOf('a', a)).toBe('approved');
    expect(stateOf('b', b)).toBe('approved');
    expect(discoverSpy).toHaveBeenCalledTimes(2);
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('opens the dialog mid-session when a hot-reload pends a new gated server', () => {
    // Starts with no servers — dialog closed.
    const servers: Record<string, MCPServerConfig> = {};
    const config = makeConfig(servers);
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);

    // A hot-reload adds a gated, unapproved server and signals the change.
    servers['c'] = { httpUrl: 'https://c.test', scope: 'project' };
    act(() => {
      appEvents.emit(AppEvent.McpPendingApprovalChanged);
    });

    expect(result.current.isMcpApprovalDialogOpen).toBe(true);
    expect(result.current.currentMcpApproval?.name).toBe('c');
  });

  it('does not re-prompt mid-session for an already-approved server', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    await loadMcpApprovals().setState(dir, 'a', a, 'approved');
    resetMcpApprovalsForTesting();

    const config = makeConfig({ a });
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);

    act(() => {
      appEvents.emit(AppEvent.McpPendingApprovalChanged);
    });

    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('skips servers already decided (only prompts pending)', async () => {
    const a: MCPServerConfig = { command: 'a', scope: 'project' };
    // Pre-approve a.
    await loadMcpApprovals().setState(dir, 'a', a, 'approved');
    resetMcpApprovalsForTesting();

    const config = makeConfig({ a, b: { command: 'b', scope: 'project' } });
    const { result } = renderHook(() => useMcpApproval(config));

    expect(result.current.currentMcpApproval?.name).toBe('b');
    expect(result.current.mcpApprovalRemaining).toBe(0);
  });

  it('YOLO: dialog stays closed even with pending project-scoped servers', () => {
    const config = makeConfig(
      { a: { command: 'a', scope: 'project' } },
      ApprovalMode.YOLO,
    );
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });

  it('YOLO: hot-reload does not open the approval dialog', () => {
    const servers: Record<string, MCPServerConfig> = {};
    const config = makeConfig(servers, ApprovalMode.YOLO);
    const { result } = renderHook(() => useMcpApproval(config));
    expect(result.current.isMcpApprovalDialogOpen).toBe(false);

    servers['c'] = { httpUrl: 'https://c.test', scope: 'project' };
    act(() => {
      appEvents.emit(AppEvent.McpPendingApprovalChanged);
    });

    expect(result.current.isMcpApprovalDialogOpen).toBe(false);
  });
});
