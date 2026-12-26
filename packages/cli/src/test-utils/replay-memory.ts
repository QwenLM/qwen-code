/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildLegacyRelevantAutoMemoryPrompt } from '@qwen-code/qwen-code-core/memory/recall.js';
import { formatOmniMemorySideQueryReminder } from '@qwen-code/qwen-code-core/omni/memory-side-query.js';
import type { ScannedAutoMemoryDocument } from '@qwen-code/qwen-code-core/memory/structured-scan.js';
export const recalledMemory = () =>
  buildLegacyRelevantAutoMemoryPrompt([
    {
      filePath: '/memory/notes.md',
      relativePath: 'notes.md',
      title: 'Notes',
      description: 'Saved notes',
      body: 'Prefer pnpm.',
      mtimeMs: Date.now(),
    } as ScannedAutoMemoryDocument,
  ]);
export const omniMemory = () =>
  formatOmniMemorySideQueryReminder({
    status: 'miss',
    files: [],
    entries: [],
    gaps: [],
  });
