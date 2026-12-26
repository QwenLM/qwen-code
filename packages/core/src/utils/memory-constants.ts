/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
} from './memory-filenames.js';

export {
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
  LOCAL_CONTEXT_FILENAME,
} from './memory-filenames.js';

export const MEMORY_SECTION_HEADER = '## Qwen Added Memories';

// This variable will hold the currently configured filename for context files.
// It defaults to include both QWEN.md and AGENTS.md but can be overridden by setMemoryFilename.
// QWEN.md is first to maintain backward compatibility (used by /init command tool).
let currentMemoryFilename: string | string[] = [
  DEFAULT_CONTEXT_FILENAME,
  AGENT_CONTEXT_FILENAME,
];

export function setMemoryFilename(newFilename: string | string[]): void {
  if (Array.isArray(newFilename)) {
    if (newFilename.length > 0) {
      currentMemoryFilename = newFilename.map((name) => name.trim());
    }
  } else if (newFilename && newFilename.trim() !== '') {
    currentMemoryFilename = newFilename.trim();
  }
}

export function getCurrentMemoryFilename(): string {
  if (Array.isArray(currentMemoryFilename)) {
    //   (qwen-latest critical, addresses divergence
    // with daemon's `extractContextFilename`): skip empty / whitespace
    // entries so callers that pass `[' ', 'AGENTS.md']` get
    // `'AGENTS.md'` instead of `''`. Without this filter the daemon's
    // `extractContextFilename` (which DOES skip empty) and this
    // process-global picker disagreed on the same input — daemon
    // parent would write `AGENTS.md` while the ACP child would read
    // `''`, leaving the init'd file orphaned.
    for (const entry of currentMemoryFilename) {
      if (typeof entry === 'string' && entry.trim() !== '') {
        return entry.trim();
      }
    }
    // All entries empty/whitespace — fall back to the default rather
    // than return `undefined` (callers expect a non-empty string).
    return DEFAULT_CONTEXT_FILENAME;
  }
  return currentMemoryFilename;
}

export function getAllMemoryFilenames(): string[] {
  if (Array.isArray(currentMemoryFilename)) {
    return currentMemoryFilename;
  }
  return [currentMemoryFilename];
}

/** @deprecated Use `setMemoryFilename`; retained until a future major release. */
export const setGeminiMdFilename = setMemoryFilename;

/** @deprecated Use `getCurrentMemoryFilename`; retained until a future major release. */
export const getCurrentGeminiMdFilename = getCurrentMemoryFilename;

/** @deprecated Use `getAllMemoryFilenames`; retained until a future major release. */
export const getAllGeminiMdFilenames = getAllMemoryFilenames;
