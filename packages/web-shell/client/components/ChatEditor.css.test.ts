import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';

// jsdom does not compute the cascade, so pin the stylesheet's source shape
// instead. The Plan chip's close mark is stacked over the Plan icon and the
// two trade places through opacity alone, so one stray rule is enough to show
// the mark at rest, to hide both, or to leave a chip too narrow for its label
// as a bare × that names nothing.
const root = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./ChatEditor.module.css', import.meta.url)),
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
        ? `${node.prop}: ${node.value}${node.important ? ' !important' : ''}`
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

// None of these rules depends on source order, so neither does the comparison.
const sorted = (list: Entry[]) =>
  [...list].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

const namesChipPart = (selector: string) =>
  /\.planChip(Close|Icon)\b/.test(selector);
const ICON = '.planChipIcon > :not(.planChipClose)';

describe('Plan chip close mark', () => {
  it('is styled by exactly these rules', () => {
    // The whole of every rule that names a part of the chip, so an override,
    // an extra selector in a list, a guard that excludes a disabled chip, a
    // reveal that leaves its media block, a dropped size reset or an
    // `!important` all fail here.
    expect(sorted(entries(namesChipPart))).toEqual(
      sorted([
        { at: '', selectors: ['.planChipIcon'], decls: ['position: relative'] },
        {
          at: '',
          selectors: ['.planChipIcon > .planChipClose'],
          decls: [
            'position: absolute',
            'inset: 0',
            'display: inline-flex',
            // `.toolBtnModeIcon > span` would otherwise pin the mark to 14px.
            'width: auto',
            'height: auto',
            'align-items: center',
            'justify-content: center',
            'opacity: 0',
          ],
        },
        {
          at: '',
          selectors: ['.planChipIcon > .planChipClose svg'],
          decls: ['width: 12px', 'height: 12px'],
        },
        // Not limited to a chip that is not busy: it is inert for the length
        // of the request its own click starts.
        {
          at: '',
          selectors: [`.planChip:focus-visible ${ICON}`],
          decls: ['opacity: 0'],
        },
        {
          at: '',
          selectors: ['.planChip:focus-visible .planChipClose'],
          decls: ['opacity: 1'],
        },
        // A touch browser keeps :hover on the last thing tapped.
        {
          at: '@media (hover: hover)',
          selectors: [`.planChip:hover ${ICON}`],
          decls: ['opacity: 0'],
        },
        {
          at: '@media (hover: hover)',
          selectors: ['.planChip:hover .planChipClose'],
          decls: ['opacity: 1'],
        },
        // Shown without hover only beside the label.
        {
          at: '@media (hover: none)',
          selectors: [`.planChip[data-labelled] ${ICON}`],
          decls: ['opacity: 0'],
        },
        {
          at: '@media (hover: none)',
          selectors: ['.planChip[data-labelled] .planChipClose'],
          decls: ['opacity: 1'],
        },
        // Forced colours repaint a masked background away.
        {
          at: '@media (forced-colors: active)',
          selectors: ['.planChipIcon > span:not(.planChipClose)'],
          decls: ['forced-color-adjust: none', 'background: ButtonText'],
        },
      ]),
    );
  });

  it('is not shown or hidden by a rule that reaches it without naming it', () => {
    // The mark is a span inside `.toolBtnModeIcon` inside `.planChip`, so a
    // rule written for either of those can reach it too. This cannot see a
    // rule that names neither.
    const reachesIt = (selector: string) =>
      !namesChipPart(selector) &&
      /\.planChip\b|\.toolBtnModeIcon\b/.test(selector);
    const hiding = entries(reachesIt).filter((entry) =>
      entry.decls.some((decl) => /^(opacity|visibility):/.test(decl)),
    );
    expect(hiding).toEqual([]);
  });

  it('keys its busy cursor on aria-disabled, never on the native attribute', () => {
    // A focused button that becomes natively disabled loses focus to the body,
    // so the chip is only ever inert; a `:disabled` rule would never match.
    // The markup side of that decision is pinned in ChatEditor.test.tsx.
    // State selectors on the chip itself, not on something inside it.
    const onChip = entries((selector) =>
      /^\.planChip(\[|:)[^ ]*$/.test(selector),
    );
    expect(onChip).toEqual([
      {
        at: '',
        selectors: [".planChip[aria-disabled='true']"],
        decls: ['cursor: default'],
      },
    ]);
  });

  it('keeps its hover tint over the generic toolbar hover', () => {
    // It ties the generic toolbar hover on specificity and wins only by coming
    // later, so the shorter `.toolBtn.planChip:hover` would lose to it.
    const line = (rule: Rule) => rule.source?.start?.line ?? 0;
    let generic = 0;
    let tint = 0;
    root.walkRules((rule) => {
      const selectors = rule.selectors.map(tidy);
      if (
        selectors.includes('.toolBtn:not(:disabled):not([data-disabled]):hover')
      ) {
        generic = line(rule);
      }
      if (selectors.some((entry) => entry.startsWith('.toolBtn.planChip'))) {
        tint = line(rule);
        expect(selectors).toEqual(['.toolBtn.planChip:not(:disabled):hover']);
      }
    });
    expect(generic).toBeGreaterThan(0);
    expect(tint).toBeGreaterThan(generic);
  });
});

describe('Composer tag trailing inset', () => {
  // The label and value carry no trailing padding of their own, and the remove
  // button closes the chip when the tag has one. A chip whose tag is not
  // removable has no such button, so it ends on `.tagContent`, which is the box
  // that has to carry the inset itself (issue #11997). Moving the inset onto
  // the text, or dropping this rule, is what the pair of assertions below
  // rules out.
  it('puts the inset on the content box that ends the chip', () => {
    expect(
      sorted(entries((selector) => selector === '.tagContent:last-child')),
    ).toEqual([
      {
        at: '',
        selectors: ['.tagContent:last-child'],
        decls: ['padding-inline-end: 7px'],
      },
    ]);
  });

  it('leaves the text boxes without trailing padding of their own', () => {
    const inlinePaddings = entries((selector) =>
      /^\.tag(Label|Value)$/.test(selector),
    )
      .map((entry) =>
        entry.decls.find((decl) => decl.startsWith('padding-inline:')),
      )
      .filter((decl): decl is string => decl !== undefined);
    expect(inlinePaddings).toEqual([
      'padding-inline: 7px 0',
      'padding-inline: 0.5ch 0',
    ]);
  });

  it('keeps the vertical half of the chip padding on both text boxes', () => {
    const blockPaddings = entries((selector) =>
      /^\.tag(Label|Value)$/.test(selector),
    )
      .map((entry) =>
        entry.decls.find((decl) => decl.startsWith('padding-block:')),
      )
      .filter((decl): decl is string => decl !== undefined);
    expect(blockPaddings).toEqual(['padding-block: 3px', 'padding-block: 3px']);
  });
});

describe('Model picker labels', () => {
  it('wraps long model names so distinguishing suffixes remain visible', () => {
    expect(
      entries((selector) => selector === '.dropdownCheck .dropdownItemLabel'),
    ).toEqual([
      {
        at: '',
        selectors: ['.dropdownCheck .dropdownItemLabel'],
        decls: ['overflow-wrap: anywhere', 'white-space: normal'],
      },
    ]);
  });
});

describe('Model picker desktop fit', () => {
  // The formatter wraps both the :not() guard and the min() values, so compare
  // selectors without whitespace and declarations with collapsed whitespace.
  const squeeze = (selector: string) => selector.replace(/\s+/g, '');
  const normalize = (entry: Entry) => ({
    ...entry,
    selectors: entry.selectors.map(squeeze),
    decls: entry.decls.map((decl) =>
      decl.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')'),
    ),
  });
  const anchoredPicker = (selector: string) =>
    selector.includes('[data-web-shell-toolbar-popover]') &&
    selector.includes('[data-web-shell-model-picker]');
  const desktopOnly = squeeze(
    ':global([data-web-shell-toolbar-popover][data-web-shell-model-picker]:not([data-web-shell-compact-overlay]))',
  );
  const floor = squeeze(
    ':global([data-web-shell-toolbar-popover][data-web-shell-model-picker])',
  );

  it('grows the anchored picker to its widest row inside a capped range', () => {
    expect(
      entries((selector) => squeeze(selector) === desktopOnly).map(normalize),
    ).toEqual([
      {
        at: '',
        selectors: [desktopOnly],
        decls: [
          'width: max-content',
          'min-width: 280px',
          'max-width: min(500px, var(--radix-popover-content-available-width, 500px), calc(100vw - 16px))',
        ],
      },
    ]);
  });

  it('lets the anchored list use the height above the trigger', () => {
    const selector = `${desktopOnly}.dropdownCheck`;
    expect(
      entries((candidate) => squeeze(candidate) === selector).map(normalize),
    ).toEqual([
      {
        at: '',
        selectors: [selector],
        decls: [
          'max-height: min(420px, var(--radix-popover-content-available-height, 420px))',
        ],
      },
    ]);
  });

  it('keeps the compact overlay on the fixed floor', () => {
    const anchored = entries(anchoredPicker).map(normalize);
    expect(anchored.filter((entry) => entry.selectors.includes(floor))).toEqual(
      [
        {
          at: '',
          selectors: [floor],
          decls: ['width: 280px', 'padding: 8px', 'gap: 0'],
        },
      ],
    );
    // Dropping the guard would widen the VS Code companion's picker too, where
    // the shared-prefix rows are meant to wrap.
    const widening = anchored.filter((entry) =>
      entry.decls.includes('width: max-content'),
    );
    expect(widening.length).toBeGreaterThan(0);
    for (const entry of widening) {
      for (const selector of entry.selectors) {
        expect(selector).toContain(':not([data-web-shell-compact-overlay])');
      }
    }
  });
});

