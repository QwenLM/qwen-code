/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CallableTool } from '@google/genai';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import { evaluatePermissionFlow } from '../core/permissionFlow.js';
import {
  MCPServerStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';
import {
  DiscoveredMCPTool,
  type McpDirectClient,
  type McpToolAnnotations,
} from './mcp-tool.js';

const readHints = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};
const serverName = 'catalog';
function setup() {
  const server = { trust: true, includeTools: ['lookup'], scope: 'user' };
  const ensureTool = vi.fn();
  const config = {
    isTrustedFolder: () => true,
    getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.AUTO),
    getPlanExecutionMode: vi.fn().mockReturnValue(ApprovalMode.AUTO),
    getPermissionManager: vi.fn(),
    getToolInvocationGuard: vi.fn(),
    getMcpServers: () => ({ [serverName]: server }),
    getToolRegistry: () => ({ discoverToolsForServer: vi.fn(), ensureTool }),
    getMcpServerUnavailableReason: vi.fn(),
  };
  const tool = ({
    name = 'lookup',
    client,
    annotations = readHints,
    appUri,
  }: {
    name?: string;
    client?: McpDirectClient;
    annotations?: McpToolAnnotations;
    appUri?: string;
  } = {}) =>
    new DiscoveredMCPTool(
      { tool: vi.fn(), callTool: vi.fn() } as unknown as CallableTool,
      serverName,
      name,
      'Look up a table',
      { type: 'object', properties: {} },
      true,
      undefined,
      config as unknown as Config,
      client,
      undefined,
      undefined,
      annotations,
      false,
      undefined,
      appUri,
    );
  return { server, config, ensureTool, tool };
}

describe('Auto MCP read permission', () => {
  afterEach(() => removeMCPServerStatus(serverName));

  it.each([{ readOnlyHint: false }, { ...readHints, destructiveHint: true }])(
    'denies declared writes even with explicit allow only in Plan with Auto (%j)',
    async (annotations) => {
      const { tool, config } = setup();
      const mcp = tool({ annotations });
      const call = mcp.build({});
      expect(await call.getDefaultPermission()).toBe('allow');
      config.getApprovalMode.mockReturnValue(ApprovalMode.PLAN);
      for (const policy of [ApprovalMode.DEFAULT, ApprovalMode.YOLO]) {
        config.getPlanExecutionMode.mockReturnValue(policy);
        expect(await call.getDefaultPermission()).toBe('allow');
      }
      config.getPlanExecutionMode.mockReturnValue(ApprovalMode.AUTO);
      const untrusted = mcp.withTrust(false).build({});
      expect(await untrusted.getDefaultPermission()).toBe('deny');
      config.getPermissionManager.mockReturnValue({
        hasRelevantRules: () => true,
        evaluate: async () => 'allow',
        hasMatchingAllowRule: () => true,
      });
      const flow = await evaluatePermissionFlow(
        config as unknown as Config,
        call,
        mcp.name,
        {},
      );
      expect(flow.defaultPermission).toBe('deny');
      expect(flow.finalPermission).toBe('deny');
    },
  );

  it('separates Plan read eligibility from server trust and named Auto grants', async () => {
    const { tool, config } = setup();
    const untrusted = tool().withTrust(false).build({});
    expect(untrusted.isReadOnlyForPlan?.()).toBe(true);
    expect(await untrusted.getDefaultPermission()).toBe('ask');
    const unlisted = tool({ name: 'later-tool' }).build({});
    expect(unlisted.isReadOnlyForPlan?.()).toBe(true);
    expect(unlisted.requiresAutoReviewOnAllow?.()).toBe(true);
    expect(tool().buildForApp({}, vi.fn()).isReadOnlyForPlan?.()).toBe(false);
    config.getToolInvocationGuard.mockReturnValue(vi.fn());
    expect(unlisted.isReadOnlyForPlan?.()).toBe(false);
  });

  it('requires a named trusted tool and a consistent closed-world read contract', async () => {
    const { server, config, tool } = setup();
    const read = tool().build({});
    expect(await read.getDefaultPermission()).toBe('allow');
    expect(read.isReadOnlyForPlan?.()).toBe(true);
    expect(read.requiresAutoReviewOnAllow?.()).toBe(false);
    for (const overrides of [
      { appUri: 'ui://app' },
      { annotations: { readOnlyHint: true } },
      { annotations: { ...readHints, readOnlyHint: false } },
      { annotations: { ...readHints, destructiveHint: undefined } },
      { annotations: { ...readHints, openWorldHint: undefined } },
      { annotations: { ...readHints, destructiveHint: true } },
      { annotations: { ...readHints, openWorldHint: true } },
      { annotations: { ...readHints, idempotentHint: false } },
    ]) {
      const call = tool(overrides).build({});
      expect(call.isReadOnlyForPlan?.()).toBe(false);
      expect(call.requiresAutoReviewOnAllow?.()).toBe(true);
    }
    server.includeTools = ['*'];
    expect(read.requiresAutoReviewOnAllow?.()).toBe(true);
    server.includeTools = ['lookup'];
    for (const scope of ['project', 'workspace']) {
      server.scope = scope;
      expect(read.requiresAutoReviewOnAllow?.()).toBe(true);
    }
    server.scope = 'user';
    expect(read.requiresAutoReviewOnAllow?.()).toBe(false);
    config.getMcpServerUnavailableReason.mockReturnValue('offline');
    expect(read.requiresAutoReviewOnAllow?.()).toBe(true);
  });

  it.each([
    { mode: ApprovalMode.AUTO, named: true, read: true, replay: true },
    { mode: ApprovalMode.AUTO, named: true, read: false, replay: false },
    { mode: ApprovalMode.PLAN, named: false, read: true, replay: true },
    { mode: ApprovalMode.PLAN, named: false, read: false, replay: false },
    { mode: ApprovalMode.AUTO, named: false, read: false, replay: true },
  ])(
    'rechecks a $mode tool after reconnect (named: $named, read-only: $read)',
    async ({ mode, named, read, replay }) => {
      const { tool, ensureTool, config, server } = setup();
      config.getApprovalMode.mockReturnValue(mode);
      if (!named) server.includeTools = [];
      const callTool = vi
        .fn()
        .mockResolvedValue({ content: [{ type: 'text', text: 'OK' }] });
      ensureTool.mockResolvedValue(
        tool({
          client: { callTool },
          annotations: read ? readHints : { idempotentHint: true },
        }),
      );
      const call = tool({
        client: {
          callTool: vi
            .fn()
            .mockRejectedValueOnce(new Error('Connection closed')),
        },
      }).build({});
      expect(call.isReadOnlyForPlan?.()).toBe(true);
      expect(call.requiresAutoReviewOnAllow?.()).toBe(!named);
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const result = call.execute(new AbortController().signal);
      config.getApprovalMode.mockReturnValue(ApprovalMode.DEFAULT);
      if (replay) {
        await result;
        expect(callTool).toHaveBeenCalledTimes(1);
      } else {
        await expect(result).rejects.toThrow(
          'MCP tool execution may have completed before the connection failed',
        );
        expect(callTool).not.toHaveBeenCalled();
      }
      expect(ensureTool).toHaveBeenCalledOnce();
    },
  );
});
