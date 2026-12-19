/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../../i18n/index.js';

export function getMemoryAdvisoryNotice(): string {
  return t(
    'Memories are advisory context, not enforced rules. Use /permissions for rules that must be enforced.',
  );
}

export function formatMemorySavedText(
  writtenCount: number,
  // Projected records pass verb through an unchecked cast: null must fall back.
  verb?: string | null,
): string {
  const label = writtenCount === 1 ? 'memory' : 'memories';
  return `${verb ?? 'Saved'} ${writtenCount} ${label} (${t('advisory context only; use /permissions for enforced rules')})`;
}
