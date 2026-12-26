/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isReservedStandaloneSessionSourceType } from './session-source.js';
import type { ReasoningSelectionPersistedKey } from './session-startup-config.js';

type ReasoningSettingsChangedEvent = {
  type: 'settings_changed';
  data: {
    key: ReasoningSelectionPersistedKey;
    value: undefined;
    scope: 'user' | 'workspace';
  };
  originatorClientId?: string;
};

export function publishReasoningSelectionPersisted(
  entry: { sourceType?: string } | undefined,
  scope: 'user' | 'workspace',
  settingsKey: ReasoningSelectionPersistedKey,
  originatorClientId: string | undefined,
  publish: (event: ReasoningSettingsChangedEvent) => void,
): void {
  if (isReservedStandaloneSessionSourceType(entry?.sourceType)) return;
  publish({
    type: 'settings_changed',
    data: { key: settingsKey, value: undefined, scope },
    ...(originatorClientId ? { originatorClientId } : {}),
  });
}
