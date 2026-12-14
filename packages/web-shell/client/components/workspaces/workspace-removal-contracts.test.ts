/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The removal copy is interactive-only: `vite.lib.config.ts` swaps the catalog
// for an empty stub in transcript mode. Asserting only that the stub is empty
// cannot catch a missing mapping, which silently inlines this copy into every
// exported session document.
const CONFIG_PATH = fileURLToPath(
  new URL('../../../vite.lib.config.ts', import.meta.url),
);
const MODULE = './client/components/workspaces/workspace-removal-messages.ts';
const STUB =
  './client/components/workspaces/workspace-removal-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  // Strip line comments first: a commented-out entry must not satisfy the gate.
  const source = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  const pairs: string[][] = [];
  for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

describe('workspace-removal source contracts', () => {
  it('maps the removal catalog to its empty stub for transcript builds', () => {
    expect(transcriptStubPairs()).toContainEqual([MODULE, STUB]);
  });

  it('ships an empty stub module', () => {
    const stub = readFileSync(
      fileURLToPath(new URL(STUB, new URL('../../../', import.meta.url))),
      'utf8',
    );
    expect(stub).toContain('WORKSPACE_REMOVAL_MESSAGES_EN');
    expect(stub).toMatch(/WORKSPACE_REMOVAL_MESSAGES_EN[^=]*=\s*\{\s*\}/);
  });
});
