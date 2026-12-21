/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ProjectOperation,
  ProjectOperationResult,
} from '@qwen-code/acp-bridge/bridgeOptions';
import type {
  Config,
  PermissionDecision,
  ToolCallConfirmationDetails,
  ToolResult,
} from '@qwen-code/qwen-code-core';
import { codeModeFields } from '@qwen-code/qwen-code-core/code-mode/tool-call-runtime.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { CREATE_PROJECT_TOOL_NAME } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  StructuredToolError,
  ToolErrorType,
} from '@qwen-code/qwen-code-core/tools/tool-error.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { toolCallIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import { prepareLocalProjectTarget } from '../../runtime/local-project-target.js';
import { hasGitUrlCredentials } from '../../runtime/git-url-credentials.js';

type Action = ProjectOperation['action'];
type ProjectParams =
  | Omit<
      Extract<ProjectOperation, { action: 'create' }>,
      'action' | 'expectedDirectory'
    >
  | Omit<Extract<ProjectOperation, { action: 'rename' }>, 'action'>
  | Omit<Extract<ProjectOperation, { action: 'remove' }>, 'action'>
  | Record<string, never>;

export const REMOVE_PROJECT_TOOL_NAME = 'remove_project';

const toolDefinitions = {
  list: {
    name: 'list_projects',
    title: 'List projects',
    description:
      'List projects in this Qwen Code sidebar. Use the returned project IDs for project management.',
    properties: {},
    required: [],
  },
  create: {
    name: CREATE_PROJECT_TOOL_NAME,
    title: 'Create project',
    description:
      'Add a local project to the Qwen Code sidebar when the user asks. Register an existing folder, make an empty folder, or clone a Git repository into a new folder. The current chat stays open. After an uncertain result, check list_projects before attempting another creation.',
    properties: {
      kind: { type: 'string', enum: ['existing', 'empty', 'git'] },
      path: {
        type: 'string',
        minLength: 1,
        description:
          'Absolute local path of the existing folder or new destination.',
      },
      name: {
        type: 'string',
        minLength: 1,
        description: 'Optional name in the project sidebar.',
      },
      url: {
        type: 'string',
        minLength: 1,
        description:
          'Git repository URL. Required for git and forbidden for existing and empty.',
      },
    },
    required: ['kind', 'path'],
  },
  rename: {
    name: 'rename_project',
    title: 'Rename project',
    description:
      'Change the sidebar name of an existing local project. Use a project ID from list_projects. The folder path stays the same.',
    properties: {
      id: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 1 },
    },
    required: ['id', 'name'],
  },
  remove: {
    name: REMOVE_PROJECT_TOOL_NAME,
    title: 'Remove project',
    description:
      'Remove a removable project from the sidebar without deleting its folder or files. Use a project ID from list_projects. Ask only when the user requests removal, and require approval for this call.',
    properties: {
      id: { type: 'string', minLength: 1 },
    },
    required: ['id'],
  },
} as const;

const PLAN_DENIAL = 'Project changes are unavailable in Plan mode.';
const CALL_DENIAL =
  'Project management requires an active, eligible chat prompt.';

function gitSourceForClassifier(raw: string): string | undefined {
  const url = raw.trim();
  try {
    const { protocol, host } = new URL(url);
    if (protocol === 'file:') return 'local file';
    if (host) return `${protocol}//${host}`;
  } catch {
    const host = /^[A-Za-z0-9._-]+@([A-Za-z0-9._-]+):[^\s]+$/.exec(url)?.[1];
    if (host) return `ssh://${host}`;
  }
  return undefined;
}

interface ProjectToolHost {
  isEligible(): boolean;
  getApprovalMode(): ApprovalMode;
  execute(
    operation: ProjectOperation,
    signal: AbortSignal,
    toolCallId?: string,
  ): Promise<ProjectOperationResult>;
}

