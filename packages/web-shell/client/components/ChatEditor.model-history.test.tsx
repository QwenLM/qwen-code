// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';
import { DaemonModelHistory } from './SessionModelHistory';

const coreFocus = vi.hoisted(() => vi.fn());

vi.mock('../hooks/useComposerCore', async (importOriginal) => {
  const React = await import('react');
  const actual =
    await importOriginal<typeof import('../hooks/useComposerCore')>();
  return {
    ...actual,
    useComposerCore: () => ({
      containerRef: React.createRef<HTMLDivElement>(),
      viewRef: { current: null },
      workspaceActionsRef: { current: undefined },
      mobileComposer: false,
      focus: coreFocus,
      submitText: vi.fn(),
      clearText: vi.fn(),
      getText: () => '',
      hasInput: () => false,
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
        focus: coreFocus,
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
        searchInputRef: React.createRef<HTMLInputElement>(),
        searchUiRef: React.createRef<HTMLDivElement>(),
        openHistorySearch: vi.fn(),
        closeSearch: vi.fn(),
        submitSearchMatch: vi.fn(),
        handleSearchKeyDown: vi.fn(),
        handleSearchInput: vi.fn(),
        handleSearchCompositionEnd: vi.fn(),
      },
      showShortcutHints: false,
      followupState: null,
      disabled: false,
      onAcceptFollowup: vi.fn(),
      onDismissFollowup: vi.fn(),
      slashMenu: null,
      openSlashMenu: vi.fn(),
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
    }),
  };
});

vi.mock('../hooks/useAtMentionSources', () => ({
  useAtMentionSources: () => ({
    loadFiles: vi.fn(async () => []),
    loadAgents: vi.fn(async () => []),
    loadSkills: vi.fn(async () => []),
  }),
}));

vi.mock('../hooks/useIsTouchComposer', () => ({
  MODEL_SHEET_QUERY: '(max-width: 768px)',
  TOUCH_COMPOSER_QUERY: '(pointer: coarse)',
  useIsLargeScreen: () => false,
  isCoarsePointerDevice: () => false,
}));

const MODELS = [
  { id: 'alpha', label: 'Alpha' },
  { id: 'beta', label: 'Beta' },
];

describe('ChatEditor modelHistory picker integration', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    coreFocus.mockReset();
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function mountEditor(options: {
    history?: Array<{ id: string }>;
    onBack: (id: string) => unknown;
    disableOnBack?: boolean;
  }) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    function Harness() {
      const [busy, setBusy] = useState(false);
      return (
        <WebShellPortalRootContext.Provider value={container}>
          <I18nProvider language="en">
            <ChatEditor
              onSubmit={vi.fn()}
              currentMode="default"
              availableModes={['default', 'yolo']}
              onSelectMode={vi.fn()}
              currentModel="beta"
              availableModels={MODELS}
              onSelectModel={vi.fn()}
              modelControlsDisabled={busy}
              modelHistory={
                <DaemonModelHistory
                  connection={{
                    status: 'connected',
                    sessionId: 's1',
                    currentModel: 'beta',
                    context: {
                      v: 1,
                      sessionId: 's1',
                      workspaceCwd: '/demo',
                      state: {
                        models: {
                          _meta: { modelHistory: options.history ?? [] },
                        },
                      },
                    },
                  }}
                  models={MODELS}
                  onBack={(id) => {
                    const result = options.onBack(id);
                    if (options.disableOnBack && result !== false) {
                      setBusy(true);
                    }
                    return result;
                  }}
                />
              }
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>
      );
    }

    act(() => root!.render(<Harness />));
    return container;
  }

  it('keeps model history out of the composer until opened, dismisses and focuses composer on switch-back, and stays absent from mode popover', () => {
    const onBack = vi.fn<() => boolean>(() => false);
    const rootEl = mountEditor({
      history: [{ id: 'alpha' }, { id: 'beta' }],
      onBack,
      disableOnBack: true,
    });

    expect(
      rootEl.querySelector('[data-testid="session-model-history"]'),
    ).toBeNull();

    const modeTrigger = rootEl.querySelector(
      '[data-web-shell-mode-button]',
    ) as HTMLButtonElement | null;
    expect(modeTrigger).not.toBeNull();
    act(() => modeTrigger!.click());
    expect(
      rootEl.querySelector('[data-web-shell-mode-popover]'),
    ).not.toBeNull();
    expect(
      rootEl.querySelector('[data-testid="session-model-history"]'),
    ).toBeNull();
    act(() => modeTrigger!.click());

    const modelTrigger = rootEl.querySelector(
      'button[aria-label^="Select Model:"]',
    ) as HTMLButtonElement;
    expect(modelTrigger).not.toBeNull();
    act(() => modelTrigger.click());

    const picker = rootEl.querySelector('[data-web-shell-model-picker]');
    expect(picker).not.toBeNull();
    const history = picker!.querySelector(
      '[data-testid="session-model-history"]',
    );
    expect(history).not.toBeNull();
    expect(history!.textContent).toContain('Alpha → Beta');

    const backButton = history!.querySelectorAll(
      'button',
    )[1] as HTMLButtonElement;
    act(() => backButton.click());
    expect(onBack).toHaveBeenCalledWith('alpha');
    expect(
      rootEl.querySelector('[data-web-shell-model-picker]'),
    ).not.toBeNull();
    expect(coreFocus).not.toHaveBeenCalled();

    onBack.mockReturnValue(true);
    act(() => backButton.click());
    expect(rootEl.querySelector('[data-web-shell-model-picker]')).toBeNull();
    expect(coreFocus).toHaveBeenCalledTimes(1);
    expect(modelTrigger.disabled).toBe(true);
  });

  it('renders no history chrome inside the model picker when the session has no model history', () => {
    const rootEl = mountEditor({ history: [], onBack: vi.fn() });
    const modelTrigger = rootEl.querySelector(
      'button[aria-label^="Select Model:"]',
    ) as HTMLButtonElement;
    act(() => modelTrigger.click());
    const picker = rootEl.querySelector('[data-web-shell-model-picker]');
    expect(picker).not.toBeNull();
    expect(
      picker!.querySelector('[data-testid="session-model-history"]'),
    ).toBeNull();
  });
});
