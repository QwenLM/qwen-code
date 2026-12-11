import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

// jsdom does not compute the CSS cascade, so pin the stylesheet's source
// shape instead. The session row action overlay is `position: absolute;
// inset: 0` over the meta slot: without `pointer-events: none` on the hidden
// container it swallows row taps (including on destructive Delete); without a
// touch-media reveal, touch devices cannot reach pin/rename/export/delete
// at all; and the meta slot's width reservation must follow the same
// conditions as the reveal, or focus reserves a gutter for controls it never
// shows. Strip comments so the guards match selectors only.
const sidebarCss = readFileSync(
  fileURLToPath(new URL('./WebShellSidebar.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * The :has() rules live inside @supports blocks with nested @media, so the
 * stylesheet is parsed instead of sliced with regex. `media(query)` returns
 * the text of the top-level @media blocks matching the query (nested blocks
 * belong to capability-guarded rule groups, not to the row-action layout
 * contract this test pins); `withoutAll(query)` is the stylesheet with every
 * @media block matching the query removed, nested ones included.
 */
function parseOnce() {
  return postcss.parse(sidebarCss);
}

function mediaBlocks(query: RegExp): string[] {
  const blocks: string[] = [];
  parseOnce().walkAtRules('media', (rule) => {
    if (!query.test(rule.params)) return;
    if (rule.parent?.type !== 'root') return;
    blocks.push(rule.toString());
  });
  return blocks;
}

function withoutMedia(query: RegExp): string {
  const root = parseOnce();
  root.walkAtRules('media', (rule) => {
    if (query.test(rule.params)) rule.remove();
  });
  return root.toString();
}

function mediaText(query: RegExp): string {
  return mediaBlocks(query).join('\n');
}

const hoverMedia = mediaText(/hover: hover/);
const nonHoverCss = withoutMedia(/hover: hover/);
// Coarse-pointer touch media blocks (covers phones, tablets, and Apple Pencil
// hover iPads without tripping on headless fine-pointer Linux Chromium).
const touchMedia = mediaText(/pointer: coarse/);

describe('WebShellSidebar session row actions stylesheet', () => {
  it('keeps the hidden actions overlay inert until revealed', () => {
    expect(sidebarCss).toMatch(
      /\.sessionActions\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;[^}]*\}/,
    );
  });

  it('reveals the overlay on hover only where hover exists', () => {
    expect(hoverMedia).toMatch(
      /\.sessionRow:hover:not\(\.runningSession\)\s*\.sessionActions,[^}]*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
    );
  });

  it('reveals the overlay whenever focus is inside it', () => {
    // :focus-visible alone misses pointer-modality focus on the buttons.
    expect(sidebarCss).toMatch(
      /\.sessionActions:focus-within,[^{]*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
    );
  });

  it('keeps the actions visible and tappable on touch devices', () => {
    expect(touchMedia).toMatch(
      /\.sessionActions\s*\{[^}]*position:\s*static;[^}]*opacity:\s*1;/,
    );
    expect(touchMedia).toMatch(
      /\.sessionActionButton\s*\{[^}]*pointer-events:\s*auto;/,
    );
    // On touch the buttons share the slot with the trailing markers instead
    // of overlaying them, so the block must not hide any marker —
    // .sessionAttention is the only per-row carrier of "input needed" and
    // .sessionSourceIcon is the scheduled-task marker — nor reserve a gutter
    // for an overlay.
    expect(touchMedia).not.toMatch(/opacity:\s*0;/);
    expect(touchMedia).not.toMatch(/min-width:\s*var\(--session-actions-width/);
    for (const marker of [
      'sessionGitIcon',
      'sessionLoading',
      'sessionAttention',
      'sessionSourceIcon',
    ]) {
      expect(nonHoverCss).not.toMatch(
        new RegExp(`[^{}]*\\.${marker}[^{}]*\\{[^{}]*opacity:\\s*0;`),
      );
    }
  });

  it('reserves meta slot width only where the overlay can appear', () => {
    expect(sidebarCss).not.toMatch(
      /\.sessionRow:focus-within\s*\.sessionMetaSlot/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionMetaSlot:has\(\.sessionActions:focus-within\),[^{]*\{[^}]*min-width:\s*var\(--session-actions-width/,
    );
    expect(hoverMedia).toMatch(
      /\.sessionRow:hover\s*\.sessionMetaSlot\s*\{[^}]*min-width:\s*var\(--session-actions-width/,
    );
  });

  it('holds the overlay width at rest on rows that show a PR badge', () => {
    // The badge sits right before the slot; growing the slot on hover slid it
    // left and put Pin under the pointer. Narrow touch rows anchor only the
    // action slot so intrinsic badge widths cannot move it outside the row.
    expect(hoverMedia).toMatch(
      /\.sessionMetaSlotReserved\s*\{[^}]*min-width:\s*var\(--session-actions-width/,
    );
    expect(nonHoverCss).not.toMatch(/^[ \t]*\.sessionMetaSlotReserved\s*\{/m);
    expect(touchMedia).toMatch(
      /\.sessionMetaSlotReserved:has\(\.sessionActions\)\s*\{[^}]*display:\s*contents;/,
    );
    expect(touchMedia).toMatch(
      /\.sidebar\.mobileOpen\[data-narrow\]\s+\.sessionRow\s+\.sessionMetaSlotReserved\s+\.sessionActions\s*\{[^}]*position:\s*absolute;[^}]*inset-block:\s*2px;[^}]*inset-inline-end:\s*0;[^}]*inset-inline-start:\s*auto;[^}]*width:\s*var\(--session-actions-width, 26px\)/,
    );
  });

  it('wraps auxiliary metadata rather than overlapping narrow-row actions', () => {
    const wrappedNarrowRow = String.raw`\.sidebar\.mobileOpen\[data-narrow\]\s+\.sessionRow:not\(\.archivedRow\):has\(\s*\.sessionMetaSlotReserved \.sessionAttention,\s*\.sessionMetaSlotReserved \.sessionContinuation,\s*\.sessionMetaSlotReserved \.sessionLoading\s*\)`;
    expect(touchMedia).toMatch(
      new RegExp(
        `${wrappedNarrowRow}\\s*\\{[^}]*row-gap:\\s*6px;[^}]*flex-wrap:\\s*wrap;`,
      ),
    );
    expect(touchMedia).toMatch(
      new RegExp(
        `${wrappedNarrowRow}\\s*\\.sessionMetaSlotReserved\\s*\\.sessionActions\\s*\\{\\s*inset-block-start:\\s*2px;\\s*inset-inline-end:\\s*0;\\s*inset-block-end:\\s*auto;\\s*inset-inline-start:\\s*auto;[^}]*max-height:\\s*calc\\(100% - 4px\\);`,
      ),
    );
    expect(touchMedia).toMatch(
      /\.sidebar\.mobileOpen\[data-narrow\][^}]*\.sessionMetaSlot:not\(\.sessionMetaSlotReserved\)\s+\.sessionActions\s*\{[^}]*align-self:\s*stretch;/s,
    );
    expect(touchMedia).toMatch(
      new RegExp(
        `${wrappedNarrowRow}\\s*\\.sessionStatusSlot\\s*\\{\\s*top:\\s*12px;`,
      ),
    );
    expect(touchMedia).toMatch(
      /\.sidebar\.mobileOpen\[data-narrow\]\s+\.sessionSourceIcon\s*\{\s*height:\s*20px;/,
    );
  });

  it('hides the busy marker when a background-only row reveals its actions', () => {
    // A background-only row is not .runningSession, so hovering anywhere on
    // the row reveals the overlay — not just hovering the meta slot. Without
    // this the amber busy marker sits under the revealed action buttons.
    expect(hoverMedia).toMatch(
      /\.sessionRow:hover:not\(\.runningSession\)\s*\.sessionLoading,[^{]*\{[^}]*opacity:\s*0;/,
    );
  });

  it('keeps the background busy marker on the warning token', () => {
    // The amber is what makes a background-only row read as busy rather than
    // merely spinning, and the component test can only see the class name.
    // Swapping the token for the muted one would keep every suite green, so
    // pin the declaration itself. Prettier wraps the color-mix across lines,
    // so the body must not be assumed to sit on one line.
    expect(sidebarCss).toMatch(
      /\.sessionLoadingBackground\s*\{[^}]*border-top-color:\s*var\(--warning-color/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionLoadingBackground\s*\{[^}]*border-color:\s*color-mix\([^)]*var\(--warning-color/,
    );
  });

  it('keeps the running and active-work status dot on the success token', () => {
    let baseColor: string | undefined;
    let runningColor: string | undefined;
    let baseOrder = -1;
    let runningOrder = -1;
    let order = 0;

    parseOnce().walkRules((rule) => {
      if (rule.parent?.type !== 'root') return;
      if (rule.selector === '.sessionStatusDot') {
        rule.walkDecls('color', (decl) => {
          baseColor = decl.value;
          baseOrder = order++;
        });
      } else if (rule.selector === '.sessionStatusDotRunning') {
        rule.walkDecls('color', (decl) => {
          runningColor = decl.value;
          runningOrder = order++;
        });
      }
    });

    expect(baseColor).toMatch(/^var\(\s*--agent-blue-500(?:\s*,|\s*\))/);
    expect(runningColor).toMatch(/^var\(\s*--success-color(?:\s*,|\s*\))/);
    expect(runningOrder).toBeGreaterThan(baseOrder);
  });

  it('hides the trailing markers whenever the overlay is revealed', () => {
    for (const marker of [
      'sessionGitIcon',
      'sessionLoading',
      'sessionAttention',
      'sessionSourceIcon',
    ]) {
      expect(sidebarCss).toMatch(
        new RegExp(
          `\\.sessionMetaSlot:has\\(\\.sessionActions:focus-within\\) \\.${marker},`,
        ),
      );
    }
  });

  it('covers coarse-pointer touch devices and mobile drawers with enlarged touch targets without tripping on fine-pointer hover:none', () => {
    expect(touchMedia).toMatch(/@media\s+\(pointer:\s*coarse\)/);
    expect(mediaText(/hover:\s*none\)\s*,/)).toBe('');
    expect(touchMedia).toMatch(
      /\.sidebar:not\(\[data-narrow\]\)\s+\.sessionRow:not\(\.archivedRow\)\s*\{[^}]*min-height:\s*40px;[^}]*-webkit-touch-callout:\s*none;/,
    );
    expect(touchMedia).toMatch(
      /\.sidebar:not\(\[data-narrow\]\)\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionActionButton\s*\{[^}]*width:\s*36px;[^}]*height:\s*36px;/,
    );
    expect(touchMedia).toMatch(
      /\.workspaceHeaderActions\[data-workspace-actions\]\s*\{[^}]*position:\s*static;[^}]*visibility:\s*visible;/,
    );
    expect(touchMedia).toMatch(
      /\.sessionGroupHeaderActions\s*\{[^}]*opacity:\s*1;/,
    );
    expect(sidebarCss).toMatch(
      /\.sidebar\.mobileOpen\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionActions\s*\{[^}]*position:\s*static;[^}]*opacity:\s*1;/,
    );
    // Sheet copy-Session-ID button sizes by flex-basis (>= 36px), not width alone.
    expect(sidebarCss).toMatch(
      /\.sessionDetailsCopyButtonSheet\s*\{[^}]*width:\s*40px;[^}]*height:\s*40px;[^}]*flex:\s*0 0 40px;/,
    );
    // Focus-within marker-hide rules are scoped to fine hover pointers, and
    // in-flow mobile drawer rows keep trailing status/attention markers visible.
    expect(sidebarCss).not.toMatch(/@media\s+\(hover:\s*hover\)\s*\{/);
    expect(sidebarCss).toMatch(
      /\.sidebar\.mobileOpen\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionMetaSlot[\s\S]*?\.sessionAttention[\s\S]*?opacity:\s*1;/,
    );
    // Long-press scale feedback honors prefers-reduced-motion.
    expect(sidebarCss).toMatch(
      /@media\s+\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.sessionRow\[data-pressing='true'\]\s*\{[^}]*transform:\s*none;[^}]*transition:\s*none;/,
    );
  });

  it('stops the popover status dot pulse under prefers-reduced-motion', () => {
    const reduceMedia = mediaText(/prefers-reduced-motion: reduce/);
    expect(reduceMedia).toMatch(
      /\.sessionDetailsStatusDot\s+\.sessionStatusDot\s*\{[^}]*animation:\s*none;/,
    );
    expect(reduceMedia).toMatch(
      /\.sessionTreeToggle\[data-child-status='running'\]\s+\.sessionTreeCountBadgeDot\s*\{[^}]*animation:\s*none;/,
    );
  });

  it('aligns top-level session text to the 30px workspace-name axis, indents depth-1 children with an ::after rail, and aligns trailing More buttons on touch', () => {
    // Top-level sessions share the 30px text axis with workspace folder names
    // (8px padding + 16px folder icon + 6px gap), with the status dot centered
    // inside the 8..24px icon column and no mobile padding-left: 16px drift.
    expect(sidebarCss).toMatch(
      /\.sessionRow\s*\{[^}]*padding-inline:\s*30px 0;/,
    );
    expect(sidebarCss).toMatch(
      /\.showAllSessions\s*\{[^}]*margin-inline-start:\s*30px;/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionStatusSlot\s*\{[^}]*inset-inline-start:\s*8px;[^}]*width:\s*16px;/,
    );
    expect(sidebarCss).not.toMatch(/padding-left:\s*16px;/);
    // Parent rows must NOT carry a separate left-padding override; only depth-1 children indent.
    expect(sidebarCss).not.toMatch(/\.sessionRow\.sessionTreeRow\s*\{/);
    expect(sidebarCss).toMatch(
      /\.sessionRow\.sessionTreeRow\[data-session-tree-depth='1'\]\s*\{[^}]*padding-inline-start:\s*44px;/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionRow\.sessionTreeRow\[data-session-tree-depth='1'\]:hover,\s*\.sessionRow\.sessionTreeRow\[data-session-tree-depth='1'\]:focus-visible,\s*\.sessionRow\.sessionTreeRow\[data-session-tree-depth='1'\]\.currentSession\s*\{[^}]*color:\s*var\(--sidebar-foreground\);/,
    );
    expect(sidebarCss).not.toMatch(
      /\[data-session-tree-depth='1'\][^{]*::before/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionRow\.sessionTreeRow\[data-session-tree-depth='1'\]::after\s*\{[^}]*inset-inline-start:\s*31px;[^}]*width:\s*1px;/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionRow\.sessionTreeRow\[data-session-tree-depth='1'\]\[data-session-tree-last-child='true'\]::after\s*\{[^}]*inset-block-end:\s*6px;/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionRow\.sessionTreeRow\[data-session-tree-depth='1'\]\s+\.sessionStatusSlot\s*\{[^}]*inset-inline-start:\s*32px;/,
    );
    expect(touchMedia).toMatch(
      /\.sessionRow\s+\.sessionStatusSlot\s*\{[^}]*pointer-events:\s*none;/,
    );
    expect(touchMedia).toMatch(
      /\.sidebar:not\(\[data-narrow\]\)\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionTreeToggle\s*\{[^}]*min-height:\s*28px;[^}]*min-width:\s*38px;/,
    );
    expect(touchMedia).toMatch(
      /\.sidebar\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionMetaSlot\s*\{[^}]*padding-inline-end:\s*0;/,
    );
    expect(touchMedia).toMatch(
      /\.sidebar\.mobileOpen\[data-narrow\]\s+\.sessionRow:not\(\.archivedRow\)\.sessionTreeRow\[data-session-tree-depth='1'\]\s*\{[^}]*padding-inline-start:\s*42px;/,
    );
    expect(sidebarCss).toMatch(
      /\.sidebar\.mobileOpen:not\(\[data-narrow\]\)\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionTreeToggle\s*\{[^}]*min-height:\s*28px;[^}]*min-width:\s*38px;/,
    );
    expect(sidebarCss).toMatch(
      /\.sidebar\.mobileOpen\s+\.sessionRow:not\(\.archivedRow\)\s+\.sessionMetaSlot\s*\{[^}]*padding-inline-end:\s*0;/,
    );
  });
});

