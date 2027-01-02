import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

// jsdom does not compute the cascade, so pin the stylesheet's source shape
// instead. `.detail` is `position: absolute`, and its containing block is
// App's `.bottomPanels` (`position: absolute; left: 0; right: 0` in
// App.module.css), which spans the footer — that is what keeps the card out
// of the viewport and fixes #16970. The card must therefore stay anchored to
// `.bottomPanels`: re-adding `position: relative` to `.panel` (a plausible
// "the card is absolute but the wrapper is not a positioning context"
// cleanup) silently re-anchors it to the fit-content pill and restores the
// clipping with every other test green. Re-basing the width on the viewport
// does the same in split view. `100%` is the footer's padding box — 40px
// wider than the composer's content column — so the card keeps its side
// gutter with `calc(100% - 40px)`, and the bridge band mirrors it.
const root = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./TodoPanel.module.css', import.meta.url)),
    'utf8',
  ),
);

interface Entry {
  at: string;
  selectors: string[];
  decls: string[];
}

// A formatter may wrap a long selector at a combinator.
const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Every enclosing at-rule, outermost first: a rule can be switched off from
    further out than its direct parent. */
function atRulesAround(rule: Rule): string {
  const chain: string[] = [];
  for (let node = rule.parent; node; node = node.parent) {
    if (node.type === 'atrule') {
      chain.unshift(`@${node.name} ${tidy(node.params)}`);
    }
  }
  return chain.join(' > ');
}

function declarations(rule: Rule): string[] {
  return (rule.nodes ?? [])
    .filter((node: ChildNode) => node.type !== 'comment')
    .map((node: ChildNode) =>
      node.type === 'decl'
        ? // A formatter may wrap a long value across lines.
          `${tidy(node.prop)}: ${tidy(node.value)}${node.important ? ' !important' : ''}`
        : // Nested rules would hide declarations from a flat reading.
          `<nested ${node.type}>`,
    );
}

function entries(matches: (selector: string) => boolean): Entry[] {
  const found: Entry[] = [];
  root.walkRules((rule) => {
    const selectors = rule.selectors.map(tidy);
    if (!selectors.some(matches)) return;
    found.push({
      at: atRulesAround(rule),
      selectors,
      decls: declarations(rule),
    });
  });
  return found;
}

const sorted = (list: Entry[]) =>
  [...list].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

describe('Todo detail tooltip layout contract', () => {
  it('keeps .panel out of the containing block of .detail', () => {
    // The whole of the rule, so a re-added `position: relative` (or any
    // other positioning declaration) fails here.
    expect(sorted(entries((selector) => selector === '.panel'))).toEqual([
      {
        at: '',
        selectors: ['.panel'],
        decls: [
          'width: fit-content',
          'max-width: min(100%, 560px)',
          'margin: 0 auto',
          'color: var(--muted-foreground)',
          'outline: none',
        ],
      },
    ]);
  });

  it('sizes the card to the column, not the viewport', () => {
    // The whole rule, at at-rule context `''`: an *added* `.detail` rule in
    // an @media (the override this stylesheet already carries for .summary)
    // would appear as a second entry and fail here, and a re-based width
    // fails the declaration list.
    const found = sorted(entries((selector) => selector === '.detail'));
    expect(found).toEqual([
      {
        at: '',
        selectors: ['.detail'],
        decls: [
          'position: absolute',
          'bottom: calc(100% + 8px)',
          'left: 50%',
          'z-index: 30',
          'display: flex',
          'width: min(560px, calc(100% - 40px))',
          'max-height: min(42vh, 360px)',
          'flex-direction: column',
          'gap: 8px',
          'padding: 14px 16px',
          'overflow-y: auto',
          'border: 1px solid color-mix(in srgb, var(--border) 80%, transparent)',
          'border-radius: 16px',
          'background: color-mix(in srgb, var(--background) 96%, transparent)',
          'box-shadow: 0 18px 42px color-mix(in srgb, #000 13%, transparent)',
          'opacity: 0',
          'pointer-events: none',
          'transform: translate(-50%, 6px)',
          'transition: opacity 120ms ease, transform 120ms ease',
          'backdrop-filter: blur(10px)',
        ],
      },
    ]);
    // The pre-#16970 width measured against the browser viewport, which a
    // split pane's overflow:hidden then clips. SameValueZero toContain with
    // an asymmetric matcher never matches, so this stays a real predicate.
    expect(
      found
        .flatMap((entry) => entry.decls)
        .some((decl) => /^width:\s*min\(560px,\s*calc\(100vw/.test(decl)),
    ).toBe(false);
  });

  it('bridges the 8px band between the bar and the card', () => {
    // The card floats 8px above the bar; a real pointer crosses that band on
    // the way from the pill to the card. The band is a pseudo-element of the
    // panel section (.detailHost marks the section while the card is
    // rendered — a status-only panel must not emit the band) and it must not
    // make the section a positioning context (see the .panel rule above), so
    // it resolves against .bottomPanels like the card does. The width
    // mirrors the card's gutter.
    expect(
      sorted(entries((selector) => selector === '.detailHost::after')),
    ).toEqual([
      {
        at: '',
        selectors: ['.detailHost::after'],
        decls: [
          "content: ''",
          'position: absolute',
          'left: 50%',
          'bottom: 100%',
          'width: min(560px, calc(100% - 40px))',
          'height: 8px',
          'transform: translateX(-50%)',
          'pointer-events: none',
        ],
      },
    ]);
    // The band must not re-attach to the bare panel (a status-only panel
    // would grow the invisible 8px strip again).
    expect(entries((selector) => selector === '.panel::after')).toEqual([]);
  });

  it('lifts the card on hover and focus-within, and the band on hover only', () => {
    // While the card is hidden, the band must pass clicks to the transcript,
    // and the card must stay out of the hit path. The band drops
    // :focus-within: a keyboard user never walks a pointer across the gap,
    // so a focus-held panel must not leave the strip armed.
    expect(
      sorted(
        entries(
          (selector) =>
            selector === '.panel:hover .detail' ||
            selector === '.panel:focus-within .detail',
        ),
      ),
    ).toEqual([
      {
        at: '',
        selectors: ['.panel:hover .detail', '.panel:focus-within .detail'],
        decls: [
          'opacity: 1',
          'pointer-events: auto',
          'transform: translate(-50%, 0)',
        ],
      },
    ]);
    // Hover-only: the band's sole state rule is the hover arm (the base
    // band is pinned in the "bridges the 8px band" case).
    expect(
      sorted(entries((selector) => selector === '.detailHost:hover::after')),
    ).toEqual([
      {
        at: '',
        selectors: ['.detailHost:hover::after'],
        decls: ['pointer-events: auto'],
      },
    ]);
    // A :focus-within band rule must not exist at all: a keyboard user
    // never walks a pointer across the gap, so a focus-held panel must not
    // leave the strip armed.
    expect(
      entries(
        (selector) =>
          selector.endsWith('::after') && selector.includes(':focus-within'),
      ),
    ).toEqual([]);
  });

  it('gives the clickable card its cursor from the module, not inline', () => {
    expect(
      sorted(entries((selector) => selector === '.detailClickable')),
    ).toEqual([
      { at: '', selectors: ['.detailClickable'], decls: ['cursor: pointer'] },
    ]);
  });
});
