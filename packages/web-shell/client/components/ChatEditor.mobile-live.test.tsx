/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import {
  act,
  createRef,
  forwardRef,
  useEffect,
  useImperativeHandle,
  type ComponentProps,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';
import type { ComposerIntegrations } from './composer/composer-integrations';
import type { LiveVoiceButtonHandle } from '../live/LiveVoiceButton';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';
import { measureMobileLiveToolbarBudget } from './toolbarDropdown';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

Element.prototype.scrollIntoView = vi.fn();

const mediaQueryState = vi.hoisted(() => ({ coarse: true }));

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: mediaQueryState.coarse && query === TOUCH_COMPOSER_QUERY,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  })),
});

const composerCoreState = vi.hoisted(() => ({
  hasContent: false,
  submitBlocked: false,
}));
const voiceButtonState = vi.hoisted(() => ({
  onActiveChange: undefined as ((active: boolean) => void) | undefined,
}));
const liveVoiceState = vi.hoisted(() => ({
  supported: true,
  active: false,
  prepareOpenFromGesture: vi.fn(),
}));

vi.mock('../hooks/useComposerWorkspace.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useComposerWorkspace.js')>();
  return {
    ...actual,
    useOptionalComposerWorkspace: () => undefined,
  };
});

vi.mock('../hooks/useComposerCore', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/useComposerCore')>();
  return {
    ...actual,
    useComposerCore: () => ({
      containerRef: createRef<HTMLDivElement>(),
      viewRef: { current: null },
      workspaceActionsRef: { current: undefined },
      mobileComposer: mediaQueryState.coarse
        ? {
            textareaRef: createRef<HTMLTextAreaElement>(),
            expandedTextareaRef: createRef<HTMLTextAreaElement>(),
            value: '',
            onChange: vi.fn(),
            onBlur: vi.fn(),
            placeholder: 'Ask anything',
          }
        : undefined,
      focus: vi.fn(),
      submitText: vi.fn(),
      clearText: vi.fn(),
      getText: vi.fn(() => ''),
      hasInput: vi.fn(() => composerCoreState.hasContent),
      hasAttachments: false,
      hasContent: composerCoreState.hasContent,
      canSubmit: composerCoreState.hasContent,
      submitBlocked: composerCoreState.submitBlocked,
      submitPreparing: false,
      pendingImageBatchCount: 0,
      imageDragActive: false,
      clearImageDragState: vi.fn(),
      ingestFiles: vi.fn(),
      imageTransferHandlers: { onDropCapture: vi.fn() },
      handle: {
        focus: vi.fn(),
        insertText: vi.fn(),
        setText: vi.fn(),
        clear: vi.fn(),
        retryLast: vi.fn(),
        addTags: vi.fn(),
        removeInlineTags: vi.fn(),
        submit: vi.fn(),
        hasAttachments: () => false,
      },
      pastedImages: [],
      removeImage: vi.fn(),
      pastedFiles: [],
      removeFile: vi.fn(),
      expandPastedText: vi.fn(),
      composerTags: [],
      removeTopTag: vi.fn(),
      addTags: vi.fn(),
      removeInlineTags: vi.fn(),
      insertText: vi.fn(),
      pressEditingKey: vi.fn(),
      setComposing: vi.fn(),
      resetVerticalColumn: vi.fn(),
      setText: vi.fn(),
      submit: vi.fn(),
      clear: vi.fn(),
      retryLast: vi.fn(),
      replaceEditorText: vi.fn(),
      shellMode: false,
      setShellMode: vi.fn(),
      toggleShellMode: vi.fn(),
      currentMode: 'default',
      sessionName: undefined,
      searchState: {
        searchMode: false,
        searchQuery: '',
        searchMatches: [],
        searchActiveIndex: 0,
        searchInputRef: createRef<HTMLInputElement>(),
        searchUiRef: createRef<HTMLDivElement>(),
        openHistorySearch: vi.fn(),
        closeSearch: vi.fn(),
        submitSearchMatch: vi.fn(),
        handleSearchKeyDown: vi.fn(),
        handleSearchInput: vi.fn(),
        handleSearchCompositionEnd: vi.fn(),
      },
      showShortcutHints: false,
      followupState: { isVisible: false, suggestion: '' },
      disabled: false,
      commands: [],
      slashCommands: [],
      slashMenu: null,
      atMenu: null,
      atMenuLoading: false,
      availableCommands: [],
      referenceItems: [],
      mentionReferenceError: null,
      retryAtMention: vi.fn(),
    }),
  };
});

