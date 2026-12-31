/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import {
  ApprovalMode,
  Config,
  type ConfigParameters,
} from '../config/config.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { isCodeModeToolCallAllowed } from './code-mode.js';
import { ToolErrorType } from './tool-error.js';
import { ToolNames } from './tool-names.js';

const sync = ToolNames.ASK_USER_QUESTION;
const ask = ToolNames.ASK_USER_QUESTION_ASYNC;
const wait = ToolNames.WAIT_FOR_USER_INPUT;
const question = {
  question: '使用哪种格式？',
  header: '导出格式',
  options: [
    { label: 'CSV', description: '纯文本表格', recommended: true },
    { label: 'JSON', description: '结构化数据' },
  ],
};
const params = { questions: [question] };

async function setup(
  overrides: Partial<ConfigParameters> = {},
  host = true,
  forSubAgent = false,
) {
  const config = new Config({
    cwd: '/tmp',
    targetDir: '/tmp',
    model: 'test',
    embeddingModel: 'test',
    debugMode: false,
    experimentalZedIntegration: true,
    useRipgrep: false,
    ...overrides,
  });
  if (host) config.setAsyncUserQuestionHostSupported(true);
  const permissions = new PermissionManager(config);
  permissions.initialize();
  vi.spyOn(config, 'getPermissionManager').mockReturnValue(permissions);
  const registry = await config.createToolRegistry(undefined, {
    skipDiscovery: true,
    forSubAgent,
  });
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  for (const name of [sync, ask, wait]) await registry.ensureTool(name);
  const names = () => registry.getFunctionDeclarations().map((t) => t.name);
  return { config, registry, permissions, names };
}

describe('asynchronous questions', () => {
  it.each<{
    host?: boolean;
    forSubAgent?: boolean;
    overrides?: Partial<ConfigParameters>;
  }>([
    { host: false },
    { overrides: { experimentalZedIntegration: false } },
    { forSubAgent: true },
    { overrides: { permissions: { deny: ['AskUserQuestion'] } } },
    { overrides: { permissions: { deny: ['AskUserQuestionAsync'] } } },
    { overrides: { disabledTools: [sync] } },
  ])('does not register either tool for %o', async (options) => {
    const { config, registry } = await setup(
      options.overrides,
      options.host,
      options.forSubAgent,
    );
    config.setAsyncUserQuestionWaiter(async () => true);
    expect(registry.getAllToolNames()).not.toContain(ask);
    expect(registry.getAllToolNames()).not.toContain(wait);
    expect(registry.getTool(sync)?.schema.description ?? '').not.toContain(ask);
  });

  it.each(['direct', 'code_mode'] as const)(
    'keeps host declarations stable while gating execution by turn in %s',
    async (toolMode) => {
      const { config, registry, names, permissions } = await setup({
        eagerTools: [],
        toolMode,
      });
      const original = registry.getFunctionDeclarations();
      expect(names()).toEqual(expect.arrayContaining([ask, wait, sync]));
      const blocking = registry.getTool(sync)!;
      expect(blocking.schema.description).toContain(ask);
      const waiter = async () => false;
      expect(config.setAsyncUserQuestionWaiter(waiter)).toBe(true);
      expect(config.setAsyncUserQuestionWaiter(waiter)).toBe(false);
      expect(registry.getFunctionDeclarations()).toEqual(original);
      for (const name of [ask, wait]) {
        expect(registry.isDeferredAndHidden(name)).toBe(false);
        expect(isCodeModeToolCallAllowed(name, 'code_mode')).toBe(false);
        expect(isCodeModeToolCallAllowed(name, 'model')).toBe(true);
      }
      const invocation = registry.getTool(ask)!.build(params);
      await runWithAgentContext('child', async () => {
        expect(names()).toEqual([sync]);
        expect(
          (await invocation.execute(new AbortController().signal)).error?.type,
        ).toBe(ToolErrorType.EXECUTION_DENIED);
      });
      const mode = vi
        .spyOn(config, 'getApprovalMode')
        .mockReturnValue(ApprovalMode.PLAN);
      expect(names()).toEqual([sync]);
      expect(blocking.schema.description).not.toContain(ask);
      mode.mockRestore();
      expect(config.setAsyncUserQuestionWaiter(undefined)).toBe(true);
      expect(registry.getFunctionDeclarations()).toEqual(original);
      expect(
        (await invocation.execute(new AbortController().signal)).error?.type,
      ).toBe(ToolErrorType.EXECUTION_DENIED);
      config.setAsyncUserQuestionWaiter(waiter);
      permissions.addSessionDenyRule(sync);
      expect(names()).toEqual([sync]);
    },
  );

  it('says how to wait for background work when no reply can arrive', async () => {
    const { registry } = await setup();
    const signal = new AbortController().signal;
    const waited = await registry.getTool(wait)!.build({}).execute(signal);
    expect(waited.error?.type).toBe(ToolErrorType.EXECUTION_DENIED);
    expect(waited.llmContent).toContain('Do not call this tool again');
    expect(waited.llmContent).toContain(
      'end your turn and wait only if a completion notification will reach this session or a follow-up is already scheduled',
    );
    expect(waited.llmContent).toContain(
      'Otherwise, arrange a follow-up before ending your turn',
    );

    const asked = await registry.getTool(ask)!.build(params).execute(signal);
    expect(asked.error?.type).toBe(ToolErrorType.EXECUTION_DENIED);
    expect(asked.llmContent).not.toContain('background work');
  });

  it('uses the same questions and returns publication without waiting or approving', async () => {
    const { config, registry } = await setup();
    const waiter = vi.fn();
    config.setAsyncUserQuestionWaiter(waiter);
    const tool = registry.getTool(ask)!;
    const blocking = registry.getTool(sync)!;
    expect(tool.parameterSchema).toEqual(blocking.parameterSchema);
    expect(tool.validateToolParams({ questions: [] })).toBeTruthy();
    expect(
      tool.validateToolParams({ questions: [{ ...question, header: ' ' }] }),
    ).toBeTruthy();
    const invocation = tool.build(params);
    expect(invocation.requiresUserInteraction?.()).toBe(false);
    expect(blocking.build(params).requiresUserInteraction?.()).toBe(true);
    expect(
      await invocation.execute(new AbortController().signal),
    ).toMatchObject({
      returnDisplay: 'Questions published.',
      llmContent: expect.stringContaining('No answer received'),
    });
    expect(waiter).not.toHaveBeenCalled();
  });

  it('waits only through the active host and never treats timeout as consent', async () => {
    const { config, registry } = await setup();
    const tool = registry.getTool(wait)!;
    expect(tool.validateToolParams({ timeout: 123 })).toBeTruthy();
    const controller = new AbortController();
    const run = () => tool.buildAndExecute({}, controller.signal);
    const waiter = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    config.setAsyncUserQuestionWaiter(waiter);
    expect((await run()).llmContent).toContain('New input is queued');
    expect(waiter).toHaveBeenCalledWith(controller.signal);
    expect((await run()).llmContent).toContain(
      'Do not wait again or assume approval',
    );
    config.setAsyncUserQuestionWaiter(undefined);
    expect((await run()).error?.type).toBe(ToolErrorType.EXECUTION_DENIED);
    config.setAsyncUserQuestionWaiter(async () => {
      controller.abort();
      return false;
    });
    await expect(run()).rejects.toMatchObject({ name: 'AbortError' });
  });
});
