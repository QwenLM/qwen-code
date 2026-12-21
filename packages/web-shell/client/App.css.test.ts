import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const appCss = postcss.parse(
  readFileSync(new URL('./App.module.css', import.meta.url), 'utf8'),
  { from: fileURLToPath(new URL('./App.module.css', import.meta.url)) },
);

const chatPaneCss = postcss.parse(
  readFileSync(
    new URL('./components/ChatPane.module.css', import.meta.url),
    'utf8',
  ),
  {
    from: fileURLToPath(
      new URL('./components/ChatPane.module.css', import.meta.url),
    ),
  },
);

const chatEditorCss = postcss.parse(
  readFileSync(
    new URL('./components/ChatEditor.module.css', import.meta.url),
    'utf8',
  ),
);

const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

function declarations(rule: Rule): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of (rule.nodes ?? []) as ChildNode[]) {
    if (node.type === 'decl') {
      map.set(node.prop, `${node.value}${node.important ? ' !important' : ''}`);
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
      matches.push(declarations(rule));
    }
  });
  return matches;
}

describe('Chat layout relayout boundary CSS contracts', () => {
  it.each([
    '.appShell',
    '.contextShell',
    '.contextBody',
    '.chatPane',
    '.chatViewWrap',
    '.content',
    '.contentHasMessages',
    '.managedHome',
  ])('pins flex: 1 1 0%% on %s', (selector) => {
    const rules = findRules(appCss, selector);
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.some((decls) => decls.get('flex') === '1 1 0%')).toBe(true);
    expect(rules.some((decls) => decls.get('flex') === '1 1 auto')).toBe(false);
  });

  it('keeps .chatSubtree .chatSurface as display: contents so .content and .footer stay direct flex children of .chatViewWrap', () => {
    const surfaceRules = findRules(appCss, '.chatSubtree .chatSurface');
    expect(surfaceRules).toHaveLength(1);
    expect(surfaceRules[0]?.get('display')).toBe('contents');
  });

  it('pins flex: 1 1 0% on ChatPane .pane .body', () => {
    const bodyRules = findRules(chatPaneCss, '.pane .body');
    expect(bodyRules.length).toBeGreaterThan(0);
    expect(bodyRules.some((decls) => decls.get('flex') === '1 1 0%')).toBe(
      true,
    );
    expect(bodyRules.some((decls) => decls.get('flex') === '1 1 auto')).toBe(
      false,
    );
  });

  it('pins flex: 1 1 0%, min-height: 0, and height: auto on ChatPane .pane .surface', () => {
    const surfaceRules = findRules(chatPaneCss, '.pane .surface');
    expect(surfaceRules.length).toBeGreaterThan(0);
    expect(surfaceRules.some((decls) => decls.get('flex') === '1 1 0%')).toBe(
      true,
    );
    expect(surfaceRules.some((decls) => decls.get('min-height') === '0')).toBe(
      true,
    );
    expect(surfaceRules.some((decls) => decls.get('height') === 'auto')).toBe(
      true,
    );
  });

  it('scopes the visualViewport inset to the outer .chatPane and clears nested .chatPane padding', () => {
    const outer = findRules(appCss, '.app[data-compact-sidebar] .chatPane');
    expect(
      outer.some((decls) =>
        decls
          .get('padding-bottom')
          ?.includes('--web-shell-visual-viewport-inset-bottom'),
      ),
    ).toBe(true);
    const outerOccluded = findRules(
      appCss,
      '.app[data-visual-viewport-occluded] .chatPane',
    );
    expect(outerOccluded.length).toBeGreaterThan(0);
    const nested = findRules(
      appCss,
      '.app[data-compact-sidebar] .chatPane .chatPane',
    );
    expect(nested.some((decls) => decls.get('padding-bottom') === '0')).toBe(
      true,
    );
    const nestedOccluded = findRules(
      appCss,
      '.app[data-visual-viewport-occluded] .chatPane .chatPane',
    );
    expect(
      nestedOccluded.some((decls) => decls.get('padding-bottom') === '0'),
    ).toBe(true);
  });

  it('keeps .chatPane relative with inline-size containment and .content with inline-size containment', () => {
    const chatPaneRules = findRules(appCss, '.chatPane');
    expect(chatPaneRules).toHaveLength(1);
    expect(chatPaneRules[0]?.get('position')).toBe('relative');
    expect(chatPaneRules[0]?.get('container-type')).toBe('inline-size');

    // WebShellTranscript mounts .content directly inside .app without .chatPane.
    const contentRules = findRules(appCss, '.content');
    expect(contentRules).toHaveLength(1);
    expect(contentRules[0]?.get('container-type')).toBe('inline-size');
  });

  it('makes non-empty .chatViewWrap an isolated Blink relayout boundary', () => {
    const wrapRules = findRules(appCss, '.chatViewWrap');
    expect(wrapRules).toHaveLength(2);
    expect([...wrapRules[1]!.keys()].sort()).toEqual([
      '--chat-gutter',
      '--chat-regular-shell-width',
      '--chat-shell-width',
    ]);
    expect(wrapRules[0]?.get('position')).toBe('absolute');
    expect(wrapRules[0]?.get('inset')).toBe('0');
    expect(wrapRules[0]?.get('contain')).toBe('layout size style');
    expect(wrapRules[0]?.get('container-type')).toBe('inline-size');
  });

  it('reserves space below an approval only when the slot has content', () => {
    const [slot] = findRules(appCss, '.approvalOverlay');
    const [active] = findRules(appCss, '.approvalOverlay:not(:empty)');
    expect(slot?.has('margin-bottom')).toBe(false);
    expect(active?.get('margin-bottom')).toBe('8px');
  });

  it('resets .chatViewWrap containment/positioning in empty state and scopes approval positioning there', () => {
    const emptyWrapRules = findRules(appCss, '.appChatEmpty .chatViewWrap');
    expect(emptyWrapRules).toHaveLength(1);
    expect(emptyWrapRules[0]?.get('position')).toBe('static');
    expect(emptyWrapRules[0]?.get('inset')).toBe('auto');
    expect(emptyWrapRules[0]?.get('contain')).toBe('none');
    expect(emptyWrapRules[0]?.get('flex')).toBe('0 0 auto');
    expect(emptyWrapRules[0]?.get('overflow')).toBe('visible');

    // A standalone `.chatViewWithApproval { position: relative }` would
    // downgrade non-empty `.chatViewWrap` from `position: absolute` and break
    // size containment whenever an approval overlay opens.
    expect(findRules(appCss, '.chatViewWithApproval')).toEqual([]);
    const emptyApprovalRules = findRules(
      appCss,
      '.appChatEmpty .chatViewWithApproval',
    );
    expect(emptyApprovalRules).toHaveLength(1);
    expect(emptyApprovalRules[0]?.get('position')).toBe('relative');
  });
});