describe('Model sheet touch floor', () => {
  // The sheet also stands in for the popover in narrow desktop windows, so
  // every sizing rule it carries must stay behind the same pointer query the
  // search field is gated on in JS. Restating the query here would let the two
  // drift apart silently; hoisting a rule out of the block would size a
  // mouse-driven window for touch.
  const sizing = entries(
    (selector) =>
      selector.includes('[data-web-shell-model-sheet]') &&
      !selector.endsWith('.dropdownItemLabel'),
  ).filter((entry) =>
    entry.decls.some((decl) =>
      /^(min-height|min-width|inset-block):/.test(decl),
    ),
  );

  it('has sizing rules to gate', () => {
    expect(sizing.length).toBeGreaterThan(0);
  });

  it('keeps every sizing rule inside the shared touch query', () => {
    expect(sizing.map((entry) => entry.at)).toEqual(
      sizing.map(() => `@media ${TOUCH_COMPOSER_QUERY}`),
    );
  });

  it('covers the rows, action buttons, and effort slider controls', () => {
    const selectors = sizing.flatMap((entry) => entry.selectors).join(' ');
    for (const marker of [
      '.dropdownItem',
      '.effortSliderWrap',
      '[data-web-shell-effort-range]',
      '.effortStopBtn',
      '[data-web-shell-model-sheet-retry]',
      '[data-web-shell-model-sheet-done]',
    ]) {
      expect(selectors).toContain(marker);
    }
  });
});

