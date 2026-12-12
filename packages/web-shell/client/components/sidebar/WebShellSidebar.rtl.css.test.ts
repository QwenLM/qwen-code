/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

describe('mobile and narrow drawer session layout in RTL', () => {
  const css = postcss.parse(
    readFileSync(
      new URL('./WebShellSidebar.module.css', import.meta.url),
      'utf8',
    ),
  );

  function collectRules(
    predicate: (rule: postcss.Rule, selector: string) => boolean,
  ): Array<{ selector: string; decls: Map<string, string> }> {
    const rules: Array<{ selector: string; decls: Map<string, string> }> = [];
    css.walkRules((rule) => {
      for (const selector of rule.selectors) {
        const normalized = selector.replace(/\s+/g, ' ').trim();
        if (!predicate(rule, normalized)) continue;
        const decls = new Map<string, string>();
        rule.walkDecls((decl) => {
          if (decl.parent === rule) decls.set(decl.prop, decl.value);
        });
        rules.push({ selector: normalized, decls });
      }
    });
    return rules;
  }

  const atRoot = (target: string) => (rule: postcss.Rule, sel: string) =>
    rule.parent?.type === 'root' && sel === target;

  // The touch row layout is keyed on one attribute carrying the drawer-OR-coarse
  // union, so these rules cover phones, tablets and narrow desktop drawers alike.
  const ACTION_SHEET = '.sidebar[data-action-sheet]';
  const ROW = '.sessionRow:not(.archivedRow)';
  const WIDE = `${ACTION_SHEET}:not([data-ultra-narrow])`;

  it('uses logical inline properties so status indicators, selection rows, and in-flow actions mirror cleanly in RTL', () => {
    const mobileRowPadding = collectRules(
      atRoot(`${WIDE} ${ROW}:not(.sessionTreeRow):not(.selectionRow)`),
    )[0];
    expect(mobileRowPadding?.decls.get('padding-inline-start')).toBe('16px');

    const mobileStatusSlot = collectRules(
      atRoot(`${WIDE} ${ROW}:not(.sessionTreeRow) .sessionStatusSlot`),
    )[0];
    expect(mobileStatusSlot?.decls.get('inset-inline-start')).toBe('1px');
    expect(mobileStatusSlot?.decls.get('width')).toBe('14px');

    const selectionRow = collectRules(
      atRoot(`${ACTION_SHEET} .sessionRow.selectionRow`),
    )[0];
    expect(selectionRow?.decls.get('padding-inline-start')).toBe('32px');
    expect(selectionRow?.decls.get('padding-inline-end')).toBe('8px');

    const mobileMetaSlot = collectRules(
      atRoot(`${ACTION_SHEET} ${ROW} .sessionMetaSlot`),
    )[0];
    expect(mobileMetaSlot?.decls.get('padding-inline-end')).toBe('0');

    const mobileActions = collectRules(
      atRoot(`.sidebar.mobileOpen ${ROW} .sessionActions`),
    )[0];
    expect(mobileActions?.decls.get('position')).toBe('static');
  });

  it('mirrors the ultra-narrow compact slot and the narrow drawer tree indent with logical properties', () => {
    // 200-280px embedded webview hosts keep 26px controls; the resting and the
    // hovered slot must agree or hovering shifts the row's own More button.
    for (const suffix of ['', ':hover']) {
      const ultra = collectRules(
        atRoot(
          `${ACTION_SHEET}[data-ultra-narrow] ${ROW}${suffix} .sessionMetaSlot`,
        ),
      )[0];
      expect(ultra, `ultra-narrow slot${suffix}`).toBeDefined();
      expect(ultra?.decls.get('padding-inline-end')).toBe('0');
      expect(ultra?.decls.get('height')).toBe('26px');
      expect(ultra?.decls.get('min-height')).toBe('26px');
    }

    const narrowIndent = collectRules(
      (_rule, sel) =>
        sel ===
        `.sidebar.mobileOpen[data-narrow] ${ROW}.sessionTreeRow[data-session-tree-depth='1']`,
    )[0];
    expect(narrowIndent?.decls.get('padding-inline-start')).toBe('42px');

    const narrowStatus = collectRules(
      (_rule, sel) =>
        sel ===
        `.sidebar.mobileOpen[data-narrow] ${ROW}.sessionTreeRow[data-session-tree-depth='1'] .sessionStatusSlot`,
    )[0];
    expect(narrowStatus?.decls.get('inset-inline-start')).toBe('32px');

    const compactToggle = collectRules(
      (_rule, sel) =>
        sel ===
        `.sidebar.mobileOpen[data-ultra-narrow] ${ROW} .sessionTreeToggle`,
    )[0];
    expect(compactToggle?.decls.get('padding-inline')).toBe('6px 4px');
  });

  it('keeps every touch-layout rule free of physical direction, shorthands included', () => {
    // Fail-closed on direction rather than listing physical longhands: an
    // 11-name denylist both misses `border-right-width`-style siblings and lets
    // an asymmetric `padding: 0 9px 0 0` through, and scanning only
    // [data-action-sheet] selectors leaves the root-level two-line, worktree and
    // secondary-metadata rules unscanned entirely.
    const physicalLonghand =
      /^(left|right|(margin|padding|border)-(left|right)(-.+)?|border-(top|bottom)-(left|right)-radius)$/;
    const directionalValue = /^(text-align|float|clear)$/;
    const boxShorthand =
      /^(margin|padding|inset|border-width|border-style|border-color|scroll-margin|scroll-padding)$/;

    /** Splits a value on top-level whitespace so `calc(...)` stays one token. */
    function parts(value: string): string[] {
      const out: string[] = [];
      let depth = 0;
      let current = '';
      for (const ch of value) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (depth === 0 && /\s/.test(ch)) {
          if (current) out.push(current);
          current = '';
          continue;
        }
        current += ch;
      }
      if (current) out.push(current);
      return out;
    }

    const offenders: string[] = [];
    let scanned = 0;
    const scan = (rule: postcss.Rule) => {
      scanned++;
      for (const decl of rule.nodes) {
        if (decl.type !== 'decl') continue;
        const { prop, value } = decl;
        const asymmetric =
          boxShorthand.test(prop) &&
          (() => {
            const p = parts(value);
            return p.length === 4 && p[1] !== p[3];
          })();
        if (
          !physicalLonghand.test(prop) &&
          !(
            directionalValue.test(prop) && /^(left|right)$/.test(value.trim())
          ) &&
          !asymmetric
        )
          continue;
        offenders.push(
          `${rule.selector.replace(/\s+/g, ' ')} { ${prop}: ${value} }`,
        );
      }
    };
    // Every family the touch session-row layout uses, not just the ones keyed
    // on the action-sheet attribute.
    const touchLayout =
      /data-action-sheet|data-ultra-narrow|data-narrow|mobileOpen|sessionRow|sessionMetaSlot|sessionSecondaryMeta|sessionWorktreeBadge/;
    css.walkRules((rule) => {
      if (touchLayout.test(rule.selector)) scan(rule);
    });
    css.walkAtRules('media', (media) => {
      if (!/pointer:\s*coarse/.test(media.params)) return;
      media.walkRules((rule) => {
        if (rule.parent === media && !touchLayout.test(rule.selector))
          scan(rule);
      });
    });
    expect(scanned).toBeGreaterThan(60);
    expect(offenders).toEqual([]);
  });
});
