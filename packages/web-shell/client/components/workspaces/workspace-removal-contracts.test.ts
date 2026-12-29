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

function transcriptStubPairs(configSource?: string): string[][] {
  // Strip both comment forms first: a commented-out entry must not satisfy
  // the gate.
  const source = (configSource ?? readFileSync(CONFIG_PATH, 'utf8'))
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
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

  it('does not accept a stub entry disabled with a block comment', () => {
    const pairs = transcriptStubPairs(
      `const TRANSCRIPT_STUBS = new Map(\n  [\n    /* [\n      './client/x.ts',\n      './client/x.transcript-stub.ts',\n    ], */\n  ],\n);`,
    );
    expect(pairs).toEqual([]);
  });

  it('keeps the catalog and stub modules on disk, with the stub empty', () => {
    const root = new URL('../../../', import.meta.url);
    const catalog = readFileSync(fileURLToPath(new URL(MODULE, root)), 'utf8');
    expect(catalog).toContain('WORKSPACE_REMOVAL_MESSAGES_EN');
    const stub = readFileSync(fileURLToPath(new URL(STUB, root)), 'utf8');
    expect(stub).toContain('WORKSPACE_REMOVAL_MESSAGES_EN');
    expect(stub).toMatch(/WORKSPACE_REMOVAL_MESSAGES_EN[^=]*=\s*\{\s*\}/);
  });
});
