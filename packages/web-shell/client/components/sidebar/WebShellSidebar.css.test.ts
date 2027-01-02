import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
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

/**
 * Declarations of the rule whose selector list contains `selector` verbatim.
 * Reading a declaration block by selector — rather than spanning the file with
 * `[\s\S]*?` — keeps an assertion from matching a later, unrelated rule once the
 * declaration it names is deleted.
 */
function declsOf(selector: string, css = sidebarCss): Map<string, string> {
  const rootDecls = new Map<string, string>();
  const nestedDecls = new Map<string, string>();
  postcss.parse(css).walkRules((rule) => {
    if (!rule.selectors.some((s) => s.replace(/\s+/g, ' ').trim() === selector))
      return;
    const target = rule.parent?.type === 'root' ? rootDecls : nestedDecls;
    rule.walkDecls((decl) => {
      if (decl.parent === rule) target.set(decl.prop, decl.value);
    });
  });
  return rootDecls.size > 0 ? rootDecls : nestedDecls;
}

// The touch row layout applies to the drawer OR a coarse pointer; one attribute
// carries that union so the constants have a single owner.
const ACTION_SHEET = '.sidebar[data-action-sheet]';
const ROW = '.sessionRow:not(.archivedRow)';
const WIDE = `${ACTION_SHEET}:not([data-ultra-narrow])`;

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
    // The badge sits right before the slot on desktop; growing the slot on
    // hover slid it left and put Pin under the pointer. On mobile/touch rows,
    // secondary metadata wraps into its own .sessionSecondaryMeta line and the
    // trailing meta slot stays in-flow with zero end padding.
    expect(hoverMedia).toMatch(
      /\.sessionMetaSlotReserved\s*\{[^}]*min-width:\s*var\(--session-actions-width/,
    );
    expect(nonHoverCss).not.toMatch(/^[ \t]*\.sessionMetaSlotReserved\s*\{/m);
    expect(sidebarCss).toMatch(
      /\.sessionSecondaryMeta\s*\{[^}]*flex:\s*1 0 100%;[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/,
    );
    expect(sidebarCss).toMatch(
      /\.sessionRow\.sessionRowTwoLine\s*\{[^}]*flex-wrap:\s*wrap;/,
    );
  });

  it('wraps auxiliary metadata into a second line and keeps ellipsis, multiselect spacing, and right-aligned actions on mobile/touch', () => {
    expect(sidebarCss).toMatch(
      /\.sessionRow\.sessionRowTwoLine\s+\.sessionStatusSlot\s*\{\s*top:\s*20px;/,
    );
    expect(
      declsOf(
        `${ACTION_SHEET}[data-ultra-narrow] .sessionRow.sessionRowTwoLine .sessionStatusSlot`,
      ).get('top'),
    ).toBe('15px');
    // Ellipsis on mobile/touch overrides desktop min-width: max-content so the
    // inner title span actually shrinks and paints an ellipsis glyph.
    const inner = declsOf(`${ACTION_SHEET} ${ROW} .sessionTextInner`);
    expect(inner.get('display')).toBe('block');
    expect(inner.get('min-width')).toBe('0');
    expect(inner.get('width')).toBe('100%');
    expect(inner.get('max-width')).toBe('100%');
    expect(inner.get('overflow')).toBe('hidden');
    expect(inner.get('text-overflow')).toBe('ellipsis');
    expect(inner.get('animation')).toBe('none');
    // Selection rows keep >=30px start padding so the 4..22px checkbox never
    // overlaps the first title character.
    expect(
      declsOf(`${ACTION_SHEET} .sessionRow.selectionRow`).get(
        'padding-inline-start',
      ),
    ).toBe('32px');
    // Zeroing end padding on mobile/touch meta slots prevents the desktop 10px
    // offset from staggering More actions between idle and running rows. Both
    // the resting and the hovered slot must be zeroed, or hovering a row moves
    // its own More button.
    for (const suffix of ['', ':hover']) {
      expect(
        declsOf(`${WIDE} ${ROW}${suffix} .sessionMetaSlot`).get(
          'padding-inline-end',
        ),
        `slot${suffix}`,
      ).toBe('0');
    }
    expect(
      declsOf(`${ACTION_SHEET} ${ROW} .sessionMetaSlot`).get(
        'padding-inline-end',
      ),
    ).toBe('0');
  });

  it('centres Managed attention row status slots on their first title line', () => {
    const top = 'calc(2px + var(--web-shell-text-sm, 13px) * 1.53847 / 2)';
    for (const selector of [
      '.sessionRow.sessionRowTwoLine[data-managed-session-id] .sessionStatusSlot',
      '.sidebar[data-action-sheet][data-ultra-narrow] .sessionRow.sessionRowTwoLine[data-managed-session-id] .sessionStatusSlot',
    ]) {
      expect(declsOf(selector).get('top')).toBe(top);
    }
  });

  it('styles status shapes with 14px / 1.7 stroke, a halo-free unread dot, and calm running-only motion', () => {
    expect(sidebarCss).toMatch(
      /\.sessionBackgroundRunning\s*\{[^}]*color: var\(--session-background-color\);/,
    );
    expect(sidebarCss).not.toMatch(/sidebarStatusBreathe/);
    expect(sidebarCss).not.toMatch(/\.sessionStatusDotRetrying\s+svg\s*\{/);
    expect(sidebarCss).not.toMatch(/\.sessionConcurrentBackground\b/);
    expect(declsOf('.sessionStatusDot').get('box-shadow')).toBe('none');
    expect(declsOf('.sessionStatusDot').get('animation')).toBe('none');
    const shapeSvg = declsOf('.sessionStatusShape.sessionStatusShape svg');
    expect(shapeSvg.get('width')).toBe('14px');
    expect(shapeSvg.get('height')).toBe('14px');
    expect(shapeSvg.get('stroke-width')).toBe('1.7');
    expect(shapeSvg.get('color')).toBe('inherit');
  });

  it('declares explicit per-theme session status tokens for dark and light themes without muddy foreground mixes', () => {
    const appCss = readFileSync(
      new URL('../../App.module.css', import.meta.url),
      'utf8',
    );
    const darkTokens = declsOf('.themeDark', appCss);
    const lightTokens = declsOf('.themeLight', appCss);
    for (const state of [
      'approval',
      'question',
      'retrying',
      'error',
      'running',
      'background',
    ]) {
      const token = `--session-${state}-color`;
      const darkVal = darkTokens.get(token);
      const lightVal = lightTokens.get(token);
      expect(darkVal, `.themeDark ${token}`).toMatch(/^#[0-9a-f]{6}$/i);
      expect(lightVal, `.themeLight ${token}`).toMatch(/^#[0-9a-f]{6}$/i);
      expect(lightVal, `${token} differs by theme`).not.toBe(darkVal);
    }
    expect(darkTokens.get('--session-continuation-color')).toBe(
      'var(--muted-foreground)',
    );
    expect(lightTokens.get('--session-continuation-color')).toBe(
      'var(--muted-foreground)',
    );
    for (const [state, chip] of [
      ['Approval', '.sessionAttention'],
      ['Question', '.sessionAttentionUserInput'],
    ]) {
      for (const selector of [
        `.session${state}Dot`,
        chip,
        `.collapsedSessionStatus${state}`,
      ]) {
        expect(declsOf(selector).get('color')).toBe(
          `var(--session-${state.toLowerCase()}-color)`,
        );
      }
    }
    expect(declsOf('.sessionAttention').get('background')).toContain(
      'currentColor',
    );
    expect(declsOf('.sessionStatusDot').has('--session-background-color')).toBe(
      false,
    );
  });

  it('aligns running icons and collapsed parent running badges on the session running blue token and softens Recent badges', () => {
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

    expect(baseColor).toMatch(/^var\(\s*--session-running-color(?:\s*,|\s*\))/);
    expect(runningColor).toMatch(
      /^var\(\s*--session-running-color(?:\s*,|\s*\))/,
    );
    expect(runningOrder).toBeGreaterThan(baseOrder);

    const treeRunning = declsOf(
      ".sessionTreeToggle[data-child-status='running']",
    );
    expect(treeRunning.get('color')).toContain('--session-running-color');
    expect(treeRunning.get('color')).not.toContain('--success-color');
    expect(sidebarCss).toMatch(
      /\.sessionTreeToggle\[data-child-status='running'\]\s+\.sessionTreeCountBadgeDot\s+svg\s*\{[^}]*stroke-width:\s*2\.2;[^}]*animation:\s*sidebarSpin/,
    );
    expect(mediaText(/prefers-reduced-motion: reduce/)).toMatch(
      /\.sessionTreeToggle\[data-child-status='running'\]\s+\.sessionTreeCountBadgeDot\s+svg\s*\{[^}]*animation:\s*none;/,
    );

    for (const badge of [
      'sessionAttention',
      'sessionContinuation',
      'sessionRetryingBadge',
      'sessionErrorBadge',
      'sessionBackgroundBadge',
    ]) {
      expect(
        declsOf(`.sessionSecondaryMeta .${badge}`).get('min-height'),
        `.sessionSecondaryMeta .${badge} aligns to secondary-meta height`,
      ).toBe('var(--session-secondary-meta-height)');
    }

    expect(sidebarCss).toMatch(
      /\.sidebar\s+\[data-testid='recent-sessions'\]\s+:is\([^)]*\.sessionAttention[^)]*\.sessionContinuation[^)]*\.sessionRetryingBadge[^)]*\.sessionErrorBadge[^)]*\)\s*\{[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/,
    );
    expect(sidebarCss).toMatch(
      /\.sidebar\s+\[data-testid='recent-sessions'\]\s+\.sessionRow:not\(\.detailedRow\)\s+:is\([^)]*\.sessionAttention[^)]*\)\s*\{[^}]*padding-inline:\s*2px;/,
    );
  });

  it('hides the trailing markers whenever the overlay is revealed', () => {
    for (const marker of [
      'sessionGitIcon',
      'sessionLoading',
      'sessionAttention',
      'sessionRetryingBadge',
      'sessionErrorBadge',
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
    const more = declsOf('.railMoreButton', touchMedia);
    expect(more.get('min-width')).toBe('var(--sidebar-touch-target)');
    expect(more.get('min-height')).toBe('var(--sidebar-touch-target)');
    expect(mediaText(/hover:\s*none\)\s*,/)).toBe('');
    const touchRow = declsOf(`${WIDE} ${ROW}`);
    expect(touchRow.get('min-height')).toBe('40px');
    expect(touchRow.get('-webkit-touch-callout')).toBe('none');
    expect(touchRow.get('user-select')).toBe('none');
    const touchButton = declsOf(`${WIDE} ${ROW} .sessionActionButton`);
    expect(touchButton.get('width')).toBe('36px');
    expect(touchButton.get('height')).toBe('36px');
    expect(touchButton.get('flex')).toBe('0 0 36px');
    expect(touchMedia).toMatch(
      /\.workspaceHeaderActions\[data-workspace-actions\]\s*\{[^}]*position:\s*static;[^}]*visibility:\s*visible;[^}]*gap:\s*2px;/,
    );
    expect(touchMedia).toMatch(
      /\.workspaceHeaderActions\[data-workspace-actions\]\s+\.workspaceHeaderAction\s*\{[^}]*width:\s*36px;[^}]*min-width:\s*36px;[^}]*height:\s*var\(--sidebar-touch-target\);[^}]*min-height:\s*var\(--sidebar-touch-target\);[^}]*flex:\s*0 0 36px;/,
    );
    const drawerWorkspaceAction = declsOf(
      '.sidebar.mobileOpen .workspaceHeaderActions[data-workspace-actions] .workspaceHeaderAction',
    );
    expect(drawerWorkspaceAction.get('width')).toBe('36px');
    expect(drawerWorkspaceAction.get('min-width')).toBe('36px');
    expect(drawerWorkspaceAction.get('height')).toBe(
      'var(--sidebar-touch-target)',
    );
    expect(drawerWorkspaceAction.get('min-height')).toBe(
      'var(--sidebar-touch-target)',
    );
    expect(drawerWorkspaceAction.get('flex')).toBe('0 0 36px');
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
    const protection: string[] = [];
    parseOnce().walkRules((rule) => {
      if (!/\.sidebar\.mobileOpen/.test(rule.selector)) return;
      if (!rule.selectors.some((s) => s.includes('.sessionAttention'))) return;
      if (
        !rule.nodes.some(
          (n) => n.type === 'decl' && n.prop === 'opacity' && n.value === '1',
        )
      )
        return;
      protection.push(rule.selector.replace(/\s+/g, ' '));
    });
    expect(protection.length).toBeGreaterThan(0);
    for (const selector of protection) {
      expect(selector).toContain('.sessionMetaSlot');
      for (const marker of [
        'sessionGitIcon',
        'sessionLoading',
        'sessionAttention',
        'sessionContinuation',
        'sessionSourceIcon',
      ]) {
        expect(selector).toContain(marker);
      }
    }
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
    expect(reduceMedia).toMatch(
      /\.sessionRow\s+\.sessionStatusDot,\s*\.sessionLoading,\s*\.collapsedSessionStatusDot\s*\{[^}]*animation:\s*none;/,
    );
  });

  it('keeps the popover status dot slot 14px wide without clipping its pulse halo', () => {
    const dotSlot = declsOf('.sessionDetailsStatusDot');
    expect(dotSlot.get('flex')).toBe('0 0 14px');
    expect(dotSlot.get('width')).toBe('14px');
    expect(dotSlot.get('height')).toBe('14px');
    expect(declsOf('.sessionDetailsRow span').get('overflow')).toBe('hidden');
    expect(
      declsOf('.sessionDetailsRow .sessionDetailsStatusDot').get('overflow'),
    ).toBe('visible');
  });

  it('starts grouped session text under the title of its group', () => {
    const px = (selector: string, property: string) =>
      parseInt(declsOf(selector).get(property) ?? '', 10);
    const headerStart = px('.sessionGroupHeader', 'padding-inline');
    const gap = px('.sessionGroupHeader', 'gap');
    const icon = px('.sessionGroupIcon', 'width');
    const dot =
      px('.sessionGroupDot', 'width') +
      2 * px('.sessionGroupDot', 'margin-inline');
    const rowStart = px('.sessionRow', 'padding-inline');
    const listIndent = px(
      '.sessionGroupHeaderRow + .sessionGroupList',
      'padding-inline-start',
    );

    // Headers sit on the session axis, and dots take an icon's width.
    expect(headerStart).toBe(rowStart);
    expect(dot).toBe(icon);
    expect(listIndent + rowStart).toBe(headerStart + icon + gap);
  });

  it('allows the scheduled task hint to wrap within the title column', () => {
    const summary = declsOf('.sessionGroupSummary');
    expect(summary.get('min-width')).toBe('0');
    expect(summary.get('flex-wrap')).toBe('wrap');
    const hint = declsOf('.sessionGroupWaiting');
    expect(hint.get('min-width')).toBe('0');
    expect(hint.get('flex-wrap')).toBe('wrap');
    expect(hint.get('overflow-wrap')).toBe('anywhere');
  });

  it('aligns compact tree titles at 30px and preserves touch indentation and More buttons', () => {
    // Top-level sessions share the 30px text axis with workspace folder names
    // (8px padding + 16px folder icon + 6px gap), with the status dot centered
    // inside the 8..24px icon column and no mobile padding-left: 16px drift.
    expect(sidebarCss).toMatch(
      /\.sessionRow\s*\{[^}]*padding-inline:\s*30px 0;/,
    );
    const rootMore = declsOf('.showAllSessions');
    expect(rootMore.get('--more-indent')).toBe('30px');
    expect(rootMore.get('margin-inline-start')).toBe('var(--more-indent)');
    expect(
      declsOf('.showAllSessions[data-web-shell-child-preview]').get(
        '--more-indent',
      ),
    ).toBe('30px');
    expect(
      declsOf(
        ':where(.sessionTreeRow:not(.compactTreeRow)) + .childPreviewActions .showAllSessions[data-web-shell-child-preview]',
      ).get('--more-indent'),
    ).toBe('44px');
    expect(sidebarCss).toMatch(
      /\.sessionStatusSlot\s*\{[^}]*inset-inline-start:\s*8px;[^}]*width:\s*16px;/,
    );
    expect(sidebarCss).not.toMatch(/padding-left:\s*16px;/);
    // Logical-property form of the same 16px drift breaks the 30px
    // workspace-name alignment axis on touch rows too.
    expect(
      declsOf(`${WIDE} ${ROW}:not(.sessionTreeRow):not(.selectionRow)`).get(
        'padding-inline-start',
      ),
    ).toBeUndefined();
    const child = declsOf('.compactTreeRow.sessionTreeRow');
    expect(child.get('margin-inline-start')).toBe('24px');
    expect(child.get('padding-inline-start')).toBe('6px');
    expect(declsOf('.compactTreeRow .sessionStatusSlot').get('position')).toBe(
      'static',
    );
    expect(
      declsOf('.compactTreeRow.sessionTreeRow::before').get(
        'border-end-start-radius',
      ),
    ).toBe('6px');
    expect(
      declsOf('.sessionTreeRow:not(.compactTreeRow)').get(
        'padding-inline-start',
      ),
    ).toBe('44px');
    expect(
      declsOf('.sessionTreeRow:not(.compactTreeRow) .sessionStatusSlot').get(
        'inset-inline-start',
      ),
    ).toBe('32px');
    expect(touchMedia).toMatch(
      /\.sessionRow\s+\.sessionStatusSlot\s*\{[^}]*pointer-events:\s*none;/,
    );
    const toggle = declsOf(`${WIDE} ${ROW} .sessionTreeToggle`);
    expect(toggle.get('min-height')).toBe('var(--sidebar-touch-target)');
    expect(toggle.get('min-width')).toBe('var(--sidebar-touch-target)');
    const more = declsOf('.sidebar.mobileOpen .showAllSessions');
    expect(more.get('width')).toBe('calc(100% - var(--more-indent))');
    expect(more.get('padding')).toBe('8px 0');
    const previewActions = declsOf('.sidebar.mobileOpen .childPreviewActions');
    expect(previewActions.get('width')).toBe('100%');
    expect(previewActions.get('padding-inline-end')).toBe('8px');
    expect(
      declsOf(
        '.sidebar.mobileOpen .childPreviewActions > .showAllSessions:first-child',
      ).get('flex'),
    ).toBe('1 1 auto');
    expect(
      declsOf(
        '.sidebar.mobileOpen .childPreviewActions > .showAllSessions + .showAllSessions',
      ).get('min-width'),
    ).toBe('var(--sidebar-touch-target)');
    expect(touchMedia).toMatch(
      /\.childPreviewActions\s*\{[^}]*width:\s*100%;[^}]*padding-inline-end:\s*8px;/,
    );
    expect(touchMedia).toMatch(
      /\.childPreviewActions\s*>\s*\.showAllSessions:first-child\s*\{[^}]*flex:\s*1 1 auto;[^}]*width:\s*auto;/,
    );
    expect(touchMedia).toMatch(
      /\.childPreviewActions\s*>\s*\.showAllSessions\s*\+\s*\.showAllSessions\s*\{[^}]*min-width:\s*var\(--sidebar-touch-target\);/,
    );
    expect(more.has('margin')).toBe(false);
    expect(
      declsOf(`${ACTION_SHEET} ${ROW} .sessionMetaSlot`).get(
        'padding-inline-end',
      ),
    ).toBe('0');
    expect(touchMedia).toMatch(
      /\.sidebar\.mobileOpen\[data-narrow\]\s+\.sessionRow:not\(\.archivedRow\)\.sessionTreeRow\[data-session-tree-depth='1'\]\s*\{[^}]*padding-inline-start:\s*42px;/,
    );
  });

  it('reserves stronger desktop tree titles for current and waiting sessions', () => {
    const running = declsOf(
      '.compactTreeRow.sessionTreeRow.runningSession:not(.currentSession)',
    );
    expect(running.get('color')).toBe('var(--sidebar-foreground)');
    expect(running.has('font-weight')).toBe(false);
    expect(
      declsOf('.compactTreeRow.currentSession .sessionText').get('font-weight'),
    ).toBe('500');
    expect(
      declsOf('.compactTreeRow:has(.sessionAttention) .sessionText').get(
        'font-weight',
      ),
    ).toBe('600');
  });

  it('only adds a directional cue to desktop child previews', () => {
    const preview =
      '.sidebar:not([data-action-sheet]) .showAllSessions[data-web-shell-child-preview]';
    const actions =
      '.sidebar:not([data-action-sheet]) .childPreviewActions .showAllSessions';
    expect(declsOf(preview).get('min-height')).toBe('24px');
    expect(declsOf(actions).get('min-height')).toBe('24px');
    expect(declsOf(actions).get('font-size')).toBe(
      'var(--web-shell-text-2xs, 11px)',
    );
    const chevron = declsOf(`${preview}::after`);
    expect(chevron.get('direction')).toBe('ltr');
    expect(chevron.get('transform')).toBe('rotate(45deg)');
    expect(
      declsOf(`${preview}[aria-expanded='true']::after`).get('transform'),
    ).toBe('rotate(225deg)');
  });

  it('keeps the busy marker margin compact on both narrow bands, not just ultra-narrow', () => {
    // A 320/390px phone drawer is data-narrow without being data-ultra-narrow.
    // Falling back to the base `margin: 0 10px` there costs ~12px of title
    // width on exactly the band this layout widens.
    const narrow = declsOf(
      '.sidebar.mobileOpen[data-narrow] .sessionRow .sessionLoading',
    );
    expect(narrow.get('margin-inline')).toBe('4px');
    const ultra = declsOf(
      '.sidebar[data-ultra-narrow] .sessionRow .sessionLoading',
    );
    expect(ultra.get('margin-inline')).toBe('4px');
  });

  it('scopes the row-hover hide of attention and continuation pills to the meta slot', () => {
    // On two-line rows the pills live in .sessionSecondaryMeta, a sibling of
    // .sessionMetaSlot. An unscoped descendant hide would erase the only
    // "needs continuation" / "approval needed" cue when a fine-pointer viewport
    // hovers a non-running row inside the drawer.
    const hidden: string[] = [];
    parseOnce().walkRules((rule) => {
      if (
        !rule.nodes.some(
          (n) => n.type === 'decl' && n.prop === 'opacity' && n.value === '0',
        )
      )
        return;
      for (const selector of rule.selectors) {
        // sessionSourceIcon is the third marker moved onto the secondary line
        // (the scheduled-task cue), and the drawer's opacity protection is
        // meta-slot-scoped, so an unscoped hide would blank it too.
        if (
          /\.sessionAttention|\.sessionContinuation|\.sessionSourceIcon/.test(
            selector,
          )
        )
          hidden.push(selector.replace(/\s+/g, ' ').trim());
      }
    });
    expect(hidden.length).toBeGreaterThan(0);
    for (const selector of hidden) {
      expect({ [selector]: selector.includes('.sessionMetaSlot') }).toEqual({
        [selector]: true,
      });
    }
    // The two-line pills keep their own sizing, so the line still renders them.
    expect(
      declsOf('.sessionSecondaryMeta').get('--session-secondary-meta-height'),
    ).toBe('20px');
    for (const marker of ['sessionAttention', 'sessionContinuation']) {
      expect({
        [marker]: declsOf(`.sessionSecondaryMeta .${marker}`).get('min-height'),
      }).toEqual({ [marker]: 'var(--session-secondary-meta-height)' });
    }
    expect(
      declsOf('.sessionSecondaryMeta .sessionSourceIcon').get('height'),
    ).toBe('var(--session-secondary-meta-height)');
    expect(declsOf('.sessionWorktreeBadge').get('min-height')).toBe(
      'var(--session-secondary-meta-height)',
    );
    expect(declsOf('.sessionSecondaryMetaPlaceholder').get('height')).toBe(
      'var(--session-secondary-meta-height)',
    );

    // Pin the trigger paths, not just the selectors that happen to be found.
    // The row-hover arm carries :not(.runningSession), so on a running row the
    // slot-hover pair is the only thing clearing the pill once the overlay
    // actions are revealed — deleting it would leave every scoping assertion
    // above green while a desktop running row paints the pill under them.
    // Prettier rewraps long selector lists, so compare on collapsed whitespace.
    const hoverCss = mediaText(/hover: hover/).replace(/\s+/g, ' ');
    for (const marker of ['sessionAttention', 'sessionContinuation']) {
      for (const trigger of [
        `.sessionRow:hover:not(.runningSession) .sessionMetaSlot .${marker}`,
        `.sessionMetaSlot:hover .${marker}`,
      ]) {
        expect({
          [trigger]: hoverCss.includes(trigger),
        }).toEqual({ [trigger]: true });
      }
    }
  });
});

