/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  SEED_REASONING_DEFAULT_META_KEY,
} from '../support/acp-integration/model-configuration.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

function canPersistReasoning(
  runtime: Pick<WorkspaceRuntime, 'trusted' | 'routeFileSystemFactory'>,
): boolean {
  return runtime.trusted && !runtime.routeFileSystemFactory?.sshWorkspace;
}

export function parseOptionalPersistReasoningPreference(
  body: Record<string, unknown>,
  runtime: Pick<WorkspaceRuntime, 'trusted' | 'routeFileSystemFactory'>,
  res: Response,
): boolean | null {
  const raw = body['persistReasoningPreference'];
  if (raw !== undefined && typeof raw !== 'boolean') {
    res.status(400).json({
      error: '`persistReasoningPreference` must be a boolean when provided',
    });
    return null;
  }
  return raw === true && canPersistReasoning(runtime);
}

export function parseReasoningPersistenceMetaKey(
  body: Record<string, unknown>,
  runtime: Pick<WorkspaceRuntime, 'trusted' | 'routeFileSystemFactory'>,
  res: Response,
): string | undefined | null {
  const persist = body['persist'];
  const persistIfUnset = body['persistIfUnset'];
  const persistModelPreference = body['persistModelPreference'];
  const trueCount = [
    persist === true,
    persistIfUnset === true,
    persistModelPreference === true,
  ].filter(Boolean).length;
  if (
    (persist !== undefined && typeof persist !== 'boolean') ||
    (persistIfUnset !== undefined && typeof persistIfUnset !== 'boolean') ||
    (persistModelPreference !== undefined &&
      typeof persistModelPreference !== 'boolean') ||
    trueCount > 1 ||
    (persistIfUnset === true && persist !== undefined) ||
    (persistModelPreference === true &&
      (persist !== undefined || persistIfUnset !== undefined))
  ) {
    res.status(400).json({
      error: 'Reasoning persistence flags must be mutually exclusive booleans',
    });
    return null;
  }
  if (!canPersistReasoning(runtime)) return undefined;
  if (persistModelPreference === true) {
    return PERSIST_MODEL_REASONING_PREFERENCE_META_KEY;
  }
  if (persistIfUnset === true) {
    return SEED_REASONING_DEFAULT_META_KEY;
  }
  if (persist === true) {
    return PERSIST_REASONING_SELECTION_META_KEY;
  }
  return undefined;
}

export async function publishPersistedReasoningEvent(
  runtime: WorkspaceRuntime,
  meta: Record<string, unknown> | null | undefined,
  clientId: string | undefined,
): Promise<void> {
  if (!canPersistReasoning(runtime)) return;
  const rawScope = meta?.[REASONING_SELECTION_PERSISTED_SCOPE_META_KEY];
  const scope = rawScope === 'workspace' ? 'workspace' : 'user';
  const key =
    meta?.[REASONING_SELECTION_PERSISTED_KEY_META_KEY] ===
    'model.reasoningEffort'
      ? 'model.reasoningEffort'
      : 'model.preferences';
  try {
    runtime.generationGuard?.assertOpen();
    await runtime.bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      {
        cwd: runtime.workspaceCwd,
        modelPreferencesOnly: true,
      },
    );
  } catch {
    // Best-effort reload; the preference is already persisted on disk.
  }
  try {
    runtime.generationGuard?.assertOpen();
    runtime.bridge.publishWorkspaceEvent({
      type: 'settings_changed',
      data: { key, value: undefined, scope },
      ...(clientId !== undefined ? { originatorClientId: clientId } : {}),
    });
  } catch {
    // Best-effort broadcast; the preference is already persisted.
  }
}
