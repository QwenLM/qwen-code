/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { CREATE_PROJECT_TOOL_NAME } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { registerDesktopProjectTool } from './desktop-project-tool.js';

function makeMockConfig(
  opts: {
    approvalMode?: ApprovalMode;
    registrationStatus?: 'enabled' | 'deferred' | 'disabled';
  } = {},
) {
  let registeredTool: AnyDeclarativeTool | undefined;
  let deferredFactory: (() => Promise<AnyDeclarativeTool>) | undefined;
  const setTools = vi.fn().mockResolvedValue(undefined);
  const registerTool = vi.fn((tool: AnyDeclarativeTool) => {
    registeredTool = tool;
  });
  const registerPermissionDeferredFactory = vi.fn(
    (_name: string, factory: () => Promise<AnyDeclarativeTool>) => {
      deferredFactory = factory;
    },
  );
  const config = {
    getApprovalMode: () => opts.approvalMode ?? ApprovalMode.DEFAULT,
    getPermissionManager: () =>
      opts.registrationStatus
        ? {
            getToolRegistrationStatus: vi
              .fn()
              .mockResolvedValue(opts.registrationStatus),
          }
        : undefined,
    getToolRegistry: () => ({
      registerTool,
      registerPermissionDeferredFactory,
    }),
    getLlmClient: () => ({ setTools }),
  } as unknown as Config;
  return {
    config,
    registerTool,
    registerPermissionDeferredFactory,
    setTools,
    getRegisteredTool: () => registeredTool,
    getDeferredFactory: () => deferredFactory,
  };
}

describe('DesktopProjectTool', () => {
  it('registers normally, respects disabled/deferred status, and refreshes LLM tools', async () => {
    const disabled = makeMockConfig({ registrationStatus: 'disabled' });
    await registerDesktopProjectTool(disabled.config);
    expect(disabled.registerTool).not.toHaveBeenCalled();
    expect(disabled.registerPermissionDeferredFactory).not.toHaveBeenCalled();
    expect(disabled.setTools).not.toHaveBeenCalled();

    const deferred = makeMockConfig({ registrationStatus: 'deferred' });
    await registerDesktopProjectTool(deferred.config);
    expect(deferred.registerTool).not.toHaveBeenCalled();
    expect(deferred.registerPermissionDeferredFactory).toHaveBeenCalledWith(
      CREATE_PROJECT_TOOL_NAME,
      expect.any(Function),
    );
    expect(deferred.setTools).toHaveBeenCalledTimes(1);
    expect((await deferred.getDeferredFactory()!()).name).toBe(
      CREATE_PROJECT_TOOL_NAME,
    );

    const enabled = makeMockConfig({ registrationStatus: 'enabled' });
    await registerDesktopProjectTool(enabled.config);
    expect(enabled.registerTool).toHaveBeenCalledTimes(1);
    expect(enabled.setTools).toHaveBeenCalledTimes(1);
    expect(enabled.getRegisteredTool()?.name).toBe(CREATE_PROJECT_TOOL_NAME);
  });

  it('requires user interaction, denies in plan mode, and asks in YOLO mode', async () => {
    const plan = makeMockConfig({ approvalMode: ApprovalMode.PLAN });
    await registerDesktopProjectTool(plan.config);
    const planInvocation = plan.getRegisteredTool()!.build({
      kind: 'empty',
      path: '/tmp/demo',
    });
    expect(planInvocation.requiresUserInteraction?.()).toBe(true);
    await expect(planInvocation.getDefaultPermission?.()).resolves.toBe('deny');

    const yolo = makeMockConfig({ approvalMode: ApprovalMode.YOLO });
    await registerDesktopProjectTool(yolo.config);
    const yoloInvocation = yolo.getRegisteredTool()!.build({
      kind: 'empty',
      path: '/tmp/demo',
    });
    expect(yoloInvocation.requiresUserInteraction?.()).toBe(true);
    await expect(yoloInvocation.getDefaultPermission?.()).resolves.toBe('ask');
  });

  it('propagates hostResult on ProceedOnce and rejects without a confirmed hostResult', async () => {
    const { config, getRegisteredTool } = makeMockConfig();
    await registerDesktopProjectTool(config);
    const tool = getRegisteredTool()!;
    const invocation = tool.build({ kind: 'empty', path: '/tmp/demo' });
    const controller = new AbortController();
    const confirmation = await invocation.getConfirmationDetails(
      controller.signal,
    );
    expect(confirmation && confirmation.type).toBe('info');
    if (!confirmation) {
      throw new Error('expected confirmation details');
    }

    // Missing hostResult rejects.
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce, {});
    await expect(invocation.execute(controller.signal)).rejects.toThrow(
      'No Desktop project was registered.',
    );

    // Cancelled outcome clears/rejects even if hostResult was passed.
    await confirmation.onConfirm(ToolConfirmationOutcome.Cancel, {
      hostResult: 'Demo (/tmp/demo)',
    });
    await expect(invocation.execute(controller.signal)).rejects.toThrow(
      'No Desktop project was registered.',
    );

    // ProceedOnce with hostResult succeeds once and consumes the stored result.
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce, {
      hostResult: 'Demo (/tmp/demo)',
    });
    await expect(invocation.execute(controller.signal)).resolves.toEqual({
      llmContent:
        'Project added: Demo (/tmp/demo). The current chat is unchanged.',
      returnDisplay:
        'Project added: Demo (/tmp/demo). The current chat is unchanged.',
    });
    await expect(invocation.execute(controller.signal)).rejects.toThrow(
      'No Desktop project was registered.',
    );
  });
});
