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

const composerCoreState = vi.hoisted(() => ({ hasContent: false }));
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
      mobileComposer: {
        textareaRef: createRef<HTMLTextAreaElement>(),
        expandedTextareaRef: createRef<HTMLTextAreaElement>(),
        value: '',
        onChange: vi.fn(),
        onBlur: vi.fn(),
        placeholder: 'Ask anything',
      },
      focus: vi.fn(),
      submitText: vi.fn(),
      clearText: vi.fn(),
      getText: vi.fn(() => ''),
      hasInput: vi.fn(() => composerCoreState.hasContent),
      hasAttachments: false,
      hasContent: composerCoreState.hasContent,
      canSubmit: composerCoreState.hasContent,
      submitBlocked: false,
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
  it('surfaces the inline Live trigger on controls-row views, adapts by toolbar budget on active sessions, and reserves space before short model labels', () => {
    const resize = captureResizeObservers();
    let toolbarWidthPx = 309;
    const scrollWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        const cls = String(this.className ?? '');
        if (cls.includes('toolbarLeading')) {
          const modelBtn = this.querySelector('[data-web-shell-model-button]');
          return modelBtn?.textContent?.includes('qwen-test') ? 192 : 132;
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
          return { width: 104, height: 44 } as DOMRect;
        }
        if (this.matches('[data-web-shell-composer-surface]')) {
          return { width: 350, height: 120 } as DOMRect;
        }
        const cls = String(this.className ?? '');
        if (cls.includes('toolbarRight')) {
          const liveInline = this.querySelector(
            '[data-web-shell-live-inline-trigger][data-active="false"]',
          );
          const stopBtn = this.querySelector('[data-web-shell-composer-stop]');
          const baseWidth = stopBtn ? 180 : 136;
          return {
            width: baseWidth + (liveInline ? 44 : 0),
            height: 44,
          } as DOMRect;
        }
        if (
          this.hasAttribute('data-web-shell-live-inline-trigger') &&
          this.getAttribute('data-active') === 'false'
        ) {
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

    try {
      // Controls-row layout (welcome/new session): inline Live trigger shows at 375px.
      renderProps({ mobileControlsRow: true });
      expect(
        container.querySelector('[data-web-shell-mobile-controls-row]'),
      ).not.toBeNull();
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('false');

      // Active voice dictation hides the inline Live trigger.
      act(() => voiceButtonState.onActiveChange?.(true));
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('true');
      act(() => voiceButtonState.onActiveChange?.(false));
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('false');

      // Compact single-row active toolbar at 375px (309px wide): hides cleanly.
      renderProps({ mobileControlsRow: false });
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('true');

      // Active toolbar at 390px (324px wide): shows and does not oscillate on resize.
      const toolbar = container.querySelector<HTMLElement>(
        '[class*="toolbar_"]',
      )!;
      const toolbarRight = container.querySelector<HTMLElement>(
        '[class*="toolbarRight"]',
      )!;
      toolbarWidthPx = 324;
      act(() => resize.fire(toolbar));
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('false');
      act(() => resize.fire(toolbarRight));
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('false');

      // Running with draft mounts Stop (+44px): inline Live retreats cleanly.
      composerCoreState.hasContent = true;
      renderProps({ mobileControlsRow: false, isRunning: true });
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('true');

      // With 72px free (340 - 132 - 136) vs 60px model label expansion:
      // Live Voice reserves its 46px slot first so a short model name never
      // evicts Live; disabling Live restores the full 72px budget to the label.
      composerCoreState.hasContent = false;
      toolbarWidthPx = 340;
      renderProps({ mobileControlsRow: false, isRunning: false });
      const modelBtn = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('false');
      expect(modelBtn.textContent).not.toContain('qwen-test');

      liveVoiceState.supported = false;
      renderProps({ mobileControlsRow: false, isRunning: false });
      expect(
        container
          .querySelector('[data-testid="live-voice-button"]')!
          .getAttribute('data-hide-inactive'),
      ).toBe('true');
      expect(modelBtn.textContent).toContain('qwen-test');
    } finally {
      resize.restore();
      rectSpy.mockRestore();
      scrollWidthSpy.mockRestore();
    }
  });
});
