/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  type ReasoningSelectionPersistedKey,
} from './session/session-startup-config.js';

type ConfigOptionUpdate = {
  sessionUpdate?: string;
  _meta?: Record<string, unknown> | null;
};

export type ReasoningSelectionPersistedHandler = (
  sessionId: string,
  scope: 'user' | 'workspace',
  settingsKey: ReasoningSelectionPersistedKey,
  originatorClientId?: string,
) => void;

export function publishReasoningSelectionPersistedFromUpdate(
  update: ConfigOptionUpdate | undefined,
  sessionId: string,
  originatorClientId: string | undefined,
  onPersisted: ReasoningSelectionPersistedHandler | undefined,
): void {
  if (
    !onPersisted ||
    update?.sessionUpdate !== 'config_option_update' ||
    update._meta?.[REASONING_SELECTION_PERSISTED_META_KEY] !== true
  ) {
    return;
  }
  const meta = update._meta ?? {};
  const scope =
    meta[REASONING_SELECTION_PERSISTED_SCOPE_META_KEY] === 'workspace'
      ? 'workspace'
      : 'user';
  const settingsKey =
    meta[REASONING_SELECTION_PERSISTED_KEY_META_KEY] === 'model.reasoningEffort'
      ? 'model.reasoningEffort'
      : 'model.preferences';
  onPersisted(sessionId, scope, settingsKey, originatorClientId);
}
