/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DESKTOP_PROJECT_TOOL,
  type DesktopProjectRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { PermissionDecision } from '@qwen-code/qwen-code-core/permissions/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
  type ToolCallConfirmationDetails,
  type ToolResult,
} from '@qwen-code/qwen-code-core/tools/tools.js';

class DesktopProjectInvocation extends BaseToolInvocation<
  DesktopProjectRequest,
  ToolResult
> {
  private result?: string;

  constructor(
    params: DesktopProjectRequest,
    private readonly config: Config,
  ) {
    super(params);
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    return this.config.getApprovalMode() === ApprovalMode.PLAN ? 'deny' : 'ask';
  }

  getDescription(): string {
    return 'Add a Desktop project';
  }

  override requiresUserInteraction(): boolean {
    return true;
  }

  override async getConfirmationDetails(): Promise<ToolCallConfirmationDetails> {
    return {
      type: 'info',
      title: 'Add a Desktop project',
      prompt: 'Waiting for the local daemon to resolve the project path.',
      hideAlwaysAllow: true,
      renderPromptAsPlainText: true,
      onConfirm: async (outcome, payload) => {
        this.result =
          outcome === ToolConfirmationOutcome.ProceedOnce &&
          typeof payload?.hostResult === 'string'
            ? payload.hostResult
            : undefined;
      },
    };
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    if (!this.result) throw new Error('No Desktop project was registered.');
    const result = this.result;
    this.result = undefined;
    const message = `Project added: ${result}. The current chat is unchanged.`;
    return { llmContent: message, returnDisplay: message };
  }
}

class DesktopProjectTool extends BaseDeclarativeTool<
  DesktopProjectRequest,
  ToolResult
> {
  constructor(private readonly config: Config) {
    super(
      DESKTOP_PROJECT_TOOL,
      'Add Desktop project',
      'Propose adding a local project to Qwen Code Desktop. Use create for an empty new folder (absolute path, or a name relative to the user’s home). Use add for an existing folder with a known absolute local path; ask for the path if unknown. Requires confirmation and does not switch or trust the project.',
      Kind.Edit,
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          operation: { type: 'string', enum: ['create', 'add'] },
          path: { type: 'string' },
        },
        required: ['operation', 'path'],
      },
      false,
      false,
      false,
      true,
    );
  }

  protected createInvocation(params: DesktopProjectRequest) {
    return new DesktopProjectInvocation(params, this.config);
  }
}

export async function registerDesktopProjectTool(
  config: Config,
): Promise<void> {
  const status = await config
    .getPermissionManager()
    ?.getToolRegistrationStatus(DESKTOP_PROJECT_TOOL);
  if (status === 'disabled') return;
  const registry = config.getToolRegistry();
  if (status === 'deferred') {
    registry.registerPermissionDeferredFactory(
      DESKTOP_PROJECT_TOOL,
      async () => new DesktopProjectTool(config),
    );
  } else {
    registry.registerTool(new DesktopProjectTool(config));
  }
  await config.getLlmClient().setTools();
}