function operationDescription(operation: ProjectOperation): string {
  switch (operation.action) {
    case 'list':
      return 'List sidebar projects';
    case 'create': {
      const destination = JSON.stringify(operation.path);
      const name = operation.name
        ? ` as ${JSON.stringify(operation.name)}`
        : '';
      if (operation.kind === 'existing')
        return `Register the existing folder ${destination}${name}.`;
      if (operation.kind === 'empty')
        return `Create an empty project in ${destination}${name}.`;
      return `Clone ${JSON.stringify(operation.url)} into ${destination}${name} and register it as a project.`;
    }
    case 'rename':
      return `Rename project ${JSON.stringify(operation.id)} to ${JSON.stringify(operation.name)}.`;
    case 'remove':
      return `Remove project ${JSON.stringify(operation.id)} from the sidebar. Its folder and files will be kept.`;
  }
}

class ProjectToolInvocation extends BaseToolInvocation<
  ProjectParams,
  ToolResult
> {
  private approvedRemovalId?: string;
  private preparedCreate?: Extract<ProjectOperation, { action: 'create' }>;

  private resolvedOperation(): ProjectOperation {
    if (this.operation.action !== 'create') return this.operation;
    this.preparedCreate ??= {
      ...this.operation,
      ...prepareLocalProjectTarget(this.operation.path, this.operation.kind),
    };
    return this.preparedCreate;
  }

  constructor(
    params: ProjectParams,
    private readonly operation: ProjectOperation,
    private readonly host: ProjectToolHost,
  ) {
    super(params);
  }

  getDescription(): string {
    return operationDescription(this.preparedCreate ?? this.operation);
  }

  override requiresUserInteraction(): boolean {
    return this.operation.action === 'remove';
  }

  override async getDefaultPermission(
    signal?: AbortSignal,
  ): Promise<PermissionDecision> {
    signal?.throwIfAborted();
    const blocker = this.blocker();
    if (!blocker) this.resolvedOperation();
    return this.operation.action === 'list' ? 'allow' : 'ask';
  }

  getPermissionMatchParams(): Record<string, unknown> {
    return this.preparedCreate
      ? { ...this.params, path: this.preparedCreate.path }
      : { ...this.params };
  }

  private blocker(): string | undefined {
    if (!this.host.isEligible()) return CALL_DENIAL;
    if (
      this.operation.action !== 'list' &&
      this.host.getApprovalMode() === ApprovalMode.PLAN
    ) {
      return PLAN_DENIAL;
    }
    return undefined;
  }

  override async getConfirmationDetails(
    signal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    signal.throwIfAborted();
    const blocker = this.blocker();
    if (blocker) {
      throw new StructuredToolError(blocker, ToolErrorType.EXECUTION_DENIED);
    }

    const operation = this.resolvedOperation();
    this.approvedRemovalId = undefined;
    return {
      type: 'info',
      title: toolDefinitions[operation.action].title,
      skipAutoEditApproval: operation.action !== 'list',
      prompt: this.getDescription(),
      renderPromptAsPlainText: true,
      hideAlwaysAllow: operation.action === 'remove',
      onConfirm: async (outcome) => {
        if (operation.action === 'remove') {
          this.approvedRemovalId =
            outcome === ToolConfirmationOutcome.ProceedOnce
              ? operation.id
              : undefined;
        }
      },
    };
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    const approval = this.approvedRemovalId;
    this.approvedRemovalId = undefined;
    const blocker = this.blocker();
    if (blocker) return this.failure(blocker, ToolErrorType.EXECUTION_DENIED);
    const { operation } = this;
    const toolCallId =
      operation.action === 'remove' ? toolCallIdContext.getStore() : undefined;
    if (
      operation.action === 'remove' &&
      (approval !== operation.id || !toolCallId)
    ) {
      return this.failure(
        'Removing a project requires one-time approval.',
        ToolErrorType.EXECUTION_DENIED,
      );
    }
    try {
      const result = await this.host.execute(
        this.resolvedOperation(),
        signal,
        toolCallId,
      );
      const text = JSON.stringify(result);
      return {
        llmContent: text,
        returnDisplay: result.message ?? text,
        ...codeModeFields(() => ({ data: result })),
        ...(result.code && {
          error: {
            message: result.message ?? result.code,
          },
        }),
      };
    } catch (error) {
      signal.throwIfAborted();
      const details =
        error &&
        typeof error === 'object' &&
        'data' in error &&
        error.data &&
        typeof error.data === 'object' &&
        'details' in error.data
          ? error.data.details
          : undefined;
      return this.failure(
        typeof details === 'string'
          ? details
          : 'The daemon did not confirm the result. Check the project sidebar before retrying.',
        ToolErrorType.UNKNOWN,
      );
    }
  }

  private failure(message: string, type: ToolErrorType): ToolResult {
    return {
      llmContent: message,
      returnDisplay: message,
      error: { message, type },
    };
  }
}

