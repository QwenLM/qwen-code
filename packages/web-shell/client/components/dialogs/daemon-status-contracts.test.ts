/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The catalog is ~400 lines x 5 locales. It reaches the interactive bundle
// through the locale spreads, and must NOT reach the exported-transcript
// bundle: `vite.lib.config.ts` swaps it for an empty stub in transcript mode.
// Asserting only that the stub is empty cannot catch a missing mapping, which
// silently inflates every exported session HTML.
const CONFIG_PATH = fileURLToPath(
  new URL('../../../vite.lib.config.ts', import.meta.url),
);
const MODULE = './client/components/dialogs/daemon-status-messages.ts';
const STUB =
  './client/components/dialogs/daemon-status-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  // Strip comments first: a commented-out entry must not satisfy the gate.
  const source = readFileSync(CONFIG_PATH, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  // Bound the scan to the map literal itself, so unrelated two-element arrays
  // later in the config cannot be mistaken for stub pairs.
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  const pairs: string[][] = [];
  for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

describe('daemon-status source contracts', () => {
  it('maps the daemon-status catalog to its empty stub for transcript builds', () => {
    const pairs = transcriptStubPairs();
    expect(pairs.length).toBeGreaterThan(0);
    expect(pairs.filter(([from]) => from === MODULE)).toEqual([[MODULE, STUB]]);
  });

  it('keeps both the catalog and its stub on disk', () => {
    const catalog = fileURLToPath(
      new URL('./daemon-status-messages.ts', import.meta.url),
    );
    const stub = fileURLToPath(
      new URL('./daemon-status-messages.transcript-stub.ts', import.meta.url),
    );
    expect(readFileSync(catalog, 'utf8')).toContain(
      'DAEMON_STATUS_MESSAGES_EN',
    );
    expect(readFileSync(stub, 'utf8')).toContain('DAEMON_STATUS_MESSAGES_EN');
  });
});

// jsdom computes no CSS cascade, so the visual promotion is pinned on the
// stylesheet source. The connection card keeps ONE DOM slot (moving it between
// slots remounted every unkeyed sibling and dropped focus); `order: -1` is what
// still makes it lead the grid while the daemon is unreachable.
describe('daemon status overview promotion', () => {
  it('promotes the connection card with a CSS order rule', () => {
    const css = readFileSync(
      fileURLToPath(
        new URL('./DaemonStatusDialog.module.css', import.meta.url),
      ),
      'utf8',
    );
    const rule = /\.connectionCardFirst\s*\{[^}]*\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule![0]).toMatch(/order:\s*-1\s*;/);
  });
});