const TestVoiceButton: NonNullable<ComposerIntegrations['VoiceButton']> = ({
  onActiveChange,
}) => {
  useEffect(() => {
    voiceButtonState.onActiveChange = onActiveChange;
    return () => {
      voiceButtonState.onActiveChange = undefined;
    };
  }, [onActiveChange]);
  return <button type="button" data-testid="voice-button" />;
};

const TestLiveVoiceButton = forwardRef<
  LiveVoiceButtonHandle,
  ComponentProps<NonNullable<ComposerIntegrations['LiveVoiceButton']>>
>(function TestLiveVoiceButton(
  { open, hideInactiveTrigger, onSupportedChange, onActiveChange },
  ref,
) {
  const supported = liveVoiceState.supported;
  const active = liveVoiceState.active;
  useImperativeHandle(
    ref,
    () => ({ prepareOpenFromGesture: liveVoiceState.prepareOpenFromGesture }),
    [],
  );
  useEffect(() => {
    onSupportedChange?.(supported);
  }, [onSupportedChange, supported]);
  useEffect(() => {
    onActiveChange?.(supported && active);
  }, [onActiveChange, active, supported]);
  const inlineVisible = !hideInactiveTrigger || active;
  return (
    <span
      data-testid="live-voice-button"
      data-open={open}
      data-hide-inactive={String(Boolean(hideInactiveTrigger))}
      data-web-shell-live-inline-trigger={inlineVisible ? '' : undefined}
      data-active={String(active)}
    />
  );
});

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
let portalRoot: HTMLDivElement | null = null;

afterEach(() => {
  for (const item of mounted.splice(0)) {
    act(() => item.root.unmount());
    item.container.remove();
  }
  portalRoot?.remove();
  portalRoot = null;
  composerCoreState.hasContent = false;
  composerCoreState.submitBlocked = false;
  liveVoiceState.supported = true;
  liveVoiceState.active = false;
});

function captureResizeObservers() {
  const observers: Array<{
    callback: ResizeObserverCallback;
    targets: Set<Element>;
  }> = [];
  const Original = globalThis.ResizeObserver;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly entry: {
        callback: ResizeObserverCallback;
        targets: Set<Element>;
      };

      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: new Set() };
        observers.push(this.entry);
      }

      observe(target: Element) {
        this.entry.targets.add(target);
      }

      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }

      disconnect() {
        this.entry.targets.clear();
      }
    },
  );
  return {
    fire: (target: Element) => {
      for (const observer of observers) {
        if (observer.targets.has(target)) {
          observer.callback([], {} as ResizeObserver);
        }
      }
    },
    restore: () => {
      vi.stubGlobal('ResizeObserver', Original);
    },
  };
}

