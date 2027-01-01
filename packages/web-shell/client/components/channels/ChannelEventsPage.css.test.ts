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
  it('leaves containment to the shared named panel-body container', () => {
    const pageBody = root.nodes.find(
      (node) =>
        node.type === 'rule' && node.selectors.map(tidy).includes('.pageBody'),
    );
    expect(pageBody?.type).toBe('rule');
    if (pageBody?.type !== 'rule') return;
    const containerProps: string[] = [];
    pageBody.walkDecls(/^container/, (decl) => {
      containerProps.push(decl.prop);
    });
    expect(containerProps).toEqual([]);
  });

  it('keeps the compact event-row template on the named panel-body container', () => {
    const templates = eventRowTemplates();
    expect(templates).toContainEqual({
      at: ['@container panel-body (max-width: 820px)'],
      value: 'max-content minmax(0, 1fr) max-content',
    });
    expect(
      templates.some((entry) =>
        entry.at.some((at) => /^@container\s*\(/.test(at)),
      ),
    ).toBe(false);
    expect(
      templates.some((entry) => entry.at.some((at) => at.startsWith('@media'))),
    ).toBe(false);
  });

  it('tints the failure bucket regardless of outcome spelling', () => {
    const tinted = new Set<string>();
    const attributeSelectors = new Set<string>();
    root.walkDecls('color', (decl) => {
      const parent = decl.parent;
      if (
        parent?.type !== 'rule' ||
        tidy(decl.value) !== 'var(--destructive)'
      ) {
        return;
      }
      for (const selector of parent.selectors.map(tidy)) {
        if (selector.startsWith('.outcome')) tinted.add(selector);
      }
    });
    root.walkRules((rule) => {
      for (const selector of rule.selectors.map(tidy)) {
        if (selector.startsWith('.outcome[')) attributeSelectors.add(selector);
      }
    });
    expect([...tinted].sort()).toEqual([".outcome[data-result='failed']"]);
    expect([...attributeSelectors].sort()).toEqual([
      ".outcome[data-result='failed']",
    ]);
  });

  it('lets channel and type badges grow so scaled text is not clipped', () => {
    const declarations: Record<string, Record<string, string>> = {};
    root.walkRules((rule) => {
      for (const selector of rule.selectors.map(tidy)) {
        if (selector !== '.channel' && selector !== '.type') continue;
        rule.walkDecls((decl) => {
          declarations[selector] ??= {};
          declarations[selector][decl.prop] = tidy(decl.value);
        });
      }
    });
    expect(declarations['.channel']).toMatchObject({
      display: 'block',
      height: 'auto',
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
    });
    expect(declarations['.type']).toMatchObject({
      height: 'auto',
      'white-space': 'nowrap',
    });
  });

  it('keeps hints on their own full-width row with muted text', () => {
    const declarations: Record<string, string> = {};
    root.walkRules((rule) => {
      if (!rule.selectors.map(tidy).includes('.hint')) return;
      rule.walkDecls((decl) => {
        declarations[decl.prop] = tidy(decl.value);
      });
    });
    expect(declarations).toMatchObject({
      'grid-column': '1 / -1',
      color: 'var(--muted-foreground)',
      'overflow-wrap': 'anywhere',
    });
  });

  it('uses a neutral cause color for filtered errors', () => {
    const colors: Record<string, string> = {};
    root.walkDecls('color', (decl) => {
      const parent = decl.parent;
      if (parent?.type !== 'rule') return;
      for (const selector of parent.selectors.map(tidy)) {
        if (selector === '.error' || selector === '.errorMuted') {
          colors[selector] = tidy(decl.value);
        }
      }
    });
    expect(colors).toEqual({
      '.error': 'var(--destructive)',
      '.errorMuted': 'var(--muted-foreground)',
    });
  });

  it('wraps long outcomes and markers instead of clipping', () => {
    const declarations: Record<string, Record<string, string>> = {};
    root.walkRules((rule) => {
      for (const selector of rule.selectors.map(tidy)) {
        if (
          selector !== '.outcome' &&
          selector !== '.marker' &&
          selector !== '.markerCode'
        ) {
          continue;
        }
        rule.walkDecls((decl) => {
          declarations[selector] ??= {};
          declarations[selector][decl.prop] = tidy(decl.value);
        });
      }
    });
    expect(declarations['.outcome']).toMatchObject({
      'white-space': 'normal',
      'overflow-wrap': 'anywhere',
    });
    expect(declarations['.marker']).toMatchObject({
      'flex-wrap': 'wrap',
      'overflow-wrap': 'anywhere',
    });
    expect(declarations['.markerCode']).toMatchObject({
      'max-width': '100%',
      'white-space': 'normal',
      'overflow-wrap': 'anywhere',
    });
  });

  it('reserves desktop target width and lets the actor yield only beside a target', () => {
    const desktop = eventRowTemplates().find(
      (entry) => entry.at.length === 0 && entry.value.startsWith('68px '),
    );
    expect(desktop?.value).toBe(
      '68px minmax(90px, max-content) max-content minmax(80px, max-content) minmax(8em, 1fr) fit-content(42%)',
    );

    const declarations: Record<string, Record<string, string[]>> = {
      '.actor': { 'max-width': [], 'flex-shrink': [], 'min-width': [] },
      '.actorWithTarget': {
        'max-width': [],
        'flex-shrink': [],
        'min-width': [],
      },
    };
    root.walkDecls(/^(max-width|flex-shrink|min-width)$/, (decl) => {
      const parent = decl.parent;
      if (parent?.type !== 'rule') return;
      for (const selector of parent.selectors.map(tidy)) {
        declarations[selector]?.[decl.prop]?.push(tidy(decl.value));
      }
    });
    expect(declarations).toEqual({
      '.actor': { 'max-width': [], 'flex-shrink': [], 'min-width': ['0'] },
      '.actorWithTarget': {
        'max-width': [],
        'flex-shrink': ['9999'],
        'min-width': ['min(5em, 40%)'],
      },
    });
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
      at: ['@container panel-body (max-width: 820px)'],
      value: '1 / -1',
    });
  });
});