describe('Mode sheet touch floor', () => {
  const sizing = entries(
    (selector) =>
      selector.includes('[data-web-shell-mode-sheet]') &&
      !selector.endsWith('.dropdownItemLabel') &&
      !selector.endsWith('.dropdownItemDesc'),
  ).filter((entry) =>
    entry.decls.some((decl) => /^(min-height|min-width):/.test(decl)),
  );

  it('keeps every mode sheet sizing rule inside the shared touch query', () => {
    expect(sizing.length).toBeGreaterThan(0);
    expect(sizing.map((entry) => entry.at)).toEqual(
      sizing.map(() => `@media ${TOUCH_COMPOSER_QUERY}`),
    );
    const selectors = sizing.flatMap((entry) => entry.selectors).join(' ');
    expect(selectors).toContain('.dropdownItem');
    expect(selectors).toContain('[data-web-shell-mode-sheet-done]');
  });

  it('preserves destructive warning styling for danger mode rows inside the mode sheet', () => {
    const dangerEntries = entries(
      (selector) =>
        selector.includes('[data-web-shell-mode-sheet]') &&
        selector.includes('.dropdownItemDanger'),
    );
    const selectors = dangerEntries.flatMap((entry) => entry.selectors);
    expect(selectors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('.dropdownItemIcon'),
        expect.stringContaining('.dropdownItemLabel'),
        expect.stringContaining('.dropdownItemDesc'),
      ]),
    );
    for (const entry of dangerEntries) {
      expect(entry.decls).toContain('color: var(--destructive)');
    }
  });
});

