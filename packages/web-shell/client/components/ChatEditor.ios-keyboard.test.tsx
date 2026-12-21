/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WebShellCustomizationProvider,
  type WebShellAtProvider,
} from '../customization';
import type { AtMentionMenuState } from '../hooks/useAtMentionMenu';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

Element.prototype.scrollIntoView = vi.fn();

class ResizeObserverMock {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

globalThis.ResizeObserver =
  ResizeObserverMock as unknown as typeof ResizeObserver;

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })),
});

interface MockMobileComposer {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  expandedTextareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  placeholder: string;
  onChange: () => void;
  onKeyDown: () => void;
  onBlur: () => void;
  onFocus: () => void;
}

const composerCoreState = vi.hoisted(() => ({
  mobileComposer: null as MockMobileComposer | null,
  atMenu: null as AtMentionMenuState | null,
}));

function atCategoriesMenu(): AtMentionMenuState {
  const provider: WebShellAtProvider = {
    id: 'files',
    label: 'Files',
    description: 'Reference workspace files',
    search: async () => [],
  };
  return {
    from: 0,
    to: 1,
    query: '',
    level: 'categories',
    selectedIndex: 0,
    providers: [
      {
        id: provider.id,
        provider,
        label: 'Files',
        textValue: 'Files',
        description: provider.description,
        tabs: provider.tabs,
        renderItem: provider.renderItem,
      },
    ],
    items: [],
    loading: false,
  };
}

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
      mobileComposer: composerCoreState.mobileComposer,
      focus: vi.fn(),
      submitText: vi.fn(),
      clearText: vi.fn(),
      getText: vi.fn(() => composerCoreState.mobileComposer?.value ?? ''),
      hasInput: vi.fn(() =>
        Boolean(composerCoreState.mobileComposer?.value.length),
      ),
      hasAttachments: false,
      hasContent: Boolean(composerCoreState.mobileComposer?.value.length),
      canSubmit: Boolean(composerCoreState.mobileComposer?.value.length),
      submitBlocked: false,
      submitPreparing: false,
      pendingImageBatchCount: 0,
      imageDragActive: false,
      clearImageDragState: vi.fn(),
      ingestFiles: vi.fn(),
      imageTransferHandlers: {
        onDropCapture: vi.fn(),
        onPasteCapture: vi.fn(),
      },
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
      onAcceptFollowup: vi.fn(),
      onDismissFollowup: vi.fn(),
      slashMenu: null,
      closeSlashMenu: vi.fn(),
      selectSlashCompletion: vi.fn(),
      acceptSlashCompletion: vi.fn(),
      atMenu: composerCoreState.atMenu,
      closeAtMenu: vi.fn(),
      selectAtCompletion: vi.fn(),
      acceptAtCompletion: vi.fn(),
      enterAtCategory: vi.fn(),
      backAtCategories: vi.fn(),
      updateAtSearch: vi.fn(),
      selectAtTab: vi.fn(),
    }),
  };
});

const originalUserAgent = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'userAgent',
);
const originalPlatform = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'platform',
);
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);

function stubNavigator(props: {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
}) {
  Object.defineProperty(navigator, 'userAgent', {
    value: props.userAgent,
    configurable: true,
  });
  Object.defineProperty(navigator, 'platform', {
    value: props.platform,
    configurable: true,
  });
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: props.maxTouchPoints,
    configurable: true,
  });
}

function restoreNavigator() {
  for (const [key, desc] of [
    ['userAgent', originalUserAgent],
    ['platform', originalPlatform],
    ['maxTouchPoints', originalMaxTouchPoints],
  ] as const) {
    if (desc) {
      Object.defineProperty(Navigator.prototype, key, desc);
      delete (navigator as unknown as Record<string, unknown>)[key];
    } else {
      delete (navigator as unknown as Record<string, unknown>)[key];
    }
  }
}

