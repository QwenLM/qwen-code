/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { diffChars } from 'diff';
import type { ObservationFields } from '../tool-executor/tool-observation-runtime.js';

/** Diff logical text with CRLF normalized on both sides; never serialize file text. */
export function fileMutationObservation(before: string, after: string, created: boolean): ObservationFields {
  const base = { operation: created ? 'create' : 'update', unit: 'unicode_code_points_lf_normalized' };
  // Bound diagnostic work. A timeout means unmeasured, never zero or net growth.
  const changes = diffChars(before.replace(/\r\n/g, '\n'), after.replace(/\r\n/g, '\n'), { timeout: 25, maxEditLength: 100_000 });
  if (!changes) return { ...base, measurement: 'diff_budget_exceeded' };
  let added = 0; let removed = 0;
  for (const change of changes) {
    if (change.added) added += Array.from(change.value).length;
    if (change.removed) removed += Array.from(change.value).length;
  }
  return { ...base, added_chars: added, removed_chars: removed, changed_chars: added + removed };
}