describe('Mobile expanded editor keyboard clearance', () => {
  it('caps the dialog height to the visible viewport above the keyboard', () => {
    // The whole rule: a dropped inset term, a stray override or a moved
    // guard would let the expanded textarea fall back behind the iOS
    // software keyboard, which overlays without resizing the layout
    // viewport. Whitespace is normalized because the formatter may wrap
    // the long min()/calc() value.
    const found = entries(
      (selector) => selector === '.mobileExpandedEditor',
    ).map((entry) => ({
      ...entry,
      decls: entry.decls.map((decl) =>
        decl.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')'),
      ),
    }));
    expect(found).toEqual([
      {
        at: '',
        selectors: ['.mobileExpandedEditor'],
        decls: [
          'display: flex',
          'width: calc(100% - 16px)',
          'max-width: 720px',
          'height: min(85dvh, calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px) - 16px))',
          'max-height: 100%',
          'flex-direction: column',
          'padding: 12px',
          'gap: 8px',
        ],
      },
    ]);
  });
});

describe('Compact git badge visibility', () => {
  it('hides .gitBranchBadgeDot by default and shows it in compact chips', () => {
    expect(entries((selector) => selector === '.gitBranchBadgeDot')).toEqual([
      {
        at: '',
        selectors: ['.gitBranchBadgeDot'],
        decls: expect.arrayContaining(['display: none']),
      },
    ]);

    expect(
      entries(
        (selector) =>
          selector === ".gitBranchBadgeDot[data-compact='true']" ||
          selector === ".gitBranchBadgeDot[data-details-collapsed='true']" ||
          selector === '.gitBranchChipCompact .gitBranchBadgeDot',
      ),
    ).toEqual([
      {
        at: '',
        selectors: [
          ".gitBranchBadgeDot[data-compact='true']",
          ".gitBranchBadgeDot[data-details-collapsed='true']",
          '.gitBranchChipCompact .gitBranchBadgeDot',
        ],
        decls: ['display: block'],
      },
    ]);
  });
});

