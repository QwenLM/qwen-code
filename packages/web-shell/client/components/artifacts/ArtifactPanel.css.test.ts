/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

// jsdom does not compute the cascade, so pin the stylesheet's source shape
// instead. A turn with many edits renders one DiffView block per edit inside
// .diffPreview: each block must keep its natural height and the panel must
// scroll, otherwise the default flex-shrink: 1 squeezes every block into a
// few-pixel sliver. A write-then-edit turn renders the full-content block
// (.codeMirrorDiffWrap) first, then the per-edit blocks: the CodeMirror
// content contributes no natural height, so the block must carry its own
// real-height floor or it collapses while the pinned siblings overflow.
const css = readFileSync(
  fileURLToPath(new URL('./ArtifactPanel.module.css', import.meta.url)),
  'utf8',
);
const root = postcss.parse(css);

const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

function declarations(rule: Rule): string[] {
  return (rule.nodes ?? [])
    .filter((node: ChildNode) => node.type !== 'comment')
    .map((node: ChildNode) =>
      node.type === 'decl'
        ? `${node.prop}: ${node.value}${node.important ? ' !important' : ''}`
        : `<nested ${node.type}>`,
    );
}

function find(selector: string): Rule[] {
  const found: Rule[] = [];
  root.walkRules((rule) => {
    if (rule.selectors.map(tidy).includes(selector)) found.push(rule);
  });
  return found;
}

describe('ArtifactPanel review diff preview', () => {
  it('lets .diffPreview scroll vertically instead of clipping', () => {
    const rules = find('.diffPreview');
    expect(rules).toHaveLength(1);
    expect(declarations(rules[0]!)).toEqual([
      'border: 1px solid var(--border)',
      'overflow-y: auto',
      'overflow-x: hidden',
      'background: var(--muted, rgba(0, 0, 0, 0.03))',
      'min-height: 0',
      'flex: 1 1 0',
      'display: flex',
      'flex-direction: column',
    ]);
  });

  it('pins the per-edit blocks at natural height, excluding the full-content block', () => {
    const rules = find('.diffPreview > :not(.codeMirrorDiffWrap)');
    expect(rules).toHaveLength(1);
    expect(declarations(rules[0]!)).toEqual(['flex-shrink: 0']);
  });

  it('gives the full-content block a real height for the write-then-edit mixed list', () => {
    // The block renders first in a mixed list, then the pinned per-edit
    // blocks: on a zero basis it would absorb their overflow and collapse,
    // so it needs a basis and a floor; grow keeps a full-content-only panel
    // filling the box.
    const rules = find('.codeMirrorDiffWrap');
    expect(rules).toHaveLength(1);
    expect(declarations(rules[0]!)).toEqual([
      'min-width: 0',
      'min-height: 0',
      'flex: 1 1 0',
      'display: flex',
      'flex-direction: column',
    ]);
    const mixed = find('.diffPreview > .codeMirrorDiffWrap:not(:only-child)');
    expect(mixed).toHaveLength(1);
    expect(declarations(mixed[0]!)).toEqual([
      'min-height: 320px',
      'flex-basis: 320px',
    ]);
  });
});