describe('ChatEditor iOS native keyboard-dismiss deduplication', () => {
  const mounted: Array<{
    root: Root;
    container: HTMLDivElement;
    portalRoot: HTMLDivElement;
  }> = [];

  afterEach(() => {
    for (const entry of mounted.splice(0)) {
      act(() => entry.root.unmount());
      entry.container.remove();
      entry.portalRoot.remove();
    }
    composerCoreState.mobileComposer = null;
    composerCoreState.atMenu = null;
    restoreNavigator();
  });

  function mountMobileEditor(
    props: Partial<Parameters<typeof ChatEditor>[0]> = {},
  ) {
    const backend: MockMobileComposer = {
      textareaRef: createRef<HTMLTextAreaElement>(),
      expandedTextareaRef: createRef<HTMLTextAreaElement>(),
      value: 'draft text',
      placeholder: 'Type a message',
      onChange: vi.fn(),
      onKeyDown: vi.fn(),
      onBlur: vi.fn(),
      onFocus: vi.fn(),
    };
    composerCoreState.mobileComposer = backend;
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    mounted.push({ root, container, portalRoot });

    const renderEditor = () => (
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <WebShellCustomizationProvider value={{}}>
          <I18nProvider language="en">
            <ChatEditor
              onSubmit={() => undefined}
              commands={[]}
              showChatWidthToggle={false}
              currentMode="default"
              currentModel="qwen"
              {...props}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>
      </WebShellPortalRootContext.Provider>
    );
    act(() => {
      root.render(renderEditor());
    });
    const rerender = () => {
      act(() => {
        root.render(renderEditor());
      });
    };

    return { container, portalRoot, backend, rerender };
  }

  it('omits the inline and expanded Hide keyboard buttons on iPhone while keeping collapse when blurred', () => {
    stubNavigator({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
    });
    const onCollapseComposer = vi.fn();
    const { container, portalRoot, backend } = mountMobileEditor({
      onCollapseComposer,
    });

    // Blurred: Hide input is present, Hide keyboard is omitted.
    expect(
      container.querySelector('[data-web-shell-mobile-collapse-composer]'),
    ).not.toBeNull();
    expect(container.querySelector('[aria-label="Hide keyboard"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-mobile-editing-keys] button')
        .length,
    ).toBe(8);

    // Focused: Hide input disappears and Hide keyboard stays absent (7 keys).
    act(() => backend.textareaRef.current!.focus());
    expect(
      container.querySelector('[data-web-shell-mobile-collapse-composer]'),
    ).toBeNull();
    expect(container.querySelector('[aria-label="Hide keyboard"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-mobile-editing-keys] button')
        .length,
    ).toBe(7);

    // Expanded editor dialog also omits Hide keyboard while keeping Done.
    const expandButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Expand editor"]',
    );
    expect(expandButton).not.toBeNull();
    act(() => expandButton!.click());
    const dialog = portalRoot.querySelector('[data-web-shell-expanded-editor]');
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector('[aria-label="Hide keyboard"]')).toBeNull();
    expect(
      Array.from(dialog!.querySelectorAll('button')).some(
        (btn) => btn.textContent?.trim() === 'Done',
      ),
    ).toBe(true);
  });

  it('omits the invisible placeholder on iOS welcome screens without onCollapseComposer and matches desktop-UA iPadOS', () => {
    stubNavigator({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    });
    const { container, portalRoot } = mountMobileEditor();

    expect(container.querySelector('[aria-label="Hide keyboard"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-mobile-editing-keys] button')
        .length,
    ).toBe(7);

    // The expanded editor dialog omits Hide keyboard here too.
    const expandButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Expand editor"]',
    );
    expect(expandButton).not.toBeNull();
    act(() => expandButton!.click());
    const dialog = portalRoot.querySelector('[data-web-shell-expanded-editor]');
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector('[aria-label="Hide keyboard"]')).toBeNull();
    expect(
      Array.from(dialog!.querySelectorAll('button')).some(
        (btn) => btn.textContent?.trim() === 'Done',
      ),
    ).toBe(true);
  });

  it('keeps the mention panel open across the iOS tap ordering and closes it when the accessory bar blurs the composer', async () => {
    stubNavigator({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
    });
    const { container, backend, rerender } = mountMobileEditor();
    composerCoreState.atMenu = atCategoriesMenu();
    rerender();
    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-mobile-at-mention-panel]',
    );
    expect(panel).not.toBeNull();
    const row = panel!.querySelector<HTMLButtonElement>('[role="option"]');
    expect(row).not.toBeNull();
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-composer-editor]',
    )!;
    const blurWithNoTarget = () =>
      act(() => {
        textarea.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
        );
      });

    // A bare accessory-bar dismissal carries no pointer event and closes it.
    blurWithNoTarget();
    expect(backend.onBlur).toHaveBeenLastCalledWith(expect.anything(), {
      keepSlashMenu: false,
      keepAtMenu: false,
    });

    // iOS tap order: touchstart -> touchend -> focusout(null) -> mousedown ->
    // click. The blur must not unmount the panel before the row click lands.
    act(() => {
      row!.dispatchEvent(new Event('touchstart', { bubbles: true }));
      row!.dispatchEvent(new Event('touchend', { bubbles: true }));
    });
    blurWithNoTarget();
    expect(backend.onBlur).toHaveBeenLastCalledWith(expect.anything(), {
      keepSlashMenu: false,
      keepAtMenu: true,
    });

    // The keep window expires so a later keyboard dismissal still closes it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    blurWithNoTarget();
    expect(backend.onBlur).toHaveBeenLastCalledWith(expect.anything(), {
      keepSlashMenu: false,
      keepAtMenu: false,
    });
  });

  it('keeps both inline and expanded Hide keyboard buttons functional on Android', () => {
    stubNavigator({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
    });
    const { container, portalRoot, backend } = mountMobileEditor();

    // Blurred without onCollapseComposer: reserved placeholder stays mounted.
    const placeholder = container.querySelector<HTMLButtonElement>(
      '[aria-label="Hide keyboard"]',
    );
    expect(placeholder).not.toBeNull();
    expect(placeholder!.disabled).toBe(true);
    expect(placeholder!.getAttribute('aria-hidden')).toBe('true');

    // Focused: enabled Hide keyboard button blurs the textarea on click.
    act(() => backend.textareaRef.current!.focus());
    const hideInline = container.querySelector<HTMLButtonElement>(
      '[aria-label="Hide keyboard"]',
    );
    expect(hideInline).not.toBeNull();
    expect(hideInline!.disabled).toBe(false);
    act(() => hideInline!.click());
    expect(document.activeElement).not.toBe(backend.textareaRef.current);

    // Expanded editor dialog also renders Hide keyboard and blurs expanded textarea.
    const expandButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Expand editor"]',
    );
    act(() => expandButton!.click());
    const dialog = portalRoot.querySelector('[data-web-shell-expanded-editor]');
    const hideExpanded = dialog!.querySelector<HTMLButtonElement>(
      '[aria-label="Hide keyboard"]',
    );
    expect(hideExpanded).not.toBeNull();
    act(() => backend.expandedTextareaRef.current!.focus());
    expect(document.activeElement).toBe(backend.expandedTextareaRef.current);
    act(() => hideExpanded!.click());
    expect(document.activeElement).not.toBe(
      backend.expandedTextareaRef.current,
    );
  });
});
