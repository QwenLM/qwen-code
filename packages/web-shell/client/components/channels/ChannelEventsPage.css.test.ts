/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type Declaration, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const root = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./ChannelEventsPage.module.css', import.meta.url)),
    'utf8',
  ),
);

const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

function atRules(node: Declaration | Rule): string[] {
  const chain: string[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'atrule') {
      chain.unshift(`@${parent.name} ${tidy(parent.params)}`);
    }
  }
  return chain;
}

function eventRowTemplates(): Array<{ at: string[]; value: string }> {
  const templates: Array<{ at: string[]; value: string }> = [];
  root.walkDecls('grid-template-columns', (decl) => {
    const parent = decl.parent;
    if (
      parent?.type !== 'rule' ||
      !parent.selectors.map(tidy).includes('.eventRow')
    ) {
      return;
    }
    templates.push({ at: atRules(decl), value: tidy(decl.value) });
  });
  return templates;
}

describe('ChannelEventsPage container layout contract', () => {
  it('makes pageBody an inline-size container', () => {
    const found = root.nodes.some(
      (node) =>
        node.type === 'rule' &&
        node.selectors.map(tidy).includes('.pageBody') &&
        node.nodes.some(
          (child) =>
            child.type === 'decl' &&
            child.prop === 'container-type' &&
            tidy(child.value) === 'inline-size',
        ),
    );
    expect(found).toBe(true);
  });

  it('keeps the compact event-row template inside an @container rule', () => {
    const templates = eventRowTemplates();
    expect(templates).toContainEqual({
      at: ['@container (max-width: 820px)'],
      value: 'max-content minmax(0, 1fr) max-content',
    });
    expect(
      templates.some((entry) => entry.at.some((at) => at.startsWith('@media'))),
    ).toBe(false);
  });

  it('reserves desktop target width and caps the actor only beside a target', () => {
    const desktop = eventRowTemplates().find(
      (entry) => entry.at.length === 0 && entry.value.startsWith('68px '),
    );
    expect(desktop?.value).toBe(
      '68px minmax(90px, max-content) max-content minmax(80px, max-content) minmax(8em, 1fr) fit-content(42%)',
    );

    const actorCaps: Record<string, string[]> = {
      '.actor': [],
      '.actorWithTarget': [],
    };
    root.walkDecls('max-width', (decl) => {
      const parent = decl.parent;
      if (parent?.type !== 'rule') return;
      for (const selector of parent.selectors.map(tidy)) {
        actorCaps[selector]?.push(tidy(decl.value));
      }
    });
    expect(actorCaps).toEqual({ '.actor': [], '.actorWithTarget': ['45%'] });
  });

  it('makes compact outcome, target and marker span the full row', () => {
    const rowSpans: Array<{ at: string[]; value: string }> = [];
    root.walkRules((rule) => {
      const selectors = rule.selectors.map(tidy);
      if (
        !['.outcome', '.target', '.marker'].every((s) => selectors.includes(s))
      ) {
        return;
      }
      rule.walkDecls('grid-column', (decl) => {
        rowSpans.push({ at: atRules(rule), value: tidy(decl.value) });
      });
    });
    expect(rowSpans).toContainEqual({
      at: ['@container (max-width: 820px)'],
      value: '1 / -1',
    });
  });
});
