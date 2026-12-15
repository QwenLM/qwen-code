/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../../i18n/index.js';

export function getMemoryAdvisoryNotice(): string {
  return t(
    'Memories are advisory context, not enforced rules. Use /permissions or hooks for rules that must be enforced.',
  );
}

export function formatMemorySavedText(
  writtenCount: number,
  verb = 'Saved',
): string {
  const label = writtenCount === 1 ? 'memory' : 'memories';
  return `${verb} ${writtenCount} ${label} (${t('advisory context only; use /permissions or hooks for enforced rules')})`;
}
