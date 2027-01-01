/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// jsdom computes no cascade and no layout, so the badge contrast and the
// attachment chip's truncation are pinned at the source.
const css = readFileSync(
  fileURLToPath(new URL('./SwarmPanel.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

function rule(selector: string): string {
  const start = css.indexOf(selector);
  expect(start, `${selector} rule`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start));
}

describe('SwarmPanel typed evidence badges', () => {
  it('mixes the fail accent toward the foreground so 10px text clears AA', () => {
    expect(rule(".evidencePill[data-evidence='fail']")).toMatch(
      /color:\s*color-mix\(in srgb, var\(--swarm-accent-err\) 75%, var\(--foreground\)\)/,
    );
  });
});

describe('SwarmPanel state pills', () => {
  it('mixes the done and error accents toward the foreground for AA', () => {
    expect(rule(".statePill[data-tone='done']")).toMatch(
      /color:\s*color-mix\(in srgb, var\(--swarm-accent-live\) 72%, var\(--foreground\)\)/,
    );
    expect(rule(".statePill[data-tone='error']")).toMatch(
      /color:\s*color-mix\(in srgb, var\(--swarm-accent-err\) 72%, var\(--foreground\)\)/,
    );
  });
});

describe('SwarmPanel open FAILs heading', () => {
  it('mixes the error accent toward the foreground so bold text clears AA', () => {
    expect(rule('.openFailsHeader')).toMatch(
      /color:\s*color-mix\(in srgb, var\(--swarm-accent-err\) 75%, var\(--foreground\)\)/,
    );
  });
});

describe('SwarmPanel attachment chip', () => {
  it('ellipsizes the filename instead of hard-clipping it', () => {
    const text = rule('.attachmentChipText');
    expect(text).toMatch(/min-width:\s*0/);
    expect(text).toMatch(/overflow:\s*hidden/);
    expect(text).toMatch(/text-overflow:\s*ellipsis/);
  });

  it('keeps the paperclip at its own size while the filename shrinks', () => {
    expect(rule('.attachmentChip > svg')).toMatch(/flex:\s*none/);
  });
});
