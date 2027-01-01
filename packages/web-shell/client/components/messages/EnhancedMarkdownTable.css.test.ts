import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const css = postcss.parse(
  readFileSync(
    fileURLToPath(
      new URL('./EnhancedMarkdownTable.module.css', import.meta.url),
    ),
    'utf8',
  ),
);

function declarations(selector: string): Record<string, string> {
  const result: Record<string, string> = {};
  css.walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return;
    rule.walkDecls((decl) => {
      result[decl.prop] = decl.value;
    });
  });
  return result;
}

const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

function ruleDeclarations(rule: Rule): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of (rule.nodes ?? []) as ChildNode[]) {
    if (node.type === 'decl') {
      map.set(node.prop, tidy(node.value));
    }
  }
  return map;
}

function findRules(
  root: postcss.Root,
  selector: string,
): Array<Map<string, string>> {
  const matches: Array<Map<string, string>> = [];
  root.walkRules((rule) => {
    if (rule.selectors.map(tidy).includes(selector)) {
      matches.push(ruleDeclarations(rule));
    }
  });
  return matches;
}

describe('frozen table shadow direction', () => {
  it('keeps the overlay width in sync with its measured offset', () => {
    expect(declarations('.frozenColumnShadow').width).toBe('14px');
  });

  it('mirrors the seam overlap and fade in RTL', () => {
    expect(declarations('.frozenColumnShadow')).toMatchObject({
      transform: 'translateX(-1px)',
      background: 'linear-gradient(90deg, rgb(0 0 0 / 8%), rgb(0 0 0 / 0))',
    });
    expect(
      declarations(":global([dir='rtl']) .frozenColumnShadow"),
    ).toMatchObject({
      transform: 'translateX(1px)',
      background: 'linear-gradient(270deg, rgb(0 0 0 / 8%), rgb(0 0 0 / 0))',
    });
  });
});

describe('keyboard scroll padding', () => {
  it('keeps focused cells clear of the sticky header and action column', () => {
    expect(declarations('.scroller')).toMatchObject({
      '--action-column-width': '40px',
      'scroll-padding-block-start':
        'calc(40px * var(--web-shell-font-scale, 1))',
    });
    expect(
      tidy(declarations('.scroller')['scroll-padding-inline-start']!),
    ).toBe(
      'calc( var(--action-column-width) + var(--frozen-column-width, 0px) )',
    );
    expect(declarations('.headerCell').height).toBe(
      'calc(40px * var(--web-shell-font-scale, 1))',
    );
  });
});

describe('scroll-edge shadow contracts', () => {
  it('declares the fullscreen square-corner reset after the RTL radius rules', () => {
    // Both selectors are (0,2,0) in RTL fullscreen, so only source order can
    // settle the tie; an earlier reset leaves an 11px notch on a square scroller.
    const indexOfSelector = (selector: string): number => {
      let found = -1;
      let index = 0;
      css.walkRules((rule) => {
        if (rule.selectors.map(tidy).includes(selector)) found = index;
        index += 1;
      });
      expect(found).toBeGreaterThanOrEqual(0);
      return found;
    };

    const fullscreenStart = indexOfSelector(
      '.fullscreenTable .scrollEdgeStart',
    );
    const rtlStart = indexOfSelector(":global([dir='rtl']) .scrollEdgeStart");
    const rtlEnd = indexOfSelector(":global([dir='rtl']) .scrollEdgeEnd");
    expect(fullscreenStart).toBeGreaterThan(rtlStart);
    expect(fullscreenStart).toBeGreaterThan(rtlEnd);

    // Non-fullscreen RTL keeps its rounded bottom corner.
    expect(
      declarations(":global([dir='rtl']) .scrollEdgeStart")[
        'border-bottom-right-radius'
      ],
    ).toBe('11px');
    expect(
      declarations('.fullscreenTable .scrollEdgeStart')['border-radius'],
    ).toBe('0');
  });

  it('never hides a focused search field when the narrow container collapses it', () => {
    const rules: Array<{ selector: string; display?: string }> = [];
    css.walkRules((rule) => {
      const targetsField = rule.selectors.some((s) =>
        tidy(s).endsWith('.tableSearchField'),
      );
      if (!targetsField) return;
      const displayDecl = rule.nodes.find(
        (n) => n.type === 'decl' && n.prop === 'display',
      );
      if (displayDecl?.type === 'decl') {
        rules.push({
          selector: tidy(rule.selector),
          display: displayDecl.value,
        });
      }
    });
    const hidingIdx = rules.findIndex((r) => r.display === 'none');
    expect(hidingIdx).toBeGreaterThanOrEqual(0);
    // Avoid `:not(:has(...))` while still restoring visibility when focused via
    // a later, higher-specificity positive `:has(.tableSearchField:focus-within)`.
    expect(rules[hidingIdx]!.selector).not.toContain(':not(:has(');
    const restoreIdx = rules.findIndex(
      (r, index) =>
        index > hidingIdx &&
        r.display === 'inline-flex' &&
        r.selector.includes(':has(.tableSearchField:focus-within)'),
    );
    expect(restoreIdx).toBeGreaterThan(hidingIdx);
  });

  it('lets the clear-all pill shrink so the row summary keeps its width', () => {
    // The base rule must be shrinkable; the narrow container query later
    // switches it to an icon-only pill instead of starving the summary.
    const pill = findRules(css, '.activeFiltersClearButton')[0];
    expect(pill.get('flex-shrink')).toBe('1');
    expect(pill.get('min-width')).toBe('0');
    expect(
      findRules(css, '.activeFiltersClearLabel')[0].get('text-overflow'),
    ).toBe('ellipsis');
    // `.summary` first appears in a shared `.summary, .selection` rule, so pick
    // the standalone rule that actually carries the flex contract.
    const summary = findRules(css, '.summary').find((m) =>
      m.has('flex-shrink'),
    )!;
    expect(summary.get('flex-shrink')).toBe('0');
  });
});

