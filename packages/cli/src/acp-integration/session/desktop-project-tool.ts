/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DesktopProjectRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { PermissionDecision } from '@qwen-code/qwen-code-core/permissions/types.js';
import { CREATE_PROJECT_TOOL_NAME } from '@qwen-code/qwen-code-core/tools/tool-names.js';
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
    return 'Create project';
  }

  override requiresUserInteraction(): boolean {
    return true;
  }

  override async getConfirmationDetails(): Promise<ToolCallConfirmationDetails> {
    return {
      type: 'info',
      title: 'Create project',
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
      CREATE_PROJECT_TOOL_NAME,
      'Create project',
      'Add a local project to the Qwen Code Desktop sidebar when the user asks. Use kind "empty" to create an empty folder (absolute path, or a name relative to the user’s home) or kind "existing" to register an existing folder at a known absolute local path; ask for the path if unknown. Optionally pass name for the sidebar display name. Requires one-time confirmation and does not switch or trust the project.',
      Kind.Edit,
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['empty', 'existing'] },
          path: { type: 'string', minLength: 1 },
          name: { type: 'string', minLength: 1 },
        },
        required: ['kind', 'path'],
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
  options?: { deferSetTools?: boolean },
): Promise<boolean | void> {
  const status = await config
    .getPermissionManager()
    ?.getToolRegistrationStatus(CREATE_PROJECT_TOOL_NAME);
  if (status === 'disabled') return false;
  const registry = config.getToolRegistry();
  if (status === 'deferred') {
    registry.registerPermissionDeferredFactory(
      CREATE_PROJECT_TOOL_NAME,
      async () => new DesktopProjectTool(config),
    );
  } else {
    registry.registerTool(new DesktopProjectTool(config));
  }
  if (!options?.deferSetTools) {
    await config.getLlmClient().setTools();
  }
  return true;
}
