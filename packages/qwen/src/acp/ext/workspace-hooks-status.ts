/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { STATUS_SCHEMA_VERSION } from '@qwen-code/acp-protocol/child/families/context-status.js';
import {
  HOOK_PUBLIC_PROJECTION,
  type HookStatusEntry,
  type ServeHookConfig,
  type ServeHookEventMeta,
  type ServeHookMatcherKind,
  type ServeHookSource,
  type WorkspaceHooksResult,
} from '@qwen-code/acp-protocol/child/families/hooks.js';
import {
  ConfigSource,
  HookType,
  isUserVisibleHook,
  type HookConfig,
  type HookRegistryEntry,
} from '@qwen-code/core';
import { asWireRecord } from '../child-protocol.js';
import { sanitizeUrlCredentials } from './workspace-mcp-status.js';

export {
  HOOK_PUBLIC_PROJECTION,
  type ServeHookConfig,
  type ServeHookEventMeta,
  type ServeHookMatcherKind,
  type ServeHookSource,
};
export type ServeHookEntry = HookStatusEntry;
export type ServeWorkspaceHooksStatus = WorkspaceHooksResult;

export const WORKSPACE_HOOK_EVENTS: Record<string, ServeHookEventMeta> = {
  PreToolUse: { description: 'Before tool execution', matcherKind: 'toolName' },
  PostToolUse: { description: 'After tool execution', matcherKind: 'toolName' },
  PostToolUseFailure: {
    description: 'After tool execution fails',
    matcherKind: 'toolName',
  },
  Notification: {
    description: 'When notifications are sent',
    matcherKind: 'notificationType',
  },
  UserPromptSubmit: { description: 'When the user submits a prompt' },
  SessionStart: {
    description: 'When a new session is started',
    matcherKind: 'sessionTrigger',
  },
  Stop: { description: 'Right before Qwen Code concludes its response' },
  SubagentStart: {
    description: 'When a subagent is started',
    matcherKind: 'agentType',
  },
  SubagentStop: {
    description: 'Right before a subagent concludes its response',
    matcherKind: 'agentType',
  },
  PreCompact: {
    description: 'Before conversation compaction',
    matcherKind: 'trigger',
  },
  PostCompact: {
    description: 'After conversation compaction',
    matcherKind: 'trigger',
  },
  SessionEnd: {
    description: 'When a session is ending',
    matcherKind: 'sessionTrigger',
  },
  PermissionRequest: {
    description: 'When a permission dialog is displayed',
    matcherKind: 'toolName',
  },
  PermissionDenied: {
    description: 'When a tool call is denied',
    matcherKind: 'toolName',
  },
  StopFailure: {
    description: 'When the turn ends due to an API error',
    matcherKind: 'error',
  },
  InstructionsLoaded: {
    description: 'When an instruction or context file is loaded',
    matcherKind: 'filePath',
  },
  FileChanged: {
    description: 'When a watched file is added, changed, or deleted',
    matcherKind: 'filePath',
  },
  ConfigChange: { description: 'When configuration files change' },
  CwdChanged: { description: 'When the working directory changes' },
  TaskCreated: { description: 'When a background task is created' },
  TaskCompleted: { description: 'When a background task completes' },
  Setup: { description: 'When workspace setup runs' },
  QueryEnd: { description: 'When a model query finishes' },
  WorktreeCreate: { description: 'When a git worktree is created' },
  WorktreeRemove: { description: 'When a git worktree is removed' },
  Elicitation: { description: 'When an MCP server requests user input' },
  ElicitationResult: {
    description: 'After an MCP elicitation response is produced',
  },
};

export interface WorkspaceHooksHost {
  resolve(params: Record<string, unknown>): {
    readonly workspaceCwd: string;
    readonly hasSession: boolean;
    readonly getAllHooks?: () => readonly HookRegistryEntry[];
    readonly isAllHooksDisabled?: () => boolean;
  };
}

