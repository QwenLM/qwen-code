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
import type { SlashMenuState } from '../hooks/useComposerCore';
import type { AtMentionWorkspaceActions } from '../hooks/useAtMentionSources';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';
import styles from './ChatEditor.module.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

Element.prototype.scrollIntoView = vi.fn();

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })),
});

const composerCoreState = vi.hoisted(() => ({
  viewRef: { current: null } as { current: unknown },
  workspaceActionsRef: { current: undefined } as {
    current: AtMentionWorkspaceActions | undefined;
  },
  slashMenu: null as SlashMenuState | null,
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
      viewRef: composerCoreState.viewRef,
      workspaceActionsRef: composerCoreState.workspaceActionsRef,
      mobileComposer: null,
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
      slashMenu: composerCoreState.slashMenu,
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

describe('ChatEditor slash hover scroll', () => {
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
    composerCoreState.slashMenu = null;
  });

  function renderEditor(
    root: Root,
    portalRoot: HTMLDivElement,
    props: Partial<Parameters<typeof ChatEditor>[0]>,
  ) {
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
                {...props}
              />
            </I18nProvider>
          </WebShellCustomizationProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
  }

  it('keeps selection-driven scrolling alive while a hovered anchor is visible, and closes outside it', () => {
    const firstName = 'suite:other';
    const longName = 'suite:rust:chat';
    composerCoreState.slashMenu = {
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items: [
        {
          id: firstName,
          label: `/${firstName}`,
          apply: `/${firstName} `,
          detail: 'Other',
          category: 'skill',
        },
        {
          id: longName,
          label: `/${longName}`,
          apply: `/${longName} `,
          detail: 'Chat',
          category: 'skill',
        },
      ],
    };
    const editorProps = {
      commands: [
        { name: firstName, description: 'Other', source: 'plugin-command' },
        { name: longName, description: 'Chat', source: 'plugin-command' },
      ],
      skills: [
        { name: firstName, description: 'Other', extensionName: 'suite' },
        { name: longName, description: 'Chat', extensionName: 'suite' },
      ],
    };

    const container = document.createElement('div');
    container.dataset.webShellRoot = '';
    const portalRoot = document.createElement('div');
    portalRoot.dataset.webShellPortalRoot = '';
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    mounted.push({ root, container, portalRoot });
    renderEditor(root, portalRoot, editorProps);

    const options = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-web-shell-slash-menu] [role="option"]',
      ),
    );
    expect(options).toHaveLength(2);
    const option = options[1]!;
    const list = option.closest<HTMLElement>(`.${styles.slashList}`)!;
    const rect = (top: number, bottom: number): DOMRect =>
      ({ top, bottom, left: 0, right: 100, width: 100 }) as DOMRect;
    list.getBoundingClientRect = () => rect(0, 200);
    const anchor = vi
      .spyOn(option, 'getBoundingClientRect')
      .mockReturnValue(rect(100, 130));
    const scrollIntoView = vi
      .spyOn(option, 'scrollIntoView')
      .mockImplementation(() => {
        list.dispatchEvent(new Event('scroll', { bubbles: true }));
      });

    act(() =>
      option.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    composerCoreState.slashMenu!.selectedIndex = 1;
    renderEditor(root, portalRoot, editorProps);
    expect(option.getAttribute('aria-selected')).toBe('true');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    expect(
      document.querySelector('[data-web-shell-slash-detail]'),
    ).not.toBeNull();

    anchor.mockReturnValue(rect(320, 340));
    act(() => list.dispatchEvent(new Event('scroll', { bubbles: true })));
    expect(document.querySelector('[data-web-shell-slash-detail]')).toBeNull();

    // Re-open on hover and verify scrolling above the top edge also closes it.
    anchor.mockReturnValue(rect(100, 130));
    act(() =>
      option.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    expect(
      document.querySelector('[data-web-shell-slash-detail]'),
    ).not.toBeNull();
    anchor.mockReturnValue(rect(-40, -10));
    act(() => list.dispatchEvent(new Event('scroll', { bubbles: true })));
    expect(document.querySelector('[data-web-shell-slash-detail]')).toBeNull();
  });

  it('keeps the hover detail across a catalog rebuild that leaves the command on its row', () => {
    const hovered = 'suite:rust:chat';
    const other = 'suite:other';
    const item = (id: string, detail: string) => ({
      id,
      label: `/${id}`,
      apply: `/${id} `,
      detail,
      category: 'skill' as const,
    });
    const menu = (items: ReturnType<typeof item>[]): SlashMenuState => ({
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items,
    });
    const editorProps = {
      commands: [
        { name: other, description: 'Other', source: 'plugin-command' },
        { name: hovered, description: 'Chat', source: 'plugin-command' },
      ],
      skills: [
        { name: other, description: 'Other', extensionName: 'suite' },
        { name: hovered, description: 'Chat', extensionName: 'suite' },
      ],
    };
    const container = document.createElement('div');
    container.dataset.webShellRoot = '';
    const portalRoot = document.createElement('div');
    portalRoot.dataset.webShellPortalRoot = '';
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    mounted.push({ root, container, portalRoot });
    composerCoreState.slashMenu = menu([
      item(other, 'Other'),
      item(hovered, 'Chat'),
    ]);
    renderEditor(root, portalRoot, editorProps);
    const options = () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-web-shell-slash-menu] [role="option"]',
        ),
      );
    const hover = (index: number) =>
      act(() =>
        options()[index]!.dispatchEvent(
          new MouseEvent('mouseover', { bubbles: true }),
        ),
      );
    const detail = () =>
      document.querySelector('[data-web-shell-slash-detail]');
    hover(1);
    expect(detail()).not.toBeNull();

    // The workspace snapshot replaces the session catalog mid-hover: a fresh
    // array carrying the same commands is not the pointer leaving the row.
    composerCoreState.slashMenu = menu([
      item(other, 'Other'),
      item(hovered, 'Chat'),
    ]);
    renderEditor(root, portalRoot, editorProps);
    expect(detail()).not.toBeNull();

    composerCoreState.slashMenu = menu([item(other, 'Other')]);
    renderEditor(root, portalRoot, editorProps);
    expect(detail()).toBeNull();

    composerCoreState.slashMenu = menu([
      item(other, 'Other'),
      item(hovered, 'Chat'),
    ]);
    renderEditor(root, portalRoot, editorProps);
    hover(1);
    expect(detail()).not.toBeNull();
    // A command inserted above pushes the hovered one to another row, so the
    // pointer is over something else now and the old anchor node is gone.
    composerCoreState.slashMenu = menu([
      item('suite:aaa', 'New'),
      item(other, 'Other'),
      item(hovered, 'Chat'),
    ]);
    renderEditor(root, portalRoot, editorProps);
    expect(detail()).toBeNull();
  });

  it('keeps the card hover placement when a rebuild refreshes it', () => {
    const hovered = 'suite:rust:chat';
    const menu = (detail: string): SlashMenuState => ({
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items: [
        {
          id: hovered,
          label: `/${hovered}`,
          apply: `/${hovered} `,
          detail,
          category: 'skill' as const,
        },
      ],
    });
    const props = (description: string) => ({
      commands: [{ name: hovered, description, source: 'plugin-command' }],
      skills: [{ name: hovered, description, extensionName: 'suite' }],
    });
    const container = document.createElement('div');
    container.dataset.webShellRoot = '';
    container.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 1200,
        top: 0,
        bottom: 800,
        width: 1200,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const portalRoot = document.createElement('div');
    portalRoot.dataset.webShellPortalRoot = '';
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    mounted.push({ root, container, portalRoot });
    composerCoreState.slashMenu = menu('Original description');
    renderEditor(root, portalRoot, props('Original description'));
    const option = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-slash-menu] [role="option"]',
    )!;
    option.getBoundingClientRect = () =>
      ({
        left: 0,
        right: 100,
        top: 0,
        bottom: 30,
        width: 100,
        height: 30,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    act(() =>
      option.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    const side = () =>
      document
        .querySelector('[data-web-shell-slash-detail]')
        ?.getAttribute('data-web-shell-slash-detail-side');
    expect(side()).toBe('right');
    composerCoreState.slashMenu = menu('Refreshed description');
    renderEditor(root, portalRoot, props('Refreshed description'));
    expect(side()).toBe('right');
  });

  it('re-derives the kept card payload when a rebuild changes the row content', () => {
    const hovered = 'suite:rust:chat';
    const item = (detail: string) => ({
      id: hovered,
      label: `/${hovered}`,
      apply: `/${hovered} `,
      detail,
      category: 'skill' as const,
    });
    const menu = (detail: string): SlashMenuState => ({
      kind: 'command',
      from: 0,
      to: 1,
      query: '',
      selectedIndex: 0,
      items: [item(detail)],
    });
    const props = (
      description: string,
      extensionName?: string,
      source = 'plugin-command',
    ) => ({
      commands: [{ name: hovered, description, source }],
      skills: [
        {
          name: hovered,
          description,
          ...(extensionName ? { extensionName } : {}),
        },
      ],
    });
    const container = document.createElement('div');
    container.dataset.webShellRoot = '';
    const portalRoot = document.createElement('div');
    portalRoot.dataset.webShellPortalRoot = '';
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    mounted.push({ root, container, portalRoot });
    composerCoreState.slashMenu = menu('Original description');
    renderEditor(root, portalRoot, props('Original description', 'suite'));
    const card = () => document.querySelector('[data-web-shell-slash-detail]');
    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-slash-menu] [role="option"]',
        )!
        .dispatchEvent(new MouseEvent('mouseover', { bubbles: true })),
    );
    expect(card()?.textContent).toContain('Original description');

    // The row keeps its command and its position, but the catalog rewrote the
    // text: the card must not keep the pre-rebuild snapshot.
    composerCoreState.slashMenu = menu('Refreshed description');
    renderEditor(root, portalRoot, props('Refreshed description', 'suite'));
    expect(card()?.textContent).toContain('Refreshed description');
    expect(card()?.textContent).not.toContain('Original description');

    // An extension-only row is a supported state: the description goes away
    // but the badge still explains the command, so the card stays open.
    composerCoreState.slashMenu = menu('');
    renderEditor(root, portalRoot, props('', 'suite'));
    expect(card()).not.toBeNull();
    expect(card()?.textContent).toContain('suite');

    // A rebuilt extension moves the card header with the row.
    composerCoreState.slashMenu = menu('Refreshed description');
    renderEditor(
      root,
      portalRoot,
      props('Refreshed description', 'other-suite'),
    );
    expect(card()?.textContent).toContain('other-suite');
    // The header is re-derived too: the new extension no longer prefixes the
    // command name, so the card must show it in full rather than the stripped
    // form the previous extension produced.
    expect(card()?.textContent).toContain('suite:rust:chat');

    // Nothing left to explain — no description, and no extension derivable
    // from either the skill entry or a plugin-style command name: the card
    // closes instead of showing an empty box.
    composerCoreState.slashMenu = menu('');
    renderEditor(root, portalRoot, props('', undefined, 'skill-dir-command'));
    expect(card()).toBeNull();

    // A closed card stays closed across a rebuild. The anchor still points at
    // the row hovered before it closed, so the rebuild can resolve a payload
    // for it; without the guard the reducer would dereference a null current.
    composerCoreState.slashMenu = menu('Back with a description');
    renderEditor(root, portalRoot, props('Back with a description', 'suite'));
    expect(card()).toBeNull();
  });
});
