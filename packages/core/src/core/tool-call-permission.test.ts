/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config } from '../config/config.js';
import type { AutoModeDenialState } from '../permissions/denialTracking.js';
import {
  content,
  fnCall,
  fnResponse,
  userText,
} from '../test-utils/model-fixtures.js';
import { ToolNames } from '../tools/tool-names.js';
import type { AnyToolInvocation } from '../tools/tools.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { AutoApprovalReview } from '../permissions/auto-approval.js';
import { LlmClient } from './client.js';
import { LlmChat } from './llm-chat.js';
import type { PermissionFlowResult } from './permissionFlow.js';
import {
  checkHostInputApproval,
  evaluateToolCallInAutoMode,
} from './tool-call-permission.js';

const runSideQueryMock = vi.hoisted(() => vi.fn());

vi.mock('../utils/sideQuery.js', () => ({
  runSideQuery: (...args: unknown[]) => runSideQueryMock(...args),
}));

function makeToolExchangePairs(count: number): Content[] {
  const entries: Content[] = [];
  for (let i = 0; i < count; i++) {
    const id = `step-${i}`;
    entries.push(
      content('model', fnCall('read_file', { file_path: `${id}.ts` }, id)),
      content('user', fnResponse('read_file', { output: `output-${id}` }, id)),
    );
  }
  return entries;
}

function makeMockConfig(overrides: { llmClient?: unknown } = {}): Config {
  const cwd = '/repo';
  let denialState: AutoModeDenialState = {
    consecutiveBlock: 0,
    consecutiveUnavailable: 0,
    totalBlock: 0,
    totalUnavailable: 0,
  };
  return {
    getCwd: () => cwd,
    getFastModel: () => 'qwen-turbo-test',
    getModel: () => 'qwen-max-test',
    getAutoModeSettings: () => ({}),
    getToolRegistry: () =>
      ({
        getTool: () => undefined,
      }) as unknown as ToolRegistry,
    getAutoModeDenialState: () => denialState,
    setAutoModeDenialState: (next: AutoModeDenialState) => {
      denialState = next;
    },
    getWorkspaceContext: () => ({
      isPathWithinWorkspace: (target: string) => target.startsWith(cwd),
      getDirectories: () => [cwd],
    }),
    getLlmClient: () => overrides.llmClient,
    getContentGenerator: () => ({}),
  } as unknown as Config;
}

beforeEach(() => {
  runSideQueryMock.mockReset();
  runSideQueryMock.mockResolvedValue({ shouldBlock: false });
});

describe('evaluateToolCallInAutoMode intent plumbing', () => {
  it('forwards out-of-window user intent into the real classifier contents', async () => {
    const initialAuthorization =
      'Explicitly authorized: edit .github/workflows/ci.yml to update the pnpm cache key.';
    const history: Content[] = [
      userText(initialAuthorization),
      ...makeToolExchangePairs(21),
    ];
    const baseConfig = makeMockConfig();
    const chat = new LlmChat(baseConfig, {}, history);
    const client = new LlmClient(baseConfig);
    (client as unknown as { chat: unknown }).chat = chat;
    const config = makeMockConfig({ llmClient: client });
    const toolParams = {
      file_path: '/repo/.github/workflows/ci.yml',
      old_string: 'cache-key: v1',
      new_string: 'cache-key: v2',
    };
    const flow = {
      pmCtx: {
        toolName: ToolNames.EDIT,
        filePath: toolParams.file_path,
      },
      pmForcedAsk: false,
    } as PermissionFlowResult;
    const invocation = {
      params: toolParams,
    } as unknown as AnyToolInvocation;

    await evaluateToolCallInAutoMode(
      config,
      invocation,
      flow,
      new AbortController().signal,
      undefined,
    );

    expect(runSideQueryMock).toHaveBeenCalledTimes(1);
    const contents = runSideQueryMock.mock.calls[0]?.[1]?.contents as
      | Content[]
      | undefined;
    const firstText = contents?.[0]?.parts?.[0]?.text ?? '';
    expect(firstText).toContain(
      'Earlier user messages from before the recent transcript window',
    );
    expect(firstText).toContain(initialAuthorization);
  });
});

const flow = {
  defaultPermission: 'ask',
  finalPermission: 'ask',
  pmForcedAsk: false,
  requiresUserInteraction: false,
  needsRuleOrHook: false,
  pmCtx: { toolName: ToolNames.SHELL },
} as PermissionFlowResult;

function setup(revision: () => number) {
  let denialState = {
    consecutiveBlock: 0,
    consecutiveUnavailable: 0,
    totalBlock: 0,
    totalUnavailable: 0,
  };
  const config = {
    getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.AUTO),
    getApprovalModeRevision: vi.fn(revision),
    getAutoModeDenialState: vi.fn(() => denialState),
    setAutoModeDenialState: vi.fn((next: typeof denialState) => {
      denialState = next;
    }),
  } as unknown as Config;
  const invocation = {
    params: { command: 'npm test' },
    getConfirmationDetails: vi.fn().mockResolvedValue(undefined),
  } as unknown as AnyToolInvocation;
  return { config, invocation };
}

describe('checkHostInputApproval AUTO review lifecycle', () => {
  it('finishes the review with the applied AUTO outcome', async () => {
    const { config, invocation } = setup(() => 0);
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({ flow }),
      evaluateAuto: async () => ({
        decision: { via: 'fast-path:shell' },
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(result).toEqual({ kind: 'allowed', details: undefined });
    expect(trace.finish).toHaveBeenCalledWith(
      { via: 'fast-path:shell' },
      { kind: 'approved' },
    );
    expect(trace.cancel).not.toHaveBeenCalled();
  });

  it('cancels the review when the approval mode revision changes', async () => {
    const { config, invocation } = setup(() => 0);
    const getRevision = vi
      .spyOn(config, 'getApprovalModeRevision')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1);
    const trace = { finish: vi.fn(), cancel: vi.fn() };
    const result = await checkHostInputApproval({
      config,
      toolName: ToolNames.SHELL,
      invocation,
      signal: new AbortController().signal,
      hasExplicitAsk: false,
      checkPermission: async () => ({ flow }),
      evaluateAuto: async () => ({
        decision: { via: 'fast-path:shell' },
        review: trace as unknown as AutoApprovalReview,
        actionFingerprint: 'fingerprint',
      }),
    });

    expect(getRevision).toHaveBeenCalled();
    expect(result).toEqual({
      kind: 'denied',
      message: 'Approval mode changed before confirmation. Please retry.',
    });
    expect(trace.cancel).toHaveBeenCalledOnce();
    expect(trace.finish).not.toHaveBeenCalled();
  });
});
