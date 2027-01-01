/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isSubagentLikeExecutionContext } from '../agents/runtime/subagent-plan-tool-policy.js';
import { resolveInteractionMode } from '../core/prompts.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ToolFactory, ToolRegistry } from '../tools/tool-registry.js';
import type { ToolName } from '../tools/tool-utils.js';
import { ApprovalMode } from './approval-mode.js';
import type { Config } from './config.js';

export type Waiter = (signal: AbortSignal) => Promise<boolean>;

export function canDeclareAsyncQuestions(config: Config): boolean {
  if (
    !config.getAsyncUserQuestionHostSupported?.() ||
    config.getApprovalMode() === ApprovalMode.PLAN ||
    isSubagentLikeExecutionContext()
  ) {
    return false;
  }
  const permissions = config.getPermissionManager();
  return (
    !permissions?.findMatchingDenyRule({
      toolName: ToolNames.ASK_USER_QUESTION,
    }) &&
    !permissions?.findMatchingDenyRule({
      toolName: ToolNames.ASK_USER_QUESTION_ASYNC,
    })
  );
}

export function getWaiter(config: Config, waiter: Waiter | undefined) {
  return waiter && canDeclareAsyncQuestions(config) ? waiter : undefined;
}

export async function registerTools(
  config: Config,
  registry: ToolRegistry,
  registerLazy: (name: ToolName, factory: ToolFactory) => Promise<void>,
  options?: { forSubAgent?: boolean },
): Promise<void> {
  const interactive = resolveInteractionMode(config) !== 'headless';
  if (interactive) {
    await registerLazy(ToolNames.ASK_USER_QUESTION, async () => {
      const { AskUserQuestionTool } = await import(
        '../tools/askUserQuestion.js'
      );
      return new AskUserQuestionTool(config);
    });
  }
  if (config.getShellExecutionSandbox()) return;

  if (
    !options?.forSubAgent &&
    config.getAsyncUserQuestionHostSupported() &&
    registry.getAllToolNames().includes(ToolNames.ASK_USER_QUESTION)
  ) {
    await registerLazy(ToolNames.ASK_USER_QUESTION_ASYNC, async () => {
      const { AskUserQuestionAsyncTool } = await import(
        '../tools/async-user-question.js'
      );
      return new AskUserQuestionAsyncTool(config);
    });
    if (
      registry.getAllToolNames().includes(ToolNames.ASK_USER_QUESTION_ASYNC)
    ) {
      await registerLazy(ToolNames.WAIT_FOR_USER_INPUT, async () => {
        const { WaitForUserInputTool } = await import(
          '../tools/async-user-question.js'
        );
        return new WaitForUserInputTool(config);
      });
    }
  }

  if (config.getSdkMode()) return;
  if (interactive || options?.forSubAgent) {
    await registerLazy(ToolNames.EXIT_PLAN_MODE, async () => {
      const { ExitPlanModeTool } = await import('../tools/exitPlanMode.js');
      return new ExitPlanModeTool(config);
    });
  }
  if (interactive) {
    await registerLazy(ToolNames.ENTER_PLAN_MODE, async () => {
      const { EnterPlanModeTool } = await import('../tools/enterPlanMode.js');
      return new EnterPlanModeTool(config);
    });
  }
}