describe('EnhancedMarkdownTable CSS contracts', () => {
  it('uses a 12px shell radius with matching 11px inner chrome corners and theme variables', () => {
    const shellRules = findRules(css, '.tableShell');
    expect(shellRules).toHaveLength(2);
    const shell = shellRules.find((decls) =>
      decls.has('--table-row-hover-bg'),
    )!;
    expect(shell).toBeDefined();
    expect(shell.get('border-radius')).toBe('12px');
    expect(shell.get('--table-row-hover-bg')).toContain('color-mix');
    expect(shell.get('--table-selected-border')).toBe(
      'var(--agent-blue-400, var(--agent-blue-500))',
    );
    expect(shell.get('--table-detail-bg')).toContain('color-mix');

    // The rotated stage's portal root is a sibling of the shell, so it must
    // declare the toolbar token itself or every var() read falls back.
    const expectedToolbarHeight = 'calc(38px * var(--web-shell-font-scale, 1))';
    const tokenScopes = shellRules.filter(
      (decls) => decls.get('--toolbar-height') === expectedToolbarHeight,
    );
    expect(tokenScopes).toHaveLength(1);
    expect(
      findRules(css, '.landscapePortalRoot').some(
        (decls) => decls.get('--toolbar-height') === expectedToolbarHeight,
      ),
    ).toBe(true);

    const toolbar = findRules(css, '.toolbar')[0]!;
    expect(toolbar.get('border-radius')).toBe('11px 11px 0 0');
    const scroller = findRules(css, '.scroller')[0]!;
    expect(scroller.get('border-radius')).toBe('0 0 11px 11px');
  });

  it('uses 14px-based scalable table typography with medium header weight and muted regular toolbar summary', () => {
    const table = findRules(css, '.table')[0]!;
    const compactFontSize = table
      .get('font-size')
      ?.replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')');
    expect(compactFontSize).toBe(
      'var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))',
    );

    const headerCells = findRules(css, '.headerCell');
    expect(
      headerCells.some((decls) => decls.get('font-weight') === '500'),
    ).toBe(true);

    const summaryRules = findRules(css, '.summary');
    expect(
      summaryRules.some((decls) => decls.get('font-weight') === '400'),
    ).toBe(true);
    expect(summaryRules.find((decls) => decls.has('color'))?.get('color')).toBe(
      'color-mix( in srgb, var(--secondary-foreground, var(--foreground)) 90%, var(--foreground) )',
    );
  });

  it('draws logical horizontal and vertical grid borders while clearing trailing edges', () => {
    for (const selector of ['.headerCell', '.cell']) {
      const declsList = findRules(css, selector);
      expect(
        declsList.some(
          (decls) =>
            decls.get('border-bottom') === '1px solid var(--border)' &&
            decls.get('border-inline-end') === '1px solid var(--border)',
        ),
      ).toBe(true);
    }

    for (const selector of [
      '.table thead > tr > :last-child',
      '.table tbody > tr > :last-child',
    ]) {
      const rules = findRules(css, selector);
      expect(rules).toHaveLength(1);
      expect(rules[0]?.get('border-inline-end')).toBe('0');
    }

    for (const selector of [
      '.table tbody:last-child > tr:last-child > .cell',
      '.table tbody:last-child > tr:last-child > .fillerCell',
      '.table tbody:last-child > tr:last-child > .detailCell',
    ]) {
      const rules = findRules(css, selector);
      expect(rules).toHaveLength(1);
      expect(rules[0]?.get('border-bottom')).toBe('0');
    }
  });

  it('styles hovered rows with the row hover variable and selected cells with card bg and 1px outline', () => {
    const selectedRules = findRules(css, '.selectedCell');
    expect(selectedRules).toHaveLength(1);
    expect(selectedRules[0]?.get('background')).toBe('var(--card)');
    expect(selectedRules[0]?.get('box-shadow')).toBe(
      'inset 0 0 0 1px var(--table-selected-border)',
    );

    const hoveredCellRules = findRules(css, 'tr:hover .cell');
    expect(hoveredCellRules).toHaveLength(1);
    expect(hoveredCellRules[0]?.get('background')).toBe(
      'var(--table-row-hover-bg)',
    );
  });
});