function mapHookSource(source: ConfigSource): ServeHookSource {
  switch (source) {
    case ConfigSource.Project:
    case ConfigSource.Local:
      return 'project';
    case ConfigSource.Plugins:
      return 'extensions';
    case ConfigSource.System:
      return 'system';
    case ConfigSource.User:
    case ConfigSource.Flag:
    default:
      return 'user';
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

export function serializeKernelHookConfig(config: HookConfig): ServeHookConfig {
  switch (config.type) {
    case HookType.Command: {
      const hasCustomPath =
        config.env !== undefined &&
        config.env !== null &&
        typeof config.env === 'object' &&
        Object.keys(config.env).some((key) =>
          process.platform === 'win32' ? /^path$/i.test(key) : key === 'PATH',
        );
      const timeout = finiteNumber(config.timeout);
      const requiresCheckout = (config as { requiresCheckout?: unknown })
        .requiresCheckout;
      return {
        type: 'command',
        command: config.command,
        ...(hasCustomPath ? { hasCustomPath: true } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(typeof config.async === 'boolean' ? { async: config.async } : {}),
        ...(config.shell === 'bash' || config.shell === 'powershell'
          ? { shell: config.shell }
          : {}),
        ...(typeof config.statusMessage === 'string'
          ? { statusMessage: config.statusMessage }
          : {}),
        ...(typeof requiresCheckout === 'boolean' ? { requiresCheckout } : {}),
      };
    }
    case HookType.Http: {
      const timeout = finiteNumber(config.timeout);
      return {
        type: 'http',
        url: sanitizeUrlCredentials(config.url),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(Array.isArray(config.allowedEnvVars)
          ? { allowedEnvVars: [...config.allowedEnvVars] }
          : {}),
        ...(typeof config.if === 'string' ? { if: config.if } : {}),
        ...(typeof config.statusMessage === 'string'
          ? { statusMessage: config.statusMessage }
          : {}),
        ...(typeof config.once === 'boolean' ? { once: config.once } : {}),
      };
    }
    case HookType.Prompt:
    case HookType.Agent: {
      const timeout = finiteNumber(config.timeout);
      return {
        type: 'prompt',
        prompt: config.prompt,
        ...(timeout !== undefined ? { timeout } : {}),
        ...(typeof config.model === 'string' ? { model: config.model } : {}),
        ...(typeof config.statusMessage === 'string'
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    }
    default: {
      const timeout = finiteNumber(config.timeout);
      return {
        type: String(config.type),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(typeof config.statusMessage === 'string'
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    }
  }
}

export function projectHookEntries(
  entries: readonly HookRegistryEntry[],
  allHooksDisabled: boolean,
  options?: {
    readonly sourceOverride?: ServeHookSource;
    readonly includeNonUserVisible?: boolean;
  },
): ServeHookEntry[] {
  return entries
    .filter(
      (entry) =>
        (options?.includeNonUserVisible === true ||
          isUserVisibleHook(entry.source)) &&
        entry.config.type !== HookType.Runtime,
    )
    .map(
      (entry): ServeHookEntry => ({
        kind: 'hook',
        eventName: String(entry.eventName),
        config: serializeKernelHookConfig(entry.config),
        source: options?.sourceOverride ?? mapHookSource(entry.source),
        publicProjection: HOOK_PUBLIC_PROJECTION,
        ...(typeof entry.matcher === 'string' && entry.matcher.length > 0
          ? { matcher: entry.matcher }
          : {}),
        ...(typeof entry.sequential === 'boolean'
          ? { sequential: entry.sequential }
          : {}),
        enabled: !allHooksDisabled && entry.enabled,
      }),
    );
}

export function projectWorkspaceHooksStatus(
  workspaceCwd: string,
  entries: readonly HookRegistryEntry[],
  allHooksDisabled: boolean,
): ServeWorkspaceHooksStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    disabled: allHooksDisabled,
    hooks: projectHookEntries(entries, allHooksDisabled),
    events: WORKSPACE_HOOK_EVENTS,
  };
}

export function handleWorkspaceHooksStatus(
  rawParams: { cwd?: string; includeHealth?: boolean },
  host: WorkspaceHooksHost,
): ServeWorkspaceHooksStatus {
  const resolved = host.resolve(asWireRecord(rawParams));
  if (!resolved.hasSession || !resolved.getAllHooks) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: resolved.workspaceCwd,
      initialized: false,
      disabled: false,
      hooks: [],
      events: WORKSPACE_HOOK_EVENTS,
    };
  }
  try {
    const disabled = resolved.isAllHooksDisabled?.() ?? false;
    return projectWorkspaceHooksStatus(
      resolved.workspaceCwd,
      resolved.getAllHooks(),
      disabled,
    );
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: resolved.workspaceCwd,
      initialized: false,
      disabled: false,
      hooks: [],
      events: WORKSPACE_HOOK_EVENTS,
      errors: [
        {
          kind: 'hooks',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}