class ProjectTool extends BaseDeclarativeTool<ProjectParams, ToolResult> {
  constructor(
    private readonly action: Action,
    private readonly host: ProjectToolHost,
  ) {
    const definition = toolDefinitions[action];
    super(
      definition.name,
      definition.title,
      definition.description,
      action === 'list' ? Kind.Read : Kind.Other,
      {
        type: 'object',
        properties: definition.properties,
        required: definition.required,
        additionalProperties: false,
      },
      false,
    );
  }

  override readonly codeModeResultSignature = 'data: unknown';

  override toAutoClassifierInput(
    params: ProjectParams,
  ): Record<string, unknown> {
    if (this.action === 'create' && 'kind' in params) {
      return {
        kind: params.kind,
        path: params.path,
        ...(params.name && { name: params.name }),
        ...(params.kind === 'git' &&
          typeof params.url === 'string' && {
            source: gitSourceForClassifier(params.url),
          }),
      };
    }
    if (this.action === 'rename' && 'id' in params && 'name' in params) {
      return { id: params.id, name: params.name };
    }
    if (this.action === 'remove' && 'id' in params) {
      return { id: params.id };
    }
    return {};
  }

  protected override validateToolParamValues(
    params: ProjectParams,
  ): string | null {
    if (this.action === 'create' && 'kind' in params) {
      if (params.kind === 'git' && !params.url?.trim())
        return 'A Git clone requires url.';
      if (
        params.kind === 'git' &&
        params.url &&
        hasGitUrlCredentials(params.url)
      )
        return 'Git URLs with embedded credentials are unavailable for project registration.';
      if (params.kind !== 'git' && params.url !== undefined)
        return 'Only a Git clone accepts url.';
    }
    return null;
  }

  protected createInvocation(params: ProjectParams): ProjectToolInvocation {
    // The action selects a schema that has already validated this parameter shape.
    return new ProjectToolInvocation(
      params,
      { ...params, action: this.action } as ProjectOperation,
      this.host,
    );
  }
}

export async function withProjectTools<T>(
  config: Config,
  host: ProjectToolHost,
  run: () => Promise<T>,
): Promise<T> {
  const registry = config.getToolRegistry();
  const permissions = config.getPermissionManager();
  const client = config.getLlmClient();
  const names = new Set(registry.getAllToolNames());
  const registered: string[] = [];
  try {
    for (const action of Object.keys(toolDefinitions) as Action[]) {
      const name = toolDefinitions[action].name;
      if (names.has(name)) continue;
      const status = await permissions?.getToolRegistrationStatus(name);
      if (status === 'disabled' || !host.isEligible()) continue;
      const tool = new ProjectTool(action, host);
      if (status === 'deferred') {
        registry.registerPermissionDeferredFactory(name, async () => tool);
      } else {
        registry.registerTool(tool);
      }
      registered.push(name);
    }
    if (registered.length) await client.setTools({ skipHistoryReveal: true });
    return await run();
  } finally {
    for (const name of registered) registry.unregisterTool(name);
    if (registered.length) await client.setTools({ skipHistoryReveal: true });
  }
}
