/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  HookEventName,
  type HookRegistryEntry,
  type HookSystem,
} from '@qwen-code/core';
import { normalizeSessionId } from '../session-id.js';
import {
  projectHookEntries,
  type ServeHookEntry,
} from './workspace-hooks-status.js';
import {
  STATUS_SCHEMA_VERSION,
  type ServeStatusCell,
} from './workspace-mcp-status.js';

export interface ServeSessionHooksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  disabled: boolean;
  hooks: ServeHookEntry[];
  errors?: ServeStatusCell[];
}

export interface SessionHooksStatusHost {
  isLive(sessionId: string): boolean;
  getWorkspaceCwd(sessionId: string): string;
  getHookSystem(sessionId: string): HookSystem | undefined;
  isAllHooksDisabled?(sessionId: string): boolean;
}

const HOOK_EVENT_NAMES: readonly HookEventName[] = Object.values(HookEventName);

function collectInlineSkillSessionHooks(
  hookSystem: HookSystem,
): HookRegistryEntry[] {
  const registry = hookSystem.getRegistry?.();
  if (typeof registry?.getInlineSkillSessionHooksForEvent !== 'function') {
    return [];
  }
  const entries: HookRegistryEntry[] = [];
  for (const eventName of HOOK_EVENT_NAMES) {
    entries.push(...registry.getInlineSkillSessionHooksForEvent(eventName));
  }
  return entries;
}

export function projectSessionHooksStatus(
  sessionId: string,
  workspaceCwd: string,
  hookSystem: HookSystem | undefined,
  allHooksDisabled: boolean,
): ServeSessionHooksStatus {
  if (!hookSystem) {
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd,
      disabled: allHooksDisabled,
      hooks: [],
    };
  }
  const registryHooks = projectHookEntries(
    hookSystem.getAllHooks(),
    allHooksDisabled,
  );
  const sessionSkillHooks = projectHookEntries(
    collectInlineSkillSessionHooks(hookSystem),
    allHooksDisabled,
    { sourceOverride: 'session', includeNonUserVisible: true },
  );
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    workspaceCwd,
    disabled: allHooksDisabled,
    hooks: [...registryHooks, ...sessionSkillHooks],
  };
}

export function handleSessionHooksStatus(
  params: Record<string, unknown>,
  host: SessionHooksStatusHost,
): ServeSessionHooksStatus {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  let workspaceCwd = '';
  let disabled = false;
  try {
    workspaceCwd = host.getWorkspaceCwd(sessionId);
    disabled = host.isAllHooksDisabled?.(sessionId) ?? false;
    const hookSystem = host.getHookSystem(sessionId);
    return projectSessionHooksStatus(
      sessionId,
      workspaceCwd,
      hookSystem,
      disabled,
    );
  } catch (error) {
    if (!workspaceCwd) {
      try {
        workspaceCwd = host.getWorkspaceCwd(sessionId);
      } catch {
        // Config may be unavailable while reporting a hook status failure.
      }
    }
    return {
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      workspaceCwd,
      disabled,
      hooks: [],
      errors: [
        {
          kind: 'session_hooks',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}