describe('WebShellSidebar more-menu stylesheet', () => {
  it('sizes the popup to its longest label instead of a fixed English width', () => {
    expect(sidebarCss).toMatch(
      /\.moreMenu\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*240px;[^}]*max-width:\s*min\(22rem,\s*calc\(100vw - 24px\)\);/,
    );
    expect(sidebarCss).not.toMatch(/\.moreMenu\s*\{[^}]*[^-\w]width:\s*240px;/);
  });

  it('keeps more-menu rows a uniform minimum height with left-aligned, unwrapped labels', () => {
    for (const selector of [
      '.moreMenu .footerButton',
      '.moreMenu .collapseButton',
    ]) {
      const decls = declsOf(selector);
      expect({
        [selector]: {
          minHeight: decls.get('min-height'),
          textAlign: decls.get('text-align'),
        },
      }).toEqual({ [selector]: { minHeight: '36px', textAlign: 'start' } });
    }
    expect(sidebarCss).toMatch(
      /\.moreMenu \.footerButtonLabel,\s*\.moreMenu \.collapseButton > span\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*text-align:\s*start;/,
    );
  });

  it('highlights active built-in view rows, hides empty portal slots, and keeps desktop meta as a compact row', () => {
    expect(sidebarCss).toContain(
      ".moreMenu .collapseButton[aria-current='page']",
    );
    expect(sidebarCss).toContain('.moreMenu .footerVersion > div:empty');
    expect(sidebarCss).toContain('.moreMenu .moreBridgeSection > div:empty');
    expect(sidebarCss).toMatch(
      /\.moreMenu:not\(\.navigationSheet\)\s*\.footerVersion\s*\{[^}]*flex-direction:\s*row;[^}]*justify-content:\s*space-between;/,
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

/**
 * Resolves the winning tree-toggle size by proving the competing rules are
 * mutually exclusive on every reachable drawer/host state. Reading each rule's
 * own declarations cannot catch a shadowed rule: two rules can tie on
 * specificity, and the later one then wins on exactly the state the earlier one
 * names. With at most one sizing rule matching, neither specificity nor document
 * order can change the answer, so the matched rule *is* the resolved value.
 */
describe('session tree toggle cascade', () => {
  interface ToggleState {
    coarse: boolean;
    mobileOpen: boolean;
    narrow: boolean;
    ultraNarrow: boolean;
    actionSheet: boolean;
  }

  const { document } = new JSDOM('<!doctype html><body></body>').window;

  function toggleFor(state: ToggleState): Element {
    const aside = document.createElement('aside');
    aside.className = 'sidebar';
    if (state.mobileOpen) aside.classList.add('mobileOpen');
    if (state.narrow) aside.setAttribute('data-narrow', '');
    if (state.ultraNarrow) aside.setAttribute('data-ultra-narrow', '');
    if (state.actionSheet) aside.setAttribute('data-action-sheet', '');
    const row = document.createElement('div');
    row.className = 'sessionRow sessionTreeRow';
    row.setAttribute('data-session-tree-depth', '0');
    const toggle = document.createElement('button');
    toggle.className = 'sessionTreeToggle';
    row.appendChild(toggle);
    aside.appendChild(row);
    document.body.appendChild(aside);
    return toggle;
  }

  // Only the queries the toggle rules actually sit under are modelled; an
  // unmodelled one throws rather than being silently treated as applicable.
  function mediaApplies(params: string, state: ToggleState): boolean {
    const query = params.replace(/\s+/g, ' ').trim();
    if (query === '(pointer: coarse)') return state.coarse;
    if (query === '(prefers-reduced-motion: reduce)') return true;
    throw new Error(`unmodelled media query over a toggle rule: ${query}`);
  }

  function sizingRulesFor(state: ToggleState): string[] {
    const toggle = toggleFor(state);
    const matched: string[] = [];
    parseOnce().walkRules((rule) => {
      if (
        !rule.nodes.some((n) => n.type === 'decl' && n.prop === 'min-height') ||
        !rule.selectors.some((s) => s.includes('.sessionTreeToggle'))
      )
        return;
      for (
        let parent: postcss.Node | undefined = rule.parent;
        parent;
        parent = parent.parent
      ) {
        if (
          parent.type === 'atrule' &&
          (parent as postcss.AtRule).name === 'media'
        ) {
          if (!mediaApplies((parent as postcss.AtRule).params, state)) return;
        }
      }
      if (rule.selectors.some((s) => toggle.matches(s))) {
        const minHeight = rule.nodes.find(
          (n) => n.type === 'decl' && n.prop === 'min-height',
        );
        matched.push((minHeight as postcss.Declaration).value);
      }
    });
    toggle.closest('aside')!.remove();
    return matched;
  }

  // Attribute combinations measured on the running app (Chromium + WebKit) at
  // 1024/820 coarse docked, 430/390/320 coarse drawer, 1280 fine docked, 390
  // fine drawer, and a 260px ultra-narrow host. `undefined` means no band rule
  // overrides the base toggle's own 20px min-height.
  const states: Array<[string, ToggleState, string | undefined]> = [
    [
      'coarse docked tablet',
      {
        coarse: true,
        mobileOpen: false,
        narrow: false,
        ultraNarrow: false,
        actionSheet: true,
      },
      'var(--sidebar-touch-target)',
    ],
    [
      'coarse 430px drawer',
      {
        coarse: true,
        mobileOpen: true,
        narrow: false,
        ultraNarrow: false,
        actionSheet: true,
      },
      'var(--sidebar-touch-target)',
    ],
    [
      'coarse 390px drawer (narrow, not ultra-narrow)',
      {
        coarse: true,
        mobileOpen: true,
        narrow: true,
        ultraNarrow: false,
        actionSheet: true,
      },
      'var(--sidebar-touch-target)',
    ],
    [
      'coarse 320px drawer (narrow, not ultra-narrow)',
      {
        coarse: true,
        mobileOpen: true,
        narrow: true,
        ultraNarrow: false,
        actionSheet: true,
      },
      'var(--sidebar-touch-target)',
    ],
    [
      'fine-pointer 1280px docked',
      {
        coarse: false,
        mobileOpen: false,
        narrow: false,
        ultraNarrow: false,
        actionSheet: false,
      },
      undefined,
    ],
    [
      'fine-pointer 390px drawer',
      {
        coarse: false,
        mobileOpen: true,
        narrow: true,
        ultraNarrow: false,
        actionSheet: true,
      },
      'var(--sidebar-touch-target)',
    ],
    [
      'coarse 260px ultra-narrow drawer',
      {
        coarse: true,
        mobileOpen: true,
        narrow: true,
        ultraNarrow: true,
        actionSheet: true,
      },
      '24px',
    ],
    [
      'coarse 260px ultra-narrow docked',
      {
        coarse: true,
        mobileOpen: false,
        narrow: false,
        ultraNarrow: true,
        actionSheet: true,
      },
      undefined,
    ],
  ];

  it('resolves one unambiguous toggle size per reachable state', () => {
    const resolved: Record<string, string | undefined> = {};
    for (const [name, state, expected] of states) {
      const matched = sizingRulesFor(state);
      // The base .sessionTreeToggle rule declares min-height: 20px, so every
      // reachable state carries it; a band-specific rule adds exactly one
      // override when it applies and none when the state falls back to base.
      expect({ [name]: matched }).toEqual({
        [name]: expected === undefined ? ['20px'] : ['20px', expected],
      });
      resolved[name] = matched[matched.length - 1];
    }
    expect(resolved).toEqual(
      Object.fromEntries(
        states.map(([name, , expected]) => [name, expected ?? '20px']),
      ),
    );
    // Both bands must actually be exercised, or the table proves nothing.
    expect(Object.values(resolved)).toContain('24px');
    expect(Object.values(resolved)).toContain('var(--sidebar-touch-target)');
  });
});

describe('WebShellSidebar reorder glide layering stylesheet', () => {
  it('gives gliding rows an opaque backing below .currentSession and raises promoted rows', () => {
    const glideIndex = sidebarCss.indexOf(
      '.sessionRow:where([data-session-reorder])',
    );
    const currentIndex = sidebarCss.indexOf('.currentSession {');
    expect(glideIndex).toBeGreaterThan(-1);
    expect(currentIndex).toBeGreaterThan(glideIndex);
    expect(
      declsOf('.sessionRow:where([data-session-reorder])').get('background'),
    ).toBe('var(--session-reorder-bg, var(--sidebar-background))');
    expect(
      declsOf(".sessionRow:where([data-session-reorder='promoted'])").get(
        'z-index',
      ),
    ).toBe('1');
    expect(
      declsOf('.collapsedSessionPopover').get('--session-reorder-bg'),
    ).toBe('var(--popover)');
    expect(sidebarCss).toContain(
      ".detailedRow:not(.currentSession, [data-session-reorder='promoted']):has(",
    );
  });
});

describe('detailed row branch badge truncation', () => {
  it('clips from the start with logical alignment that mirrors in RTL', () => {
    const base = declsOf('.detailedRow .sessionWorktreeBadgeText');
    expect(base.get('direction')).toBe('rtl');
    expect(base.get('text-align')).toBe('end');
    const rtl = declsOf(
      ":global([dir='rtl']) .detailedRow .sessionWorktreeBadgeText",
    );
    expect(rtl.get('text-align')).toBe('start');
  });

  it('keeps breathing room between a filled badge and the time', () => {
    const badge = declsOf('.detailedRow .sessionWorktreeBadge');
    expect(badge.get('margin-inline-end')).toBe('3px');
    expect(badge.get('max-width')).toBe('none');
  });

  it('gives the filled stack pill the same ink breathing room as the badge', () => {
    // Without a PR the next item is the branch badge, which has no padding, so
    // the line's 3px gap plus this 3px is what reaches 6px of ink. Pin both
    // terms: moving the gap alone would drift the ink gap silently.
    expect(declsOf('.detailedRow .sessionSecondaryMeta').get('gap')).toBe(
      '3px',
    );
    expect(
      declsOf('.detailedRow .sessionStackBadge').get('margin-inline-end'),
    ).toBe('3px');
    expect(declsOf('.sessionStackBadge').get('margin-inline-end')).toBe(
      undefined,
    );
  });

  it('keeps action-sheet detailed rows and the status dot tied to the scaled title', () => {
    const actionText = declsOf(
      ".sidebar[data-action-sheet] .detailedRow:not([data-has-tree-toggle='true']) .sessionText",
    );
    expect(actionText.get('line-height')).toBe('1.23077');
    expect(
      declsOf('.sidebar[data-action-sheet] .sessionRow.detailedRow')
        .get('grid-template-rows')
        ?.replace(/\s+/g, ' '),
    ).toBe('minmax(20px, auto) minmax(36px, auto)');
    expect(
      declsOf('.detailedRow .sessionStatusSlot')
        .get('top')
        ?.replace(/\s+/g, ' '),
    ).toBe('calc(6px + var(--web-shell-text-sm, 13px) * 1.38462 / 2)');
  });

  it('centers the touch status slot on the raised title and guards PR hover tint', () => {
    const touchStatusTop = declsOf(
      '.sidebar[data-action-sheet] .detailedRow .sessionStatusSlot',
    ).get('top');
    expect(touchStatusTop).toContain('var(--web-shell-text-sm, 13px)');
    expect(touchStatusTop).not.toBe('12px');
    const prHoverSelector =
      '.detailedRow .sessionSecondaryMeta [data-web-shell-pr-badge]:hover';
    const prHover = declsOf(prHoverSelector);
    expect(prHover.get('padding-inline')).toBe('2px');
    expect(prHover.get('background')!.replace(/\s+/g, ' ')).toContain(
      'var(--muted-foreground, #6b7280) 16%',
    );
    expect(
      withoutMedia(/\(hover:\s*hover\)\s+and\s+\(pointer:\s*fine\)/).replace(
        /\s+/g,
        ' ',
      ),
    ).not.toContain(prHoverSelector);
  });
  it('R12-2: the detailed action-sheet row track grows with the touch toggle', () => {
    // The toggle is grown to the touch target under this exact scope; a fixed
    // 28px first track would let the 40px pill overflow onto the row divider
    // and the secondary line. Pin the track to the same token, not a literal.
    const scope = `${ACTION_SHEET}:not([data-ultra-narrow])`;
    const toggle = declsOf(
      `${scope} .sessionRow:not(.archivedRow) .sessionTreeToggle`,
    );
    expect(toggle.get('min-height')).toBe('var(--sidebar-touch-target)');
    const row = declsOf(`${scope} .detailedRow:has(.sessionTreeToggle)`);
    expect(row.get('grid-template-rows')).toBe(
      'var(--sidebar-touch-target) 28px',
    );
    const badgeRow = declsOf(
      `${scope} .detailedRow:has(.sessionTreeToggle):has([data-web-shell-pr-badge])`,
    );
    expect(badgeRow.get('grid-template-rows')).toBe(
      'var(--sidebar-touch-target) 36px',
    );
    expect(
      declsOf(
        `${scope} .detailedRow:has(.sessionTreeToggle) .sessionStatusSlot`,
      ).get('top'),
    ).toBe('calc(var(--sidebar-touch-target) / 2)');
  });
});

describe('compact desktop PR row contract', () => {
  it('pins the title minimum width and wrapped marker cluster', () => {
    const row = declsOf('.sessionRow:has(> .compactPrMarkers)');
    expect(row.get('container')).toBe('compact-pr-row / inline-size');
    expect(row.get('flex-wrap')).toBe('wrap');
    expect(row.get('--compact-pr-title-min')).toBe('48px');
    expect(
      declsOf('.sessionRow:has(> .compactPrMarkers) > .sessionText').get(
        'min-width',
      ),
    ).toBe('var(--compact-pr-title-min)');
    const cluster = declsOf('.compactPrMarkers');
    expect(cluster.get('display')).toBe('flex');
    expect(cluster.get('flex-wrap')).toBe('wrap');
    expect(cluster.get('flex')).toBe('1 0 100%');
    expect(cluster.get('order')).toBe('1');
    expect(cluster.get('padding-block-end')).toBe('4px');
    expect(cluster.get('min-width')).toBe('0');
    expect(
      declsOf('.sessionRow:not(.compactTreeRow) > .compactPrMarkers').get(
        'margin-inline-start',
      ),
    ).toBe('-20px');
    expect(
      declsOf('.sessionRow.compactTreeRow > .compactPrMarkers').get(
        'margin-inline-start',
      ),
    ).toBe('-4px');
    expect(
      declsOf(
        '.sessionRow:not(.sessionRowTwoLine):has(> .compactPrMarkers) .sessionStatusSlot',
      ).get('top'),
    ).toBe('17px');
    const inlineRule = declsOf(
      ".sessionRow:has(> .compactPrMarkers[data-compact-pr-mode='inline']) > .compactPrMarkers",
    );
    expect(inlineRule.get('flex')).toBe('0 1 auto');
    expect(inlineRule.get('order')).toBe('0');
    expect(inlineRule.get('padding-block-end')).toBe('0');
    expect(inlineRule.get('max-inline-size')).toBe(
      'var(--compact-pr-marker-limit, none)',
    );
    expect(inlineRule.get('margin-inline-start')).toBe(
      'var(--compact-pr-inline-margin, 0px)',
    );
    expect(
      declsOf(
        ".sessionRow:not(.sessionRowTwoLine):has(> [data-compact-pr-mode='inline']) .sessionStatusSlot",
      ).get('top'),
    ).toBe('50%');
  });

  it('prefers top-level rules but still resolves at-rule-only selectors', () => {
    const css =
      '.probe { flex: 0 1 auto } @media (min-width: 1px) { .probe { order: 1 } .scoped { order: 2 } }';
    expect(declsOf('.probe', css).get('flex')).toBe('0 1 auto');
    expect(declsOf('.probe', css).has('order')).toBe(false);
    expect(declsOf('.scoped', css).get('order')).toBe('2');
  });
});

describe('background status tag stylesheet contract', () => {
  it('pins the trailing grid column rules for :has(.sessionBackgroundTag)', () => {
    expect(
      declsOf('.sessionRow.detailedRow:has(.sessionBackgroundTag)').get(
        'grid-template-columns',
      ),
    ).toBe('minmax(0, 1fr) auto auto auto');
    expect(
      declsOf('.detailedRow:has(.sessionBackgroundTag) .sessionMetaSlot').get(
        'grid-column',
      ),
    ).toBe('4');
  });

  it('scales the tag box and typography with --web-shell-font-scale', () => {
    const tag = declsOf('.sessionBackgroundTag');
    expect(tag.get('font-size')).toBe('var(--web-shell-text-3xs, 10px)');
    expect(tag.get('height')).toBe(
      'calc(16px * var(--web-shell-font-scale, 1))',
    );
  });

  it('mixes background work teal with the sidebar foreground for readable text', () => {
    const tag = declsOf('.sessionBackgroundTag');
    expect(tag.get('color')?.replace(/\s+/g, ' ')).toBe(
      'color-mix( in srgb, var(--session-background-color) 45%, var(--sidebar-foreground) )',
    );
    expect(tag.get('background')?.replace(/\s+/g, ' ')).toBe(
      'color-mix( in srgb, var(--session-background-color) 10%, transparent )',
    );
  });
});

describe('desktop session readings layout contract', () => {
  it('keeps collapsed home-preview padding while the home column spans rows', () => {
    let spanning = '';
    postcss.parse(sidebarCss).walkRules((rule) => {
      rule.walkDecls('grid-area', (decl) => {
        if (decl.value === '1 / 2 / -1 / 3') {
          spanning = rule.selector.replace(/\s+/g, ' ');
        }
      });
    });
    expect(spanning).toContain('.homePopover');
    expect(declsOf('.railLayout.homePopover .homeColumn').get('padding')).toBe(
      '12px',
    );
  });
});