describe('Mobile new-session controls row', () => {
  it('renders ellipsis-capable block labels and preserves the keyboard attachments cap', () => {
    // `.toolBtnText` uses `display: inline-flex` in the default toolbar, which
    // prevents CSS ellipsis on direct text nodes in WebKit and Chromium.
    expect(
      entries(
        (selector) =>
          selector ===
          '.editorShell[data-web-shell-mobile-composer] .mobileControlsRow .toolBtnText',
      ),
    ).toEqual([
      {
        at: '',
        selectors: [
          '.editorShell[data-web-shell-mobile-composer] .mobileControlsRow .toolBtnText',
        ],
        decls: [
          'display: block',
          'min-width: 0',
          'flex: 1 1 auto',
          'overflow: hidden',
          'text-overflow: ellipsis',
          'white-space: nowrap',
        ],
      },
    ]);

    expect(
      entries(
        (selector) =>
          selector ===
          '.editorShell[data-web-shell-mobile-composer] .container:has(.mobileControlsRow) .attachments',
      ),
    ).toEqual([
      {
        at: '',
        selectors: [
          '.editorShell[data-web-shell-mobile-composer] .container:has(.mobileControlsRow) .attachments',
        ],
        decls: ['min-height: 56px'],
      },
    ]);

    // The composer height cap must not squeeze the row below its 44px touch
    // floor: overflow-x:auto zeroes the automatic minimum block size.
    expect(entries((selector) => selector === '.mobileControlsRow')).toEqual([
      {
        at: '',
        selectors: ['.mobileControlsRow'],
        decls: [
          'display: flex',
          'align-items: center',
          'gap: 4px',
          'min-width: 0',
          'max-width: 100%',
          'flex-wrap: nowrap',
          'flex: 0 0 auto',
          'min-height: 44px',
          'overflow-x: auto',
          'scrollbar-width: none',
        ],
      },
    ]);

    expect(
      entries(
        (selector) =>
          selector ===
          '.editorShell[data-web-shell-mobile-composer] .container:has(.mobileControlsRow)',
      ),
    ).toEqual([
      {
        at: '',
        selectors: [
          '.editorShell[data-web-shell-mobile-composer] .container:has(.mobileControlsRow)',
        ],
        decls: ['--chat-editor-attachments-max-height: 96px'],
      },
    ]);

    expect(
      entries(
        (selector) =>
          selector ===
          '.editorShell[data-web-shell-mobile-composer] .mobileControlsRow .dropdownWrapper:has(.modeToolBtn):not(:last-child)',
      ),
    ).toEqual([
      {
        at: '',
        selectors: [
          '.editorShell[data-web-shell-mobile-composer] .mobileControlsRow .dropdownWrapper:has(.modeToolBtn):not(:last-child)',
        ],
        decls: ['flex-shrink: 0', 'max-width: 48%'],
      },
    ]);

    // jsdom's nwsapi selector engine throws on `:has(~ ...)` when
    // getComputedStyle walks up to <html>; keep sibling checks `:has(~`-free.
    expect(entries((selector) => /:has\(\s*~/.test(selector))).toEqual([]);

    // `.mobileControlsRow .dropdownWrapper` ties `.dropdownWrapper:not(.dropdownWrapperCompact)`
    // on specificity (0,4,0), so it must appear later in source order to keep
    // its 44px touch target floor.
    const allSelectors: string[] = [];
    root.walkRules((rule) => {
      for (const selector of rule.selectors) allSelectors.push(tidy(selector));
    });
    const genericIndex = allSelectors.indexOf(
      '.editorShell[data-web-shell-mobile-composer] .dropdownWrapper:not(.dropdownWrapperCompact)',
    );
    const controlsRowIndex = allSelectors.indexOf(
      '.editorShell[data-web-shell-mobile-composer] .mobileControlsRow .dropdownWrapper',
    );
    expect(genericIndex).toBeGreaterThan(-1);
    expect(controlsRowIndex).toBeGreaterThan(genericIndex);
  });
});

describe('Composer shell alignment and compact icon contrast', () => {
  it('keeps top-level rules free of native CSS nesting for jsdom CSSOM', () => {
    const topLevelNested: string[] = [];
    for (const node of root.nodes) {
      if (node.type !== 'rule') continue;
      node.walkRules((nested) => {
        topLevelNested.push(
          `${tidy(node.selector)} -> ${tidy(nested.selector)}`,
        );
      });
    }
    expect(topLevelNested).toEqual([]);
  });

  it('raises compact mode/model icon contrast while preserving danger mode', () => {
    const contrastRules = entries((selector) =>
      selector.includes('.toolBtnCompact'),
    ).filter((entry) =>
      entry.decls.some((decl) => decl.startsWith('color: color-mix(')),
    );
    expect(contrastRules).toEqual([
      {
        at: '',
        selectors: [
          ".editorShell[data-web-shell-composer-variant='default'] :is(.modeToolBtn:not(.modeToolBtnDanger), .modelToolBtn) .toolBtnText",
          ".editorShell[data-web-shell-composer-variant='default'] :is(.modeToolBtn:not(.modeToolBtnDanger), .modelToolBtn).toolBtnCompact",
        ],
        decls: [
          'color: color-mix(in srgb, var(--foreground) 76%, var(--background))',
        ],
      },
    ]);

    const compactHoverRules = entries(
      (selector) =>
        selector.includes('.toolBtnCompact') && selector.includes(':hover'),
    );
    expect(compactHoverRules).toEqual([
      {
        at: '',
        selectors: [
          ".editorShell[data-web-shell-composer-variant='default'] :is(.modeToolBtn:not(.modeToolBtnDanger), .modelToolBtn).toolBtnCompact:not( :disabled ):not([data-disabled]):hover",
        ],
        decls: ['color: var(--chat-editor-text-primary)'],
      },
    ]);
  });

  it('reserves 88px for 2 idle touch actions and 132px when collapse is present', () => {
    const idleArea = entries(
      (selector) => selector === '& ~ .inputRow .editorArea',
    );
    expect(idleArea).toEqual([
      {
        at: '@container (min-width: 270px)',
        selectors: ['& ~ .inputRow .editorArea'],
        decls: ['margin-inline-end: 88px'],
      },
    ]);

    const idlePlaceholder = entries((selector) =>
      selector.endsWith('.editorArea .mobileTextarea::placeholder'),
    );
    expect(idlePlaceholder).toEqual([
      {
        at: '@container (min-width: 270px)',
        selectors: [
          ".editorShell .mobileEditingActions[data-idle='true']:not([data-focus-visible='true']) ~ .inputRow .editorArea .mobileTextarea::placeholder",
        ],
        decls: ['white-space: nowrap', 'text-overflow: ellipsis'],
      },
    ]);

    const collapseArea = entries(
      (selector) =>
        selector ===
        "&[data-has-collapse-composer='true'] ~ .inputRow .editorArea",
    );
    expect(collapseArea).toEqual([
      {
        at: '@container (min-width: 270px)',
        selectors: [
          "&[data-has-collapse-composer='true'] ~ .inputRow .editorArea",
        ],
        decls: ['margin-inline-end: 132px'],
      },
    ]);

    const idleHitReset = entries(
      (selector) => selector === '& .mobileEditingActionBtn::before',
    );
    expect(idleHitReset).toEqual([
      {
        at: '@container (min-width: 270px)',
        selectors: ['& .mobileEditingActionBtn::before'],
        decls: ['inset: -4px 0'],
      },
    ]);
  });
});

describe('Shell mode visual state', () => {
  it('styles the warning frame and monospace input with exactly these rules', () => {
    const shellEntries = entries((selector) =>
      selector.includes('[data-web-shell-shell-mode]'),
    ).map((entry) => ({
      ...entry,
      decls: entry.decls.map(tidy),
    }));
    expect(sorted(shellEntries)).toEqual(
      sorted([
        {
          at: '',
          selectors: [
            '.editorShell[data-web-shell-shell-mode] .container:not([data-image-drag-active]) .content',
            '.editorShell[data-web-shell-shell-mode] .container:focus-within:not([data-image-drag-active]) .content',
          ],
          decls: [
            'border-color: color-mix(in srgb, var(--warning-color) 72%, transparent)',
            'background: color-mix( in srgb, var(--warning-color) 7%, var(--chat-editor-bg-primary) )',
          ],
        },
        {
          at: '',
          selectors: [
            '.editorShell[data-web-shell-shell-mode] .editorArea :global(.cm-content)',
            '.editorShell[data-web-shell-shell-mode] .mobileTextarea',
            '.editorShell[data-web-shell-shell-mode] .mobileExpandedTextarea',
            '.mobileExpandedEditor[data-web-shell-shell-mode] .mobileExpandedTextarea',
          ],
          decls: ['font-family: var(--font-mono, ui-monospace, monospace)'],
        },
      ]),
    );
  });
});
describe('Composer font-scale contract', () => {
  const single = (selector: string) =>
    entries((candidate) => candidate === selector)[0]?.decls ?? [];
  const normalized = (selector: string) =>
    single(selector).map(tidy).join('; ');

  it('scales the attachments cap on the declaration the strip actually reads', () => {
    // Put the scale on the variable .container declares: a scaled fallback
    // inside .attachments' var() is dead because .container always sets it.
    expect(normalized('.container')).toMatch(
      /--chat-editor-attachments-max-height:\s*calc\(\s*136px \* var\(--web-shell-font-scale, 1\)\s*\)/,
    );
    expect(single('.attachments')).toContain(
      'max-height: var(--chat-editor-attachments-max-height, 136px)',
    );
  });

  it('keeps the iOS anti-zoom floor on both composer textareas', () => {
    for (const selector of ['.mobileTextarea', '.mobileExpandedTextarea']) {
      expect(
        { [selector]: single(selector) },
        `${selector} must keep the 16px floor`,
      ).toEqual({
        [selector]: expect.arrayContaining([
          'font-size: max(16px, var(--web-shell-text-base, 14px))',
        ]),
      });
    }
  });

  it('pins the at-tab scroll chevron to the token and keeps its 22px box', () => {
    const last = entries((candidate) => candidate === '.atTabScrollButton').at(
      -1,
    );
    expect(last?.decls).toEqual(
      expect.arrayContaining([
        'width: 22px',
        'padding: 0',
        'font-size: var(--web-shell-text-lg, 16px)',
        'line-height: 1',
      ]),
    );
  });

  it('truncates the upload caption on its own text box inside the scaled thumbnail', () => {
    expect(single('.imageThumb')).toEqual(
      expect.arrayContaining([
        'width: calc(48px * var(--web-shell-font-scale, 1))',
        'height: calc(48px * var(--web-shell-font-scale, 1))',
      ]),
    );
    const caption = normalized('.imageUploadStatus');
    expect(caption).toContain(
      'font-size: min(var(--web-shell-text-3xs, 10px), 12px)',
    );
    expect(caption).toContain('overflow: hidden');
    expect(caption).not.toContain('text-overflow');
    const captionText = normalized('.imageUploadStatusText');
    expect(captionText).toContain('display: block');
    expect(captionText).toContain('min-width: 0');
    expect(captionText).toContain('max-width: 100%');
    expect(captionText).toContain('overflow: hidden');
    expect(captionText).toContain('text-overflow: ellipsis');
    expect(captionText).toContain('white-space: nowrap');
  });
});

describe('Model picker selected row highlight', () => {
  it('gives the active model row a subtle background tint without changing font weight', () => {
    const activeRules = entries(
      (selector) =>
        selector === '.dropdownCheck .dropdownItemActive' ||
        selector === '.dropdownCheck .dropdownItemActive:hover',
    );
    expect(activeRules).toEqual([
      {
        at: '',
        selectors: [
          '.dropdownCheck .dropdownItemActive',
          '.dropdownCheck .dropdownItemActive:hover',
        ],
        decls: [
          'background: color-mix(in oklab, var(--accent), var(--foreground) 6%)',
        ],
      },
    ]);

    const indicatorRules = entries(
      (selector) => selector === '.dropdownItemActive .modelIndicator',
    );
    expect(indicatorRules).toEqual([
      {
        at: '',
        selectors: [
          '.dropdownItemActive .dropdownItemIcon',
          '.dropdownItemActive .dropdownItemCheck',
          '.dropdownItemActive .modelIndicator',
        ],
        decls: ['color: var(--secondary-foreground)'],
      },
    ]);

    const allSelectors: string[] = [];
    root.walkRules((rule) => {
      for (const selector of rule.selectors) allSelectors.push(tidy(selector));
    });
    const genericHoverIndex = allSelectors.indexOf('.dropdownItem:hover');
    const activeCheckIndex = allSelectors.indexOf(
      '.dropdownCheck .dropdownItemActive',
    );
    expect(genericHoverIndex).toBeGreaterThan(-1);
    expect(activeCheckIndex).toBeGreaterThan(genericHoverIndex);
  });
});

describe('Composer stop ring', () => {
  const ringSelector = '.sendBtnRunning .stopIconRing';
  const ringEntries = entries((selector) => selector === ringSelector);

  it('anchors the shared sidebar-style ring to the running button', () => {
    expect(
      entries((selector) => selector === '.sendBtnRunning')[0]?.decls,
    ).toContain('position: relative');
    const ring = ringEntries.find((entry) => entry.at === '');
    expect(ring?.selectors).toEqual([ringSelector]);
    expect((ring?.decls ?? []).map(tidy)).toEqual(
      expect.arrayContaining([
        'position: absolute',
        'inset: -2px',
        'width: calc(100% + 4px)',
        'height: calc(100% + 4px)',
        'pointer-events: none',
        'stroke-width: 1.5px',
        'animation: sendBtnLoadingSpin 2.2s linear infinite',
      ]),
    );
    expect(
      entries((selector) => selector === `${ringSelector} > *`)[0]?.decls,
    ).toEqual(['vector-effect: non-scaling-stroke']);
  });

  it('keeps the ring size inside the compact composer toolbar', () => {
    const compactSelector =
      '.editorShell[data-web-shell-compact-composer] .toolbarRight .sendBtnRunning .stopIconRing';
    expect(entries((selector) => selector === compactSelector)).toEqual([
      {
        at: '',
        selectors: [compactSelector],
        decls: ['width: calc(100% + 4px)', 'height: calc(100% + 4px)'],
      },
    ]);
  });

  it('hides the ring while Esc confirmation is armed', () => {
    const hidden = entries(
      (selector) =>
        selector.endsWith('.stopIconRing') &&
        (selector.includes('.sendBtnArmed') ||
          selector.includes('data-web-shell-cancel-armed')),
    );
    expect(sorted(hidden)).toEqual([
      {
        at: '',
        selectors: [
          '.sendBtnArmed .stopIconRing',
          '.editorShell[data-web-shell-cancel-armed] .stopIconRing',
        ],
        decls: ['display: none'],
      },
    ]);
  });

  it('keeps the ring visible for reduced motion and forced colors', () => {
    expect(
      ringEntries.find(
        (entry) => entry.at === '@media (prefers-reduced-motion: reduce)',
      ),
    ).toEqual({
      at: '@media (prefers-reduced-motion: reduce)',
      selectors: [ringSelector],
      decls: ['animation: none'],
    });
    expect(
      entries((selector) => selector === '.sendBtnRunning .stopIcon').find(
        (entry) => entry.at === '@media (forced-colors: active)',
      ),
    ).toEqual({
      at: '@media (forced-colors: active)',
      selectors: ['.sendBtnRunning .stopIcon'],
      decls: ['forced-color-adjust: none', 'color: ButtonText'],
    });
  });
});
