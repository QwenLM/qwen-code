/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';

const runSideQueryMock = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/qwen-code-core/utils/sideQuery.js', () => ({
  runSideQuery: (...args: unknown[]) => runSideQueryMock(...args),
}));

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { AutoApprovalReview } from '@qwen-code/qwen-code-core/permissions/auto-approval.js';
import type { AutoModeDenialState } from '@qwen-code/qwen-code-core/permissions/denialTracking.js';
import { EARLIER_USER_INTENT_HEADER_PREFIX } from '@qwen-code/qwen-code-core/permissions/classifier-transcript.js';
import { LlmClient } from '@qwen-code/qwen-code-core/core/client.js';
import { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import type { PermissionFlowResult } from '@qwen-code/qwen-code-core/core/permissionFlow.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolErrorType } from '@qwen-code/qwen-code-core/tools/tool-error.js';
import type { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { classifySessionAutoMode } from './session-auto-approval.js';

function userText(text: string): Content {
  return { role: 'user', parts: [{ text }] };
}

function makeToolExchangePairs(count: number): Content[] {
  const entries: Content[] = [];
  for (let i = 0; i < count; i++) {
    const id = `call-${i}`;
    entries.push(
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id,
              name: ToolNames.READ_FILE,
              args: { file_path: `/repo/file-${i}.ts` },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id,
              name: ToolNames.READ_FILE,
              response: { output: `output-${i}` },
            },
          },
        ],
      },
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

it('reports an execution denial when the plan revision changes during review', async () => {
  const config = makeMockConfig();
  let revision = 1;
  config.getApprovalModeRevision = () => revision;
  const toolName = ToolNames.READ_FILE;
  const result = await classifySessionAutoMode({
    config,
    policyToolName: toolName,
    params: {},
    flow: {
      planAutoReview: { revision, readOnlyMcp: false },
      pmCtx: { toolName },
      pmForcedAsk: true,
      defaultPermission: 'ask',
      finalPermission: 'ask',
      requiresUserInteraction: false,
    },
    abortSignal: new AbortController().signal,
    toolName,
    isPlanShellCall: false,
    createReview: () => new AutoApprovalReview(() => {}),
    wrapAutoReview: async (run) => {
      const decision = await run();
      revision++;
      return decision;
    },
    cancelBeforeExecution: () => undefined,
    validatePlanShellContext: vi.fn(),
    earlyErrorResponse: async (_error, _name, details) => details,
    firePermissionDenied: vi.fn(),
  });
  expect(result).toEqual({
    response: {
      status: 'error',
      executionStatus: 'not_started',
      errorType: ToolErrorType.EXECUTION_DENIED,
    },
  });
});

describe('ACP classifySessionAutoMode intent forwarding', () => {
  it('forwards earlierUserIntent through the classifier context spread', async () => {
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

    await classifySessionAutoMode({
      config,
      policyToolName: ToolNames.EDIT,
      params: toolParams,
      flow,
      abortSignal: new AbortController().signal,
      toolName: ToolNames.EDIT,
      isPlanShellCall: false,
      createReview: () => new AutoApprovalReview(() => {}),
      wrapAutoReview: async (fn) => fn(),
      cancelBeforeExecution: async () => undefined,
      validatePlanShellContext: async () => undefined,
      earlyErrorResponse: async () => ({ ok: true }),
      firePermissionDenied: async (_decision, outcome) => outcome,
    });

    expect(runSideQueryMock).toHaveBeenCalledTimes(1);
    const contents = runSideQueryMock.mock.calls[0]?.[1]?.contents as
      | Content[]
      | undefined;
    const firstText = contents?.[0]?.parts?.[0]?.text ?? '';
    expect(firstText.startsWith(EARLIER_USER_INTENT_HEADER_PREFIX)).toBe(true);
    expect(firstText).toContain(initialAuthorization);
  });
});