describe('touch follow-up chip theme tokens', () => {
  it('uses theme tokens for each color declaration in both themes', () => {
    for (const selector of [
      '.mobileFollowupAccept',
      '.mobileFollowupAccept:not(:disabled):hover',
    ]) {
      const rules = findRules(chatEditorCss, selector);
      expect(rules.length, `${selector} exists`).toBeGreaterThan(0);
      const declarations = rules.flatMap((decls) => [...decls.entries()]);
      for (const [property, value] of declarations) {
        if (
          !['background', 'color', 'border', 'border-color'].includes(property)
        ) {
          continue;
        }
        expect(value, `${selector} ${property} uses a theme token`).toMatch(
          /var\(--chat-editor-[\w-]+/,
        );
      }
      const themeTokens = rules
        .flatMap((decls) => [...decls.values()])
        .join(' ')
        .match(/--chat-editor-[\w-]+/g);
      expect(themeTokens, `${selector} uses theme tokens`).not.toBeNull();
      for (const theme of ['.themeDark', '.themeLight']) {
        const declared = new Set<string>();
        findRules(appCss, theme).forEach((decls) => {
          for (const prop of decls.keys()) declared.add(prop);
        });
        for (const token of themeTokens!) {
          expect(declared.has(token), `${theme} declares ${token}`).toBe(true);
        }
      }
    }
  });
});

describe('Collapsed composer FAB contract', () => {
  // The collapsed bar intentionally renders only the safe expand FAB — never
  // a one-tap Stop button in the thumb zone — and signals in-flight turns via
  // a non-interactive running ring around the expand button.
  it('omits collapsed stop FAB rules and styles the non-interactive running ring', () => {
    expect(findRules(appCss, '.collapsedComposerStopButton')).toEqual([]);
    expect(findRules(appCss, '.collapsedComposerStopIcon')).toEqual([]);

    const base = findRules(appCss, '.collapsedComposerButton');
    expect(base.length).toBeGreaterThan(0);
    expect(
      base.some((decls) => decls.get('border')?.includes('var(--border)')),
    ).toBe(true);
    expect(
      base.some((decls) => decls.get('color') === 'var(--foreground)'),
    ).toBe(true);

    const ringRules = findRules(appCss, '.collapsedComposerRunningRing');
    expect(ringRules).toHaveLength(2);
    const defaultRing = ringRules[0]!;
    expect(defaultRing.get('pointer-events')).toBe('none');
    expect(defaultRing.get('border-top-color')).toContain(
      '--status-running-fg',
    );
    expect(defaultRing.get('animation')).toContain('collapsedComposerSpin');

    let hasSpinKeyframes = false;
    appCss.walkAtRules('keyframes', (atRule) => {
      if (atRule.params.trim() === 'collapsedComposerSpin') {
        hasSpinKeyframes = true;
      }
    });
    expect(hasSpinKeyframes).toBe(true);

    let reducedMotionRing: Map<string, string> | undefined;
    appCss.walkAtRules('media', (atRule) => {
      if (!atRule.params.includes('prefers-reduced-motion: reduce')) return;
      atRule.walkRules((rule) => {
        if (
          rule.selectors.map(tidy).includes('.collapsedComposerRunningRing')
        ) {
          reducedMotionRing = declarations(rule);
        }
      });
    });
    expect(reducedMotionRing).toBeDefined();
    expect(reducedMotionRing!.get('animation')).toBe('none');
    expect(reducedMotionRing!.get('border-color')).toContain(
      '--status-running-fg',
    );
  });

  it('optically sizes the collapsed expand icon to 15px', () => {
    const iconRules = findRules(appCss, '.collapsedComposerIcon');
    expect(iconRules).toHaveLength(1);
    expect(iconRules[0]?.get('width')).toBe('15px');
    expect(iconRules[0]?.get('height')).toBe('15px');
  });

  it('styles the multi-slot collapsed voice/live capsule without clipping overlays and stacks scroll-to-bottom + /btw up to 560px', () => {
    const capsule = findRules(appCss, '.collapsedComposerBarCapsule');
    expect(capsule.length).toBeGreaterThan(0);
    expect(capsule[0]!.get('height')).toBe('48px');
    expect(capsule[0]!.get('bottom')).toBe('calc(100% + 8px)');
    expect(capsule[0]!.get('overflow')).toBeUndefined();
    expect(capsule[0]!.get('border-radius')).toBe('999px');

    const emptySlot = findRules(appCss, '.collapsedComposerSlot:empty');
    expect(emptySlot.length).toBeGreaterThan(0);
    expect(emptySlot[0]!.get('display')).toBe('none');

    const hideInactiveLive = findRules(
      appCss,
      ".collapsedComposerBarVoiceActive [data-web-shell-collapsed-live-trigger][data-active='false']",
    );
    expect(hideInactiveLive.length).toBeGreaterThan(0);
    expect(hideInactiveLive[0]!.get('display')).toBe('none');

    const hideIdleVoiceDuringLive = findRules(
      appCss,
      '.collapsedComposerBarLiveActive [data-web-shell-collapsed-voice-trigger]',
    );
    expect(hideIdleVoiceDuringLive.length).toBeGreaterThan(0);
    expect(hideIdleVoiceDuringLive[0]!.get('display')).toBe('none');

    let stackedScrollRule: Map<string, string> | undefined;
    let stackedBtwRule: Map<string, string> | undefined;
    appCss.walkAtRules('media', (atRule) => {
      if (!atRule.params.includes('max-width: 560px')) return;
      atRule.walkRules((rule) => {
        const selectors = rule.selectors.map(tidy);
        if (selectors.includes('.scrollToBottomLayerCollapsedStacked')) {
          stackedScrollRule = declarations(rule);
        }
        if (selectors.includes('.btwPanelCollapsedStacked')) {
          stackedBtwRule = declarations(rule);
        }
      });
    });
    expect(stackedScrollRule).toBeDefined();
    expect(stackedScrollRule!.get('bottom')).toContain(
      '--web-shell-collapsed-composer-inset',
    );
    expect(stackedBtwRule).toBeDefined();
    expect(stackedBtwRule!.get('padding-bottom')).toContain(
      '--web-shell-collapsed-scroll-clearance',
    );
  });

  it('anchors collapsed empty welcome chrome and scopes group clearance to compact shells and rendered floating toggles', () => {
    const collapsedEmptyWrap = findRules(
      appCss,
      '.appChatEmpty[data-compact-sidebar] .chatViewWithMobileComposerBottom.chatViewWithWelcomeMiddle.chatViewWithCustomFooter.chatViewCollapsedEmpty',
    );
    expect(collapsedEmptyWrap).toHaveLength(1);
    expect(collapsedEmptyWrap[0]!.get('position')).toBe('static');

    const collapsedEmptyFooter = findRules(
      appCss,
      '.appChatEmpty .footerCollapsedEmpty',
    );
    expect(collapsedEmptyFooter).toHaveLength(1);
    expect(collapsedEmptyFooter[0]!.get('position')).toBe('absolute');
    expect(collapsedEmptyFooter[0]!.get('bottom')).toBe('0');

    const customFooterBlock = findRules(
      appCss,
      '.appChatEmpty[data-compact-sidebar] .chatViewWithWelcomeMiddle .footerWithCustomFooter.footerCollapsedEmpty',
    );
    expect(customFooterBlock).toHaveLength(1);
    expect(customFooterBlock[0]!.get('display')).toBe('block');

    // .mobileWelcomeGroup stays display: contents outside [data-compact-sidebar]
    // and only becomes a flex box inside [data-compact-sidebar], so bottom
    // padding must be scoped to [data-compact-sidebar] (non-compact touch
    // shells keep --web-shell-bottom-panel-inset on MessageList instead).
    const defaultWelcomeGroup = findRules(appCss, '.mobileWelcomeGroup');
    expect(defaultWelcomeGroup).toHaveLength(1);
    expect(defaultWelcomeGroup[0]!.get('display')).toBe('contents');
    const compactWelcomeGroup = findRules(
      appCss,
      '.appChatEmpty[data-compact-sidebar] .mobileWelcomeGroup',
    );
    expect(compactWelcomeGroup).toHaveLength(1);
    expect(compactWelcomeGroup[0]!.get('display')).toBe('flex');

    expect(
      findRules(appCss, '.appChatEmpty .mobileWelcomeGroupCollapsed'),
    ).toEqual([]);
    const compactWelcomeCollapsed = findRules(
      appCss,
      '.appChatEmpty[data-compact-sidebar] .mobileWelcomeGroupCollapsed',
    );
    expect(compactWelcomeCollapsed).toHaveLength(1);
    expect(compactWelcomeCollapsed[0]!.get('padding-bottom')).toContain(
      '--web-shell-bottom-panel-inset',
    );

    // 56px top clearance is scoped to the explicit floating-toggle modifier,
    // never unconditionally applied whenever a sidebar exists.
    expect(
      findRules(
        appCss,
        '.appChatEmpty.appWithSidebar[data-compact-sidebar] .mobileWelcomeGroupCollapsed',
      ),
    ).toEqual([]);
    const floatingToggleTop = findRules(
      appCss,
      '.appChatEmpty[data-compact-sidebar] .mobileWelcomeGroupCollapsedWithFloatingToggle',
    );
    expect(floatingToggleTop).toHaveLength(1);
    expect(floatingToggleTop[0]!.get('padding-top')).toBe('56px');

    // Keep the welcome composer's editing actions row visible when unfocused
    // if the slot-6 collapse trigger is rendered (defaultMobileComposerCollapsed="always"),
    // while still hiding it on ordinary idle welcome views.
    expect(
      findRules(
        chatEditorCss,
        ".welcome .content:not(:focus-within) .mobileEditingActions[data-mobile-layout='narrow']",
      ),
    ).toEqual([]);
    const welcomeHideIdleActions: Array<Map<string, string>> = [];
    chatEditorCss.walkRules((rule) => {
      const normalized = rule.selectors.map((sel) =>
        tidy(sel).replace(/\(\s+/g, '(').replace(/\s+\)/g, ')'),
      );
      if (
        normalized.includes(
          ".welcome .content:not(:focus-within) .mobileEditingActions[data-mobile-layout='narrow']:not(:has([data-web-shell-mobile-collapse-composer]))",
        )
      ) {
        welcomeHideIdleActions.push(declarations(rule));
      }
    });
    expect(welcomeHideIdleActions).toHaveLength(1);
    expect(welcomeHideIdleActions[0]!.get('display')).toBe('none');
  });
});

describe('Compact visual-viewport keyboard inset and usage bar contracts', () => {
  it('uses the content-box viewport inset for .chatPane and .chatViewWrap with fallback to the full viewport inset', () => {
    const paneRules = findRules(appCss, '.app[data-compact-sidebar] .chatPane');
    expect(paneRules).toHaveLength(1);
    expect(tidy(paneRules[0]!.get('padding-bottom') ?? '')).toBe(
      'var( --web-shell-chat-viewport-inset-bottom, var(--web-shell-visual-viewport-inset-bottom, 0px) )',
    );

    const wrapRules = findRules(
      appCss,
      '.app:not(.appChatEmpty)[data-compact-sidebar] .chatViewWrap',
    );
    expect(wrapRules).toHaveLength(1);
    expect(tidy(wrapRules[0]!.get('bottom') ?? '')).toBe(
      'var( --web-shell-chat-viewport-inset-bottom, var(--web-shell-visual-viewport-inset-bottom, 0px) )',
    );
  });

  it('hides the under-composer usage bar while a compact viewport is keyboard-occluded', () => {
    const usageRules = findRules(
      appCss,
      '.app[data-compact-sidebar][data-visual-viewport-occluded] [data-web-shell-composer-usage]',
    );
    expect(usageRules).toHaveLength(1);
    expect(usageRules[0]!.get('display')).toBe('none');
  });

  it('keeps a single-child mobile editing tail equal-width in the narrowest container tier', () => {
    let singleTailRule: Map<string, string> | undefined;
    chatEditorCss.walkAtRules('container', (atRule) => {
      if (!atRule.params.includes('max-width: 313px')) return;
      atRule.walkRules((rule) => {
        if (
          rule.selectors
            .map(tidy)
            .includes(
              '.editorShell[data-web-shell-mobile-composer] .mobileEditingTail:has(> :only-child)',
            )
        ) {
          singleTailRule = declarations(rule);
        }
      });
    });
    expect(singleTailRule).toBeDefined();
    expect(singleTailRule!.get('flex')).toBe('1 1 0');
  });
});

describe('Scoped root font-scale contract', () => {
  it('binds .app root font-size to the scale token so inherited shell text scales', () => {
    const rules = findRules(appCss, '.app');
    expect(rules.length).toBeGreaterThan(0);
    expect(
      rules.some(
        (decls) =>
          decls.get('font-size') === 'var(--web-shell-text-base, 14px)',
      ),
    ).toBe(true);
  });
});