describe('WebShellSidebar more-menu stylesheet', () => {
  it('sizes the popup to its longest label instead of a fixed English width', () => {
    expect(sidebarCss).toMatch(
      /\.moreMenu\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*240px;[^}]*max-width:\s*min\(22rem,\s*calc\(100vw - 24px\)\);/,
    );
    expect(sidebarCss).not.toMatch(/\.moreMenu\s*\{[^}]*[^-\w]width:\s*240px;/);
  });

  it('keeps more-menu rows a uniform height with left-aligned, unwrapped labels', () => {
    expect(sidebarCss).toMatch(
      /\.moreMenu \.footerButton,\s*\.moreMenu \.collapseButton,[\s\S]*?height:\s*36px;[\s\S]*?text-align:\s*start;/,
    );
    expect(sidebarCss).toMatch(
      /\.moreMenu \.footerButtonLabel,\s*\.moreMenu \.collapseButton > span\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*text-align:\s*start;/,
    );
  });
});

it('scopes custom active styles and excludes disabled rail buttons from hover', () => {
  expect(sidebarCss).toContain(
    ".moreMenu button[data-web-shell-sidebar-custom-item][aria-current='page']",
  );
  expect(sidebarCss).not.toContain(".moreMenu button[aria-current='page']");
  expect(sidebarCss).toContain('.pluginButton:hover:where(:not(:disabled))');
  expect(sidebarCss).toContain('.collapseButton:hover:where(:not(:disabled))');
  expect(sidebarCss).toMatch(
    /\.railLayout\s+\.rail\s+:is\(\.pluginButton, \.footerButton, \.collapseButton\):is\(\s*:hover:where\(:not\(:disabled\)\),/,
  );
});

describe('WebShellSidebar rail & tablet navigation stylesheet', () => {
  it('caps docked rail sidebar width via container-derived data-docked-tablet marker with min(width, max(310px, 38%), container/2)', () => {
    expect(sidebarCss).not.toMatch(
      /@media\s*\(max-width:\s*1024px\)\s*\{\s*\.sidebar\.railLayout/,
    );
    expect(sidebarCss).toMatch(
      /\.sidebar\.railLayout\[data-docked-tablet\]:not\(\.collapsed\):not\(\.mobileOpen\):not\(\s*\.homePopover\s*\)\s*\{\s*width:\s*min\(\s*var\(--web-shell-sidebar-width, 300px\),\s*max\(310px, calc\(var\(--web-shell-sidebar-container-width, 100vw\) \* 0\.38\)\),\s*calc\(var\(--web-shell-sidebar-container-width, 100vw\) \/ 2\)\s*\);/,
    );
  });

  it('renders an active left accent bar on the current rail navigation item and elevates the collapsed Home popover', () => {
    expect(sidebarCss).toMatch(
      /\.railLayout\s+\.rail\s+:is\(\s*\.pluginButton,\s*\.footerButton,\s*\.collapseButton\s*\)\[aria-current='page'\]::before\s*\{[^}]*inset-inline-start:\s*-6px;[^}]*width:\s*3px;/,
    );
    expect(sidebarCss).toMatch(
      /\.homePopover\s*\{[^}]*border-radius:\s*12px;[^}]*box-shadow:/,
    );
  });
});
