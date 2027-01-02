/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })),
});

const composerCoreState = vi.hoisted(() => ({
  shellMode: false,
  mobileFollowup: false,
  latestOptions: undefined as
    | {
        hasFollowupGroup?: boolean;
        onFollowupCursorChange?: (atEnd: boolean) => void;
        onDismissFollowup?: () => void;
        draftScopeKey?: string;
      }
    | undefined,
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
    useComposerCore: (options: {
      hasFollowupGroup?: boolean;
      onFollowupCursorChange?: (atEnd: boolean) => void;
      onDismissFollowup?: () => void;
      draftScopeKey?: string;
    }) => {
      composerCoreState.latestOptions = options;
      const mobileComposer = composerCoreState.mobileFollowup
        ? {
            textareaRef: createRef<HTMLTextAreaElement>(),
            expandedTextareaRef: createRef<HTMLTextAreaElement>(),
            value: '',
            onChange: vi.fn(),
            onKeyDown: vi.fn(),
            onFocus: vi.fn(),
            onBlur: vi.fn(),
            placeholder: 'Ask anything',
          }
        : null;
      return {
        containerRef: createRef<HTMLDivElement>(),
        viewRef: { current: null },
        workspaceActionsRef: { current: undefined },
        mobileComposer,
        focus: vi.fn(),
        submitText: vi.fn(),
        clearText: vi.fn(),
        getText: vi.fn(() => ''),
        hasInput: vi.fn(() => false),
        hasAttachments: false,
        hasContent: false,
        canSubmit: false,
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
        shellMode: composerCoreState.shellMode,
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
        followupState: composerCoreState.mobileFollowup
          ? { isVisible: true, suggestion: 'Run tests' }
          : { isVisible: false, suggestion: '' },
        disabled: false,
        onAcceptFollowup: vi.fn(),
        onDismissFollowup: options.onDismissFollowup,
        slashMenu: null,
        closeSlashMenu: vi.fn(),
        selectSlashCompletion: vi.fn(),
        acceptSlashCompletion: vi.fn(),
        atMenu: null,
        closeAtMenu: vi.fn(),
        selectAtCompletion: vi.fn(),
        acceptAtCompletion: vi.fn(),
        enterAtCategory: vi.fn(),
        backAtCategories: vi.fn(),
        updateAtSearch: vi.fn(),
        selectAtTab: vi.fn(),
      };
    },
  };
});

describe('ChatEditor onShellModeChange', () => {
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
    composerCoreState.shellMode = false;
    composerCoreState.mobileFollowup = false;
    composerCoreState.latestOptions = undefined;
  });

  function mount(
    onShellModeChange: (shellMode: boolean) => void,
    extraProps?: {
      hasFollowupGroup?: boolean;
      onFollowupCursorChange?: (atEnd: boolean) => void;
      onDismissFollowup?: () => void;
      draftScopeKey?: string;
    },
  ) {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    const render = () => {
      act(() => {
        root.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <WebShellCustomizationProvider value={{}}>
              <I18nProvider language="en">
                <ChatEditor
                  onSubmit={() => undefined}
                  commands={[]}
                  showChatWidthToggle={false}
                  currentMode="default"
                  currentModel="qwen"
                  onShellModeChange={onShellModeChange}
                  {...extraProps}
                />
              </I18nProvider>
            </WebShellCustomizationProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
    };
    const entry = { root, container, portalRoot };
    mounted.push(entry);
    render();
    return {
      rerender: render,
      unmount: () => {
        const idx = mounted.indexOf(entry);
        if (idx >= 0) mounted.splice(idx, 1);
        act(() => root.unmount());
        container.remove();
        portalRoot.remove();
      },
    };
  }

  it('notifies parent on shell mode transitions and resets on unmount', () => {
    const onShellModeChange = vi.fn();
    const view = mount(onShellModeChange);
    expect(onShellModeChange).not.toHaveBeenCalled();

    composerCoreState.shellMode = true;
    view.rerender();
    expect(onShellModeChange).toHaveBeenCalledTimes(1);
    expect(onShellModeChange).toHaveBeenLastCalledWith(true);

    composerCoreState.shellMode = false;
    view.rerender();
    expect(onShellModeChange).toHaveBeenCalledTimes(2);
    expect(onShellModeChange).toHaveBeenLastCalledWith(false);

    composerCoreState.shellMode = true;
    view.rerender();
    expect(onShellModeChange).toHaveBeenCalledTimes(3);
    expect(onShellModeChange).toHaveBeenLastCalledWith(true);

    view.unmount();
    expect(onShellModeChange).toHaveBeenCalledTimes(4);
    expect(onShellModeChange).toHaveBeenLastCalledWith(false);
  });

  it('forwards hasFollowupGroup and onFollowupCursorChange to useComposerCore', () => {
    const onFollowupCursorChange = vi.fn();
    const onDismissFollowup = vi.fn();
    mount(() => undefined, {
      hasFollowupGroup: true,
      onFollowupCursorChange,
      onDismissFollowup,
    });
    expect(composerCoreState.latestOptions?.hasFollowupGroup).toBe(true);
    expect(composerCoreState.latestOptions?.onFollowupCursorChange).toBe(
      onFollowupCursorChange,
    );
    expect(composerCoreState.latestOptions?.onDismissFollowup).toBe(
      onDismissFollowup,
    );
  });

  it('forwards draftScopeKey to useComposerCore', () => {
    mount(() => undefined, { draftScopeKey: 'side-task-tab' });
    expect(composerCoreState.latestOptions?.draftScopeKey).toBe(
      'side-task-tab',
    );
  });

  it('disables the mobile follow-up dismiss button when dismiss is omitted', () => {
    composerCoreState.mobileFollowup = true;
    const first = mount(() => undefined);
    const disabled = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-followup-dismiss]',
    );
    expect(disabled).not.toBeNull();
    expect(disabled!.disabled).toBe(true);
    first.unmount();

    const dismiss = vi.fn();
    const second = mount(() => undefined, { onDismissFollowup: dismiss });
    const enabled = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-mobile-followup-dismiss]',
    );
    expect(enabled).not.toBeNull();
    expect(enabled!.disabled).toBe(false);
    act(() => enabled!.click());
    expect(dismiss).toHaveBeenCalledOnce();
    second.unmount();
  });
});