describe('ChatEditor mobile Live inline trigger (S2)', () => {
  function setupHarness(initialToolbarWidth = 309, modelExpandedWidth = 104) {
    const resize = captureResizeObservers();
    let toolbarWidthPx = initialToolbarWidth;
    const scrollWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        const cls = String(this.className ?? '');
        if (cls.includes('toolbarLeading')) {
          const modelBtn = this.querySelector('[data-web-shell-model-button]');
          return modelBtn?.textContent?.includes('qwen-test')
            ? 132 + (modelExpandedWidth - 44)
            : 132;
        }
        return 0;
      });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-toolbar-measure="model:collapsed"]')) {
          return { width: 44, height: 44 } as DOMRect;
        }
        if (this.matches('[data-toolbar-measure="model:expanded"]')) {
          return { width: modelExpandedWidth, height: 44 } as DOMRect;
        }
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: 350, height: 120 } as DOMRect;
        }
        const cls = String(this.className ?? '');
        if (cls.includes('toolbarRight')) {
          const liveInline = this.querySelector(
            '[data-web-shell-live-inline-trigger]',
          );
          const stopBtn = this.querySelector('[data-web-shell-composer-stop]');
          const baseWidth = stopBtn ? 180 : 136;
          return {
            width: baseWidth + (liveInline ? 44 : 0),
            height: 44,
          } as DOMRect;
        }
        if (this.hasAttribute('data-web-shell-live-inline-trigger')) {
          return { width: 44, height: 44 } as DOMRect;
        }
        if (cls.includes('toolbar_')) {
          return { width: toolbarWidthPx, height: 44 } as DOMRect;
        }
        return { width: 0, height: 0 } as DOMRect;
      });

    const container = document.createElement('div');
    portalRoot = document.createElement('div');
    portalRoot.dataset.webShellPortalRoot = '';
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    const root = createRoot(container);
    mounted.push({ root, container });

    const renderProps = (
      overrides: Partial<ComponentProps<typeof ChatEditor>> = {},
    ) => {
      act(() => {
        root.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <I18nProvider language="en">
              <ChatEditor
                onSubmit={vi.fn()}
                commands={[]}
                currentMode="yolo"
                onModeChange={vi.fn()}
                currentModel="qwen-test"
                availableModels={[{ id: 'qwen-test' }]}
                onModelChange={vi.fn()}
                visibleToolbarActions={[
                  'addMenu',
                  'approvalMode',
                  'model',
                  'voice',
                ]}
                composerIntegrations={{
                  VoiceButton: TestVoiceButton,
                  LiveVoiceButton: TestLiveVoiceButton,
                }}
                {...overrides}
              />
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
    };

    const getHideInactive = () =>
      container
        .querySelector('[data-testid="live-voice-button"]')!
        .getAttribute('data-hide-inactive');

    return {
      container,
      renderProps,
      getHideInactive,
      setToolbarWidth: (width: number) => {
        toolbarWidthPx = width;
      },
      fireResize: resize.fire,
      cleanup: () => {
        resize.restore();
        rectSpy.mockRestore();
        scrollWidthSpy.mockRestore();
      },
    };
  }

  it.each([true, false])(
    'swaps Live, Continue, Send and Stop (touch: %s)',
    (touch) => {
      mediaQueryState.coarse = touch;
      const h = setupHarness(400);
      const action = {
        label: 'Continue execution',
        pending: false,
        onClick: vi.fn(),
      };
      const play = () =>
        h.container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-continue]',
        );
      const submit = () =>
        h.container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-submit]',
        )!;
      try {
        h.renderProps();
        expect(
          Boolean(
            h.container.querySelector('[data-web-shell-mobile-composer]'),
          ),
        ).toBe(touch);
        expect(submit().hidden).toBe(true);
        expect(h.getHideInactive()).toBe('false');
        h.renderProps({ continueAction: action });
        expect(h.getHideInactive()).toBe('true');
        expect(play()?.getAttribute('aria-label')).toBe(action.label);
        expect(play()?.querySelector('svg')?.getAttribute('fill')).toBe(
          'currentColor',
        );
        const button = play()!;
        button.focus();
        button.dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 1 }),
        );
        h.renderProps({ continueAction: { ...action, pending: true } });
        expect(play()).toBe(button);
        expect(play()?.disabled).toBe(false);
        expect(play()?.getAttribute('aria-disabled')).toBe('true');
        expect(document.activeElement).toBe(button);
        play()!.click();
        expect(action.onClick).toHaveBeenCalledTimes(1);
        composerCoreState.hasContent = true;
        h.renderProps({ continueAction: action });
        expect(play()).toBeNull();
        expect(submit().hidden).toBe(false);
        expect(submit().disabled).toBe(false);
        expect(h.getHideInactive()).toBe('true');
        composerCoreState.hasContent = false;
        h.renderProps({ continueAction: action });
        expect(play()).not.toBeNull();
        const cancel = vi.fn();
        h.renderProps({ isRunning: true, onCancel: cancel });
        expect(play()).toBeNull();
        expect(submit().hidden).toBe(false);
        expect(h.getHideInactive()).toBe('true');
        const stop = submit();
        const repeated = new KeyboardEvent('keydown', {
          key: 'Enter',
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        stop.dispatchEvent(repeated);
        expect(repeated.defaultPrevented).toBe(true);
        stop.dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 2 }),
        );
        expect(cancel).not.toHaveBeenCalled();
        stop.dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 1 }),
        );
        expect(cancel).toHaveBeenCalledTimes(1);
      } finally {
        mediaQueryState.coarse = true;
        h.cleanup();
      }
    },
  );

  it.each([
    [1, 1],
    [2, 1],
    [2, 3],
  ])(
    'allows Stop after a double tap with click counts 1, %i, %i',
    (second, third) => {
      const h = setupHarness(400);
      const resume = vi.fn();
      const cancel = vi.fn();
      try {
        h.renderProps({
          continueAction: {
            label: 'Continue',
            pending: false,
            onClick: resume,
          },
        });
        const button = h.container.querySelector<HTMLButtonElement>(
          '[data-web-shell-composer-continue]',
        )!;
        const tap = (detail: number) => {
          button.dispatchEvent(new Event('touchstart', { bubbles: true }));
          button.dispatchEvent(
            new MouseEvent('click', { bubbles: true, detail }),
          );
        };
        tap(1);
        expect(resume).toHaveBeenCalledOnce();
        h.renderProps({ isRunning: true, onCancel: cancel });
        tap(second);
        expect(cancel).not.toHaveBeenCalled();
        tap(third);
        expect(cancel).toHaveBeenCalledOnce();
      } finally {
        h.cleanup();
      }
    },
  );

  it('keeps Stop actionable for a quick second click after Send', () => {
    composerCoreState.hasContent = true;
    const h = setupHarness(400);
    const cancel = vi.fn();
    try {
      h.renderProps();
      const send = h.container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!;
      send.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      composerCoreState.hasContent = false;
      h.renderProps({ isRunning: true, onCancel: cancel });
      const stop = h.container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-submit]',
      )!;
      stop.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('keeps Continue enabled while draft submission is blocked', () => {
    const h = setupHarness(400);
    composerCoreState.submitBlocked = true;
    try {
      h.renderProps({
        continueAction: { label: 'Continue', pending: false, onClick: vi.fn() },
      });
      const play = h.container.querySelector<HTMLButtonElement>(
        '[data-web-shell-composer-continue]',
      );
      expect(play).not.toBeNull();
      expect(play?.disabled).toBe(false);
      expect(play?.getAttribute('aria-disabled')).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('shows the inline Live trigger on controls-row views and hides it during active voice dictation', () => {
    const h = setupHarness(309);
    try {
      h.renderProps({ mobileControlsRow: true });
      expect(
        h.container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).not.toBeNull();
      expect(h.getHideInactive()).toBe('false');

      act(() => voiceButtonState.onActiveChange?.(true));
      expect(h.getHideInactive()).toBe('true');

      act(() => voiceButtonState.onActiveChange?.(false));
      expect(h.getHideInactive()).toBe('false');
    } finally {
      h.cleanup();
    }
  });

  it('hides at 375px active width, shows at 390px without oscillating on resize, and retreats when Stop mounts', () => {
    const h = setupHarness(309);
    try {
      h.renderProps({ mobileControlsRow: false });
      expect(h.getHideInactive()).toBe('true');

      const toolbar = h.container.querySelector<HTMLElement>(
        '[class*="toolbar_"]',
      )!;
      const toolbarRight = h.container.querySelector<HTMLElement>(
        '[class*="toolbarRight"]',
      )!;
      h.setToolbarWidth(324);
      act(() => h.fireResize(toolbar));
      expect(h.getHideInactive()).toBe('false');

      act(() => h.fireResize(toolbarRight));
      expect(h.getHideInactive()).toBe('false');

      composerCoreState.hasContent = true;
      h.renderProps({ mobileControlsRow: false, isRunning: true });
      expect(h.getHideInactive()).toBe('true');
    } finally {
      h.cleanup();
    }
  });

  it('reserves the Live slot before short model labels when enabled and leaves the full budget untouched when disabled', () => {
    const h = setupHarness(340);
    try {
      h.renderProps({ mobileControlsRow: false, isRunning: false });
      const modelBtn = h.container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
      expect(h.getHideInactive()).toBe('false');
      expect(modelBtn.textContent).not.toContain('qwen-test');

      liveVoiceState.supported = false;
      h.renderProps({ mobileControlsRow: false, isRunning: false });
      expect(h.getHideInactive()).toBe('true');
      expect(modelBtn.textContent).toContain('qwen-test');
    } finally {
      h.cleanup();
    }
  });

  it('keeps the 390px inline trigger mounted across an active Live call without flicker on hang-up, and still protects 375px active calls from label expansion', () => {
    const h = setupHarness(324);
    try {
      h.renderProps({ mobileControlsRow: false });
      expect(h.getHideInactive()).toBe('false');

      // Entering an active Live call flips data-active="true"; a subsequent
      // layout pass (e.g. turn state or resize) must keep mobileLiveTriggerFits
      // true so hanging up never unmounts the trigger for a frame.
      liveVoiceState.active = true;
      h.renderProps({ mobileControlsRow: false });
      const toolbar = h.container.querySelector<HTMLElement>(
        '[class*="toolbar_"]',
      )!;
      act(() => h.fireResize(toolbar));
      expect(h.getHideInactive()).toBe('false');

      liveVoiceState.active = false;
      h.renderProps({ mobileControlsRow: false });
      expect(h.getHideInactive()).toBe('false');
    } finally {
      h.cleanup();
    }

    // On narrow 375px during an active call (41px free without Live, so the
    // inactive trigger does not fit, yet an active trigger is force-mounted
    // at 44px), a 30px competing label MUST NOT expand into the active Live
    // button; once the call ends and the button unmounts, that 30px label can
    // expand normally.
    const narrow = setupHarness(309, 74);
    try {
      liveVoiceState.active = true;
      narrow.renderProps({ mobileControlsRow: false });
      const toolbar = narrow.container.querySelector<HTMLElement>(
        '[class*="toolbar_"]',
      )!;
      act(() => narrow.fireResize(toolbar));
      expect(narrow.getHideInactive()).toBe('true');
      const modelBtn = narrow.container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
      expect(modelBtn.textContent).not.toContain('qwen-test');

      liveVoiceState.active = false;
      narrow.renderProps({ mobileControlsRow: false });
      act(() => narrow.fireResize(toolbar));
      expect(narrow.getHideInactive()).toBe('true');
      expect(modelBtn.textContent).toContain('qwen-test');
    } finally {
      narrow.cleanup();
    }
  });
});

describe('measureMobileLiveToolbarBudget unwrapped-width floor', () => {
  it('uses the unwrapped visible right-children sum as a floor when a transient flex-wrap frame shrinks toolbarRight', () => {
    const toolbarRight = document.createElement('div');
    const voiceBtn = document.createElement('button');
    const liveWrap = document.createElement('span');
    const liveBtn = document.createElement('button');
    liveBtn.setAttribute('data-web-shell-live-inline-trigger', '');
    liveWrap.appendChild(liveBtn);
    const stopBtn = document.createElement('button');
    const sendBtn = document.createElement('button');
    sendBtn.style.marginLeft = '2px';
    const hiddenEl = document.createElement('span');
    toolbarRight.append(voiceBtn, liveWrap, stopBtn, sendBtn, hiddenEl);
    document.body.appendChild(toolbarRight);

    const rectMap = new Map<Element, number>([
      // Transient wrapped frame under-reports toolbarRight as 136px (88px after
      // excluding liveInlineSpace=48) even though voice (44) + stop (44) +
      // send (44 + 2px margin) + two 4px gaps = 142px (with liveWrap excluded).
      [toolbarRight, 136],
      [voiceBtn, 44],
      [liveWrap, 44],
      [liveBtn, 44],
      [stopBtn, 44],
      [sendBtn, 44],
      [hiddenEl, 0],
    ]);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return { width: rectMap.get(this) ?? 0, height: 44 } as DOMRect;
      });

    try {
      // With toolbarRight=136 and liveInlineSpace=48, raw rect width minus live
      // is 88px (which would falsely give availableWidth=92 >= 50 -> fits=true),
      // while unwrapped visible children (excluding liveWrap and hiddenEl) are
      // 44 + 44 + (44 + 2) + 2*4 = 142px (availableWidth=38 < 50 -> fits=false).
      const wrappedLiveEnabled = measureMobileLiveToolbarBudget({
        toolbarWidth: 320,
        leadingWidth: 132,
        currentExpansionWidth: 0,
        gap: 8,
        toolbarRight,
        rightGap: 4,
        toggle: null,
        isMobile: true,
        showAddMenuAction: true,
        mobileVoiceActive: false,
        liveVoiceSupported: true,
        liveInlineAllowed: true,
      });
      expect(wrappedLiveEnabled).toEqual({
        labelBudget: 38,
        mobileLiveTriggerFits: false,
      });

      // On desktop (!isMobile), both the inline-Live subtraction and the
      // unwrapped-children floor stay off even when Live is enabled; only the
      // desktop width toggle space is subtracted.
      const toggleBtn = document.createElement('button');
      toolbarRight.appendChild(toggleBtn);
      rectMap.set(toggleBtn, 32);
      rectMap.set(toolbarRight, 124);
      const desktopLiveEnabled = measureMobileLiveToolbarBudget({
        toolbarWidth: 320,
        leadingWidth: 132,
        currentExpansionWidth: 0,
        gap: 8,
        toolbarRight,
        rightGap: 4,
        toggle: toggleBtn,
        isMobile: false,
        showAddMenuAction: true,
        mobileVoiceActive: false,
        liveVoiceSupported: true,
        liveInlineAllowed: true,
      });
      // effectiveRightWidth = 124 - (32 + 4) = 88 -> availableWidth = 92
      // (enabling the floor on desktop would measure unwrapped children >= 142
      // and drop labelBudget well below 92).
      expect(desktopLiveEnabled).toEqual({
        labelBudget: 92,
        mobileLiveTriggerFits: false,
      });
      toggleBtn.remove();

      // When Live is disabled on mobile, the unwrapped floor stays off so
      // non-Live toolbars keep the pre-PR rect formula unchanged.
      liveWrap.remove();
      rectMap.set(toolbarRight, 88);
      const liveDisabled = measureMobileLiveToolbarBudget({
        toolbarWidth: 320,
        leadingWidth: 132,
        currentExpansionWidth: 0,
        gap: 8,
        toolbarRight,
        rightGap: 4,
        toggle: null,
        isMobile: true,
        showAddMenuAction: true,
        mobileVoiceActive: false,
        liveVoiceSupported: false,
        liveInlineAllowed: false,
      });
      expect(liveDisabled).toEqual({
        labelBudget: 92,
        mobileLiveTriggerFits: false,
      });

      // When a primary action hides the inline Live slot, keep the child-width
      // floor for Live-capable mobile toolbars without reserving a Live slot.
      rectMap.set(toolbarRight, 136);
      const primaryActionVisible = measureMobileLiveToolbarBudget({
        toolbarWidth: 320,
        leadingWidth: 132,
        currentExpansionWidth: 0,
        gap: 8,
        toolbarRight,
        rightGap: 4,
        toggle: null,
        isMobile: true,
        showAddMenuAction: true,
        mobileVoiceActive: false,
        liveVoiceSupported: true,
        liveInlineAllowed: false,
      });
      expect(primaryActionVisible).toEqual({
        labelBudget: 38,
        mobileLiveTriggerFits: false,
      });
    } finally {
      rectSpy.mockRestore();
      toolbarRight.remove();
    }
  });
});
