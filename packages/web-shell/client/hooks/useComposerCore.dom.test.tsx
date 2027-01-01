// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkDraftEscape,
  checkMenuEscape,
} from './useComposerCore.followup-escape.test-utils';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, useLayoutEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  type ComposerSubmitCommit,
  addInlineTagEffect,
  clearComposerDraftIfMatches,
  captureComposerDraftGuard,
  getInlineComposerTags,
  useComposerCore,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from './useComposerCore';
import { getPromptHistoryStorageKey } from './useInputHistory';
import { createFakeIndexedDB } from '../test/fake-indexeddb';
import type {
  UserMessageContentParser,
  WebShellComposerInput,
} from '../customization';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

function Harness({
  composerInput,
  onSubmit,
  prepareSubmit,
  submitDisabled,
  renderComposerTag,
  renderComposerTagTooltip,
  onFileTagClick,
  parseUserMessageContent,
  followupState,
  onAcceptFollowup,
  onDismissFollowup,
  hasFollowupGroup,
  sessionId,
  atWorkspaceCwd,
  composerScopeKey,
  disableLegacyHistoryFallback,
  shellModeEnabled,
  oneShotShellMode,
  commands,
  allowEmptySlashMenu,
  cycleModeOnTab,
  onCycleMode,
  onFocusFooter,
  onImageIngestionNotice,
  workspaceUploadBusy,
  fileDragEnabled,
  attachmentsEnabled,
  persistFileReferences,
  disabled,
}: {
  composerInput?: WebShellComposerInput;
  onSubmit: ReturnType<typeof vi.fn>;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  submitDisabled?: UseComposerCoreOptions['submitDisabled'];
  renderComposerTag?: () => ReactNode;
  renderComposerTagTooltip?: () => ReactNode;
  onFileTagClick?: UseComposerCoreOptions['onFileTagClick'];
  parseUserMessageContent?: UserMessageContentParser;
  followupState?: {
    isVisible: boolean;
    shownAt: number;
    suggestion: string | null;
  };
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
  onDismissFollowup?: UseComposerCoreOptions['onDismissFollowup'];
  hasFollowupGroup?: UseComposerCoreOptions['hasFollowupGroup'];
  sessionId?: string;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  disableLegacyHistoryFallback?: boolean;
  shellModeEnabled?: boolean;
  oneShotShellMode?: boolean;
  commands?: UseComposerCoreOptions['commands'];
  allowEmptySlashMenu?: boolean;
  cycleModeOnTab?: boolean;
  onCycleMode?: UseComposerCoreOptions['onCycleMode'];
  onFocusFooter?: UseComposerCoreOptions['onFocusFooter'];
  onImageIngestionNotice?: UseComposerCoreOptions['onImageIngestionNotice'];
  workspaceUploadBusy?: boolean;
  fileDragEnabled?: UseComposerCoreOptions['fileDragEnabled'];
  attachmentsEnabled?: UseComposerCoreOptions['attachmentsEnabled'];
  persistFileReferences?: boolean;
  disabled?: UseComposerCoreOptions['disabled'];
}) {
  const composer = useComposerCore({
    onSubmit,
    prepareSubmit,
    submitDisabled,
    commands: commands ?? [],
    allowEmptySlashMenu,
    cycleModeOnTab,
    onCycleMode,
    onFocusFooter,
    editorTheme: {},
    renderComposerTag,
    renderComposerTagTooltip,
    onFileTagClick,
    parseUserMessageContent,
    followupState,
    onAcceptFollowup,
    onDismissFollowup,
    hasFollowupGroup,
    sessionId,
    atWorkspaceCwd,
    composerScopeKey,
    disableLegacyHistoryFallback,
    shellModeEnabled,
    oneShotShellMode,
    composerInput,
    composerInputVersion: composerInput ? 1 : undefined,
    onImageIngestionNotice,
    workspaceUploadBusy,
    fileDragEnabled,
    attachmentsEnabled,
    persistFileReferences,
    disabled,
  });
  latest = composer;

  return (
    <div data-web-shell-composer-surface {...composer.imageTransferHandlers}>
      <div ref={composer.containerRef} />
      <input data-testid="composer-surface-input" />
    </div>
  );
}

async function mount({
  composerInput,
  onSubmit = vi.fn(),
  prepareSubmit,
  submitDisabled,
  renderComposerTag,
  renderComposerTagTooltip,
  onFileTagClick,
  parseUserMessageContent,
  followupState,
  onAcceptFollowup,
  onDismissFollowup,
  hasFollowupGroup,
  sessionId,
  atWorkspaceCwd,
  composerScopeKey,
  disableLegacyHistoryFallback,
  shellModeEnabled,
  oneShotShellMode,
  commands,
  allowEmptySlashMenu,
  cycleModeOnTab,
  onCycleMode,
  onFocusFooter,
  onImageIngestionNotice,
  workspaceUploadBusy,
  fileDragEnabled,
  attachmentsEnabled,
  persistFileReferences,
  disabled,
  language = 'en',
}: {
  composerInput?: WebShellComposerInput;
  onSubmit?: ReturnType<typeof vi.fn>;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  submitDisabled?: UseComposerCoreOptions['submitDisabled'];
  renderComposerTag?: () => ReactNode;
  renderComposerTagTooltip?: () => ReactNode;
  onFileTagClick?: UseComposerCoreOptions['onFileTagClick'];
  parseUserMessageContent?: UserMessageContentParser;
  followupState?: {
    isVisible: boolean;
    shownAt: number;
    suggestion: string | null;
  };
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
  onDismissFollowup?: UseComposerCoreOptions['onDismissFollowup'];
  hasFollowupGroup?: UseComposerCoreOptions['hasFollowupGroup'];
  sessionId?: string;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  disableLegacyHistoryFallback?: boolean;
  shellModeEnabled?: boolean;
  oneShotShellMode?: boolean;
  commands?: UseComposerCoreOptions['commands'];
  allowEmptySlashMenu?: boolean;
  cycleModeOnTab?: boolean;
  onCycleMode?: UseComposerCoreOptions['onCycleMode'];
  onFocusFooter?: UseComposerCoreOptions['onFocusFooter'];
  onImageIngestionNotice?: UseComposerCoreOptions['onImageIngestionNotice'];
  workspaceUploadBusy?: boolean;
  fileDragEnabled?: UseComposerCoreOptions['fileDragEnabled'];
  attachmentsEnabled?: UseComposerCoreOptions['attachmentsEnabled'];
  persistFileReferences?: boolean;
  disabled?: UseComposerCoreOptions['disabled'];
  language?: WebShellLanguage;
} = {}) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);

  let currentPortalRoot: HTMLElement | null = null;
  let currentLanguage: WebShellLanguage = language;
  let currentSessionId = sessionId;
  let currentCommands = commands;
  let currentAllowEmptySlashMenu = allowEmptySlashMenu;
  let currentWorkspaceCwd = atWorkspaceCwd;
  let currentComposerScopeKey = composerScopeKey;
  let currentAttachmentsEnabled = attachmentsEnabled;
  const render = () => {
    root!.render(
      <WebShellPortalRootContext.Provider value={currentPortalRoot}>
        <I18nProvider language={currentLanguage}>
          <Harness
            composerInput={composerInput}
            onSubmit={onSubmit}
            prepareSubmit={prepareSubmit}
            submitDisabled={submitDisabled}
            renderComposerTag={renderComposerTag}
            renderComposerTagTooltip={renderComposerTagTooltip}
            onFileTagClick={onFileTagClick}
            parseUserMessageContent={parseUserMessageContent}
            followupState={followupState}
            onAcceptFollowup={onAcceptFollowup}
            onDismissFollowup={onDismissFollowup}
            hasFollowupGroup={hasFollowupGroup}
            sessionId={currentSessionId}
            atWorkspaceCwd={currentWorkspaceCwd}
            composerScopeKey={currentComposerScopeKey}
            disableLegacyHistoryFallback={disableLegacyHistoryFallback}
            shellModeEnabled={shellModeEnabled}
            oneShotShellMode={oneShotShellMode}
            commands={currentCommands}
            allowEmptySlashMenu={currentAllowEmptySlashMenu}
            cycleModeOnTab={cycleModeOnTab}
            onCycleMode={onCycleMode}
            onFocusFooter={onFocusFooter}
            onImageIngestionNotice={onImageIngestionNotice}
            workspaceUploadBusy={workspaceUploadBusy}
            fileDragEnabled={fileDragEnabled}
            attachmentsEnabled={currentAttachmentsEnabled}
            persistFileReferences={persistFileReferences}
            disabled={disabled}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  };

  await act(async () => {
    render();
  });
  return {
    onSubmit,
    setLanguage(next: WebShellLanguage) {
      currentLanguage = next;
      act(() => render());
    },
    setCommands(next: UseComposerCoreOptions['commands']) {
      currentCommands = next;
      act(() => render());
    },
    setAllowEmptySlashMenu(next: boolean) {
      currentAllowEmptySlashMenu = next;
      act(() => render());
    },
    setPortalRoot(portalRoot: HTMLElement | null) {
      currentPortalRoot = portalRoot;
      act(() => render());
    },
    switchSession(
      nextSessionId: string | undefined,
      nextWorkspaceCwd: string | undefined,
      nextAttachmentsEnabled = currentAttachmentsEnabled,
      nextComposerScopeKey = currentComposerScopeKey,
    ) {
      currentSessionId = nextSessionId;
      currentWorkspaceCwd = nextWorkspaceCwd;
      currentAttachmentsEnabled = nextAttachmentsEnabled;
      currentComposerScopeKey = nextComposerScopeKey;
      act(() => render());
    },
    rerender() {
      act(() => render());
    },
    setAttachmentsEnabled(enabled: boolean) {
      currentAttachmentsEnabled = enabled;
      act(() => render());
    },
  };
}

async function waitForImageIngestion() {
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(latest!.pendingImageBatchCount).toBe(0);
  });
}

async function flushDraftAttachments() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const SESSION_A_DRAFT_KEY = getSessionDraftKey('session-a');

afterEach(() => {
  act(() => root?.unmount());
  vi.useRealTimers();
  container?.remove();
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (
      key?.startsWith('qwen-web-shell-command-history') ||
      key?.startsWith('qwen-web-shell-history') ||
      key?.startsWith('qwen-web-shell-session-draft:') ||
      key?.startsWith('qwen-web-shell-pending-task-draft:')
    ) {
      localStorage.removeItem(key);
    }
  }
  document.getElementById('web-shell-tooltip-styles')?.remove();
  root = null;
  container = null;
  latest = null;
  vi.unstubAllGlobals();
});

function pressHistoryKey(key: 'ArrowUp' | 'ArrowDown') {
  const editor = container!.querySelector('.cm-content')!;
  editor.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      code: key,
      bubbles: true,
    }),
  );
}

function blurEditor() {
  container!.querySelector('.cm-editor')!.dispatchEvent(new FocusEvent('blur'));
}

function getSessionDraftKey(sessionId: string): string {
  return `qwen-web-shell-session-draft:${encodeURIComponent(sessionId)}`;
}

function getPendingTaskDraftKey(workspaceCwd: string): string {
  return `qwen-web-shell-pending-task-draft:${encodeURIComponent(workspaceCwd)}`;
}

describe('useComposerCore tooltip portal', () => {
  it('moves the CodeMirror tooltip portal and styles into the shared shadow root', async () => {
    const { setPortalRoot } = await mount();
    const tooltipPortal = document.querySelector(
      '[data-web-shell-tooltip-portal]',
    );
    expect(tooltipPortal?.parentElement).toBe(document.body);

    const host = document.createElement('div');
    document.body.append(host);
    const shadowRoot = host.attachShadow({ mode: 'open' });
    const portalRoot = document.createElement('div');
    shadowRoot.append(portalRoot);

    setPortalRoot(portalRoot);

    expect(tooltipPortal?.parentElement).toBe(portalRoot);
    expect(
      shadowRoot.getElementById('web-shell-tooltip-styles'),
    ).not.toBeNull();
    host.remove();
  });
});

describe('custom inline draft tags', () => {
  const tag = {
    id: 'orders',
    value: 'Orders',
    kind: 'custom-reference',
    serialized: '<ref:orders>',
  };
  const parseUserMessageContent: UserMessageContentParser = (content) =>
    content
      .split(/(<ref:orders>)/)
      .map((text) =>
        text === tag.serialized ? { type: 'tag', tag } : { type: 'text', text },
      );

  it('restores only the inserted occurrence after saving, and preserves a literal-only draft', async () => {
    const options = { sessionId: 'custom-inline', parseUserMessageContent };
    await mount(options);
    act(() => {
      latest!.setText(`literal ${tag.serialized} and `);
      latest!.addTags([{ ...tag, metadata: { unavailable: BigInt(1) } }], {
        placement: 'inline',
      });
      latest!.insertText(' afterward');
      window.dispatchEvent(new Event('pagehide'));
    });
    const original = latest!.getText();
    const storageKey = getSessionDraftKey(options.sessionId);
    expect(localStorage.getItem(storageKey)).toContain(original);

    act(() => root!.unmount());
    container!.remove();
    await mount(options);
    expect(latest!.getText()).toBe(original);
    const editor = container!.querySelector('.cm-content')!;
    expect(editor.textContent).toContain(
      `literal ${tag.serialized} and Orders`,
    );
    const remove = editor.querySelector<HTMLButtonElement>(
      '[aria-label="Remove Orders"]',
    )!;
    act(() => {
      remove.click();
      window.dispatchEvent(new Event('pagehide'));
    });
    const remaining = latest!.getText();
    expect(remaining.split(tag.serialized)).toHaveLength(2);
    act(() => root!.unmount());
    container!.remove();
    await mount(options);
    expect(latest!.getText()).toBe(remaining);
    expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([]);
  });

  it('hydrates legacy drafts on mount and session switch without covering a saved file tag', async () => {
    const before = `look at ${tag.serialized}`;
    const after = `${tag.serialized} and ${tag.serialized}`;
    localStorage.setItem(getSessionDraftKey('custom-legacy'), before);
    localStorage.setItem(
      getSessionDraftKey('mixed-legacy'),
      '\0qwen-file-draft:1:' +
        JSON.stringify({
          text: after,
          inlineTags: [
            {
              start: 0,
              end: tag.serialized.length,
              tag: { ...tag, kind: 'file' },
            },
          ],
          tags: [],
        }),
    );
    const mounted = await mount({
      sessionId: 'custom-legacy',
      parseUserMessageContent,
      persistFileReferences: true,
    });
    expect(latest!.getText()).toBe(before);
    expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([tag]);
    mounted.switchSession('mixed-legacy', undefined);
    expect(latest!.getText()).toBe(after);
    expect(
      getInlineComposerTags(latest!.viewRef.current!).map((item) => item.kind),
    ).toEqual(['file', tag.kind]);
  });

  it('keeps a legacy draft editable when the parser changes the source', async () => {
    const sessionId = 'custom-lossy-parser';
    const text = `keep this ${tag.serialized}`;
    localStorage.setItem(getSessionDraftKey(sessionId), text);
    await mount({
      sessionId,
      parseUserMessageContent: () => [{ type: 'tag', tag }],
    });
    expect(latest!.getText()).toBe(text);
    expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([]);
  });

  it('restores large drafts after the first frame and decorates each reference once', async () => {
    vi.useFakeTimers({
      toFake: ['requestAnimationFrame', 'cancelAnimationFrame'],
    });
    const parser = vi.fn(parseUserMessageContent);
    const text = `${tag.serialized} ${tag.serialized}\n${'draft\n'.repeat(12_000)}`;
    localStorage.setItem(
      getSessionDraftKey('large'),
      '\0qwen-file-draft:1:' +
        JSON.stringify({
          text,
          tags: [],
          inlineTags: [
            {
              start: 0,
              end: tag.serialized.length,
              tag: { ...tag, kind: 'file' },
            },
          ],
          customInlineRanges: [
            {
              start: tag.serialized.length + 1,
              end: tag.serialized.length * 2 + 1,
            },
          ],
        }),
    );
    const mounted = await mount({
      sessionId: 'small',
      parseUserMessageContent: parser,
      persistFileReferences: true,
    });
    const view = latest!.viewRef.current!;
    const update = vi.spyOn(view, 'update');
    const addedKinds = () =>
      update.mock.calls.flatMap(([transactions]) =>
        transactions.flatMap((transaction) =>
          transaction.effects.flatMap((effect) =>
            effect.is(addInlineTagEffect) ? [effect.value.tag.kind] : [],
          ),
        ),
      );

    mounted.switchSession('large', undefined);
    expect(latest!.getText()).toBe(text);
    expect(view.state.selection.main.anchor).toBe(text.length);
    expect(addedKinds()).toEqual(['file']);
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(parser).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(parser).toHaveBeenCalledExactlyOnceWith(text);
    expect(addedKinds()).toEqual(['file', tag.kind]);
    expect(view.state.selection.main.anchor).toBe(text.length);
    expect(latest!.getText()).toBe(text);
    update.mockRestore();
  });

  it.each(['switch', 'unmount'])(
    'preserves a pending chip range when editing immediately before %s',
    async (action) => {
      vi.useFakeTimers({
        toFake: ['requestAnimationFrame', 'cancelAnimationFrame'],
      });
      const parser = vi.fn(parseUserMessageContent);
      const sessionId = 'pending';
      const text = `${tag.serialized} \n${'draft\n'.repeat(12_000)}`;
      localStorage.setItem(
        getSessionDraftKey(sessionId),
        '\0qwen-file-draft:1:' +
          JSON.stringify({
            text,
            tags: [],
            inlineTags: [],
            customInlineRanges: [{ start: 0, end: tag.serialized.length }],
          }),
      );
      const mounted = await mount({
        sessionId,
        parseUserMessageContent: parser,
      });
      act(() => {
        latest!.viewRef.current!.dispatch({
          changes: { from: 0, insert: `literal ${tag.serialized} and ` },
          userEvent: 'input.type',
        });
      });
      const edited = latest!.getText();
      if (action === 'switch') {
        mounted.switchSession('other', undefined);
        expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([]);
      } else {
        act(() => root!.unmount());
        container!.remove();
      }
      act(() => {
        vi.advanceTimersToNextFrame();
        vi.advanceTimersToNextFrame();
      });
      expect(parser).not.toHaveBeenCalled();

      if (action === 'switch') {
        mounted.switchSession(sessionId, undefined);
      } else {
        await mount({ sessionId, parseUserMessageContent: parser });
      }
      expect(latest!.getText()).toBe(edited);
      act(() => {
        vi.advanceTimersToNextFrame();
        vi.advanceTimersToNextFrame();
      });
      expect(parser).toHaveBeenCalledExactlyOnceWith(edited);
      expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([tag]);
      expect(container!.querySelector('.cm-content')!.textContent).toContain(
        `literal ${tag.serialized} and Orders`,
      );
    },
  );
});

describe('useComposerCore history and drafts', () => {
  it.each([
    ['panel', 'ArrowUp', false],
    ['panel', 'ArrowDown', false],
    ['search', 'ArrowUp', false],
    ['search', 'ArrowDown', false],
    ['panel', 'ArrowUp', true],
    ['panel', 'ArrowDown', true],
    ['search', 'ArrowUp', true],
    ['search', 'ArrowDown', true],
  ] as const)(
    'keeps caret control after a wrapped %s recall followed by %s (paged: %s)',
    async (recall, key, paged) => {
      const entry = 'line one line two line three';
      localStorage.setItem(
        getPromptHistoryStorageKey(),
        JSON.stringify([entry, 'middle prompt', 'newest prompt']),
      );
      const onFocusFooter = vi.fn(() => true);
      await mount({ onFocusFooter });
      act(() => latest!.setText('unsent draft'));
      if (paged) {
        act(() => pressHistoryKey('ArrowUp'));
        expect(latest!.getText()).toBe('newest prompt');
      }
      act(() => latest!.searchState.openHistorySearch());
      if (recall === 'panel') {
        act(() => latest!.searchState.restoreSearchMatch!(entry));
        act(() => latest!.searchState.closeSearch(false));
      } else {
        act(() =>
          latest!.searchState.handleSearchInput({
            target: { value: 'line two' },
            nativeEvent: { isComposing: false },
          } as unknown as React.ChangeEvent<HTMLInputElement>),
        );
        act(() =>
          latest!.searchState.handleSearchKeyDown({
            key: 'Tab',
            nativeEvent: { isComposing: false },
            preventDefault: vi.fn(),
          } as unknown as React.KeyboardEvent<HTMLInputElement>),
        );
      }
      expect(latest!.getText()).toBe(entry);
      const view = latest!.viewRef.current!;
      vi.spyOn(view, 'coordsAtPos').mockImplementation((position) => {
        const top =
          position === 0 ? 0 : position === view.state.doc.length ? 44 : 22;
        return { left: 0, right: 1, top, bottom: top + 22 };
      });
      act(() => view.dispatch({ selection: { anchor: 12 } }));
      act(() => pressHistoryKey(key));
      expect(latest!.getText()).toBe(entry);
      expect(onFocusFooter).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'keeps ArrowDown in a short panel recall until paging returns to its draft (paged: %s)',
    async (paged) => {
      const entry = 'short entry';
      localStorage.setItem(
        getPromptHistoryStorageKey(),
        JSON.stringify([entry, 'newest prompt']),
      );
      const onFocusFooter = vi.fn(() => true);
      await mount({ onFocusFooter });
      act(() => latest!.setText('unsent draft'));
      if (paged) {
        act(() => pressHistoryKey('ArrowUp'));
        expect(latest!.getText()).toBe('newest prompt');
      }
      act(() => latest!.searchState.restoreSearchMatch!(entry));
      act(() => pressHistoryKey('ArrowDown'));
      expect(latest!.getText()).toBe(entry);
      expect(onFocusFooter).not.toHaveBeenCalled();

      act(() => pressHistoryKey('ArrowUp'));
      expect(latest!.getText()).toBe('newest prompt');
      act(() => pressHistoryKey('ArrowDown'));
      expect(latest!.getText()).toBe(entry);
      act(() => pressHistoryKey('ArrowDown'));
      expect(onFocusFooter).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['ArrowUp', 'ArrowDown'] as const)(
    'keeps a selected history entry when pressing %s',
    async (key) => {
      const entry = 'recalled entry';
      localStorage.setItem(
        getPromptHistoryStorageKey(),
        JSON.stringify(['older prompt', entry]),
      );
      await mount();
      act(() => pressHistoryKey('ArrowUp'));
      expect(latest!.getText()).toBe(entry);
      const view = latest!.viewRef.current!;
      act(() => view.dispatch({ selection: { anchor: 2, head: 8 } }));
      act(() => pressHistoryKey(key));
      expect(latest!.getText()).toBe(entry);
    },
  );

  it.each(['ArrowUp', 'ArrowDown'] as const)(
    'keeps hard-newline history text while %s moves inside it',
    async (key) => {
      const entry = 'line one\nline two\nline three';
      localStorage.setItem(
        getPromptHistoryStorageKey(),
        JSON.stringify(['older prompt', entry]),
      );
      await mount();
      act(() => latest!.setText('unsent draft'));
      act(() => pressHistoryKey('ArrowUp'));
      const view = latest!.viewRef.current!;
      act(() => view.dispatch({ selection: { anchor: 12 } }));
      act(() => pressHistoryKey(key));
      expect(latest!.getText()).toBe(entry);
    },
  );

  it('places the caret after a draft restored on initial mount', async () => {
    localStorage.setItem(
      getSessionDraftKey('restored-session'),
      'restored draft',
    );

    const mounted = await mount({
      sessionId: 'restored-session',
      atWorkspaceCwd: '/workspace/shared',
    });

    const view = latest!.viewRef.current!;
    expect(view.state.doc.toString()).toBe('restored draft');
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(document.activeElement).toBe(view.contentDOM);

    act(() => view.dispatch({ selection: { anchor: 3 } }));
    mounted.rerender();
    expect(view.state.selection.main.head).toBe(3);
  });

  it('keeps a pasted unknown slash query open until its catalog arrives', async () => {
    const commands: UseComposerCoreOptions['commands'] = [];
    const mounted = await mount({ commands, allowEmptySlashMenu: true });
    act(() => latest!.insertText('/review'));
    expect(latest!.slashMenu).toMatchObject({ query: 'review', items: [] });
    mounted.setCommands([
      { name: 'review', description: 'Review', source: 'skill' },
    ]);
    expect(latest!.slashMenu?.items[0]?.label).toBe('/review');
    act(() => latest!.closeSlashMenu());
    mounted.setCommands([
      { name: 'review-all', description: 'Review all', source: 'skill' },
    ]);
    expect(latest!.slashMenu).toBeNull();
  });

  it('lets Tab leave the editor when no completion or cycle-mode owns it', async () => {
    const onCycleMode = vi.fn();
    await mount({ onCycleMode });
    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      code: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(onCycleMode).not.toHaveBeenCalled();
  });

  it.each(['/skills ', '/skills rev'])(
    'opens an unloaded skill catalog for pasted %s',
    async (text) => {
      await mount({ allowEmptySlashMenu: true });
      act(() => latest!.insertText(text));
      expect(latest!.slashMenu).toMatchObject({
        kind: 'subcommand',
        items: [],
      });
    },
  );

  it.each([
    ['Escape', false],
    ['Tab', true],
  ] as const)(
    'empty menu retains prior %s default behavior',
    async (key, prevented) => {
      await mount({ allowEmptySlashMenu: true });
      act(() => latest!.insertText('/zzz'));
      expect(latest!.slashMenu?.items).toEqual([]);
      const event = new KeyboardEvent('keydown', {
        key,
        code: key,
        bubbles: true,
        cancelable: true,
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(prevented);
    },
  );

  it.each(['ArrowUp', 'ArrowDown'] as const)(
    'empty menu owns %s instead of recalling history',
    async (key) => {
      const workspaceCwd = '/workspace/empty-menu-arrows';
      localStorage.setItem(
        getPromptHistoryStorageKey(workspaceCwd),
        JSON.stringify(['previous prompt']),
      );
      // ArrowDown's no-menu fall-through is the footer focus handoff.
      const onFocusFooter = vi.fn(() => true);
      await mount({
        allowEmptySlashMenu: true,
        atWorkspaceCwd: workspaceCwd,
        onFocusFooter,
      });
      act(() => latest!.insertText('/zzz'));
      expect(latest!.slashMenu?.items).toEqual([]);
      const event = new KeyboardEvent('keydown', {
        key,
        code: key,
        bubbles: true,
        cancelable: true,
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(latest!.viewRef.current!.state.doc.toString()).toBe('/zzz');
      expect(onFocusFooter).not.toHaveBeenCalled();
    },
  );

  it('empty menu owns Tab on a cycle-mode host', async () => {
    const onCycleMode = vi.fn();
    await mount({
      allowEmptySlashMenu: true,
      cycleModeOnTab: true,
      onCycleMode,
    });
    act(() => latest!.insertText('/zzz'));
    expect(latest!.slashMenu?.items).toEqual([]);
    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      code: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(onCycleMode).not.toHaveBeenCalled();
    expect(latest!.viewRef.current!.state.doc.toString()).toBe('/zzz');
  });

  it('closes an unmatched menu when catalog loading completes without new commands', async () => {
    const mounted = await mount({ allowEmptySlashMenu: true });
    act(() => latest!.insertText('/zzz'));
    expect(latest!.slashMenu?.items).toEqual([]);
    mounted.setAllowEmptySlashMenu(false);
    expect(latest!.slashMenu).toBeNull();
  });

  it('submits a typed command even when its lazy catalog has no matches', async () => {
    const { onSubmit } = await mount({ allowEmptySlashMenu: true });
    act(() => latest!.insertText('/review'));
    expect(latest!.slashMenu?.items).toEqual([]);
    await act(async () => {
      container!.querySelector('.cm-content')!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onSubmit).toHaveBeenCalledWith(
      '/review',
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('does not serialize the whole document again for a slash menu refresh', async () => {
    await mount();
    const doc = latest!.viewRef.current!.state.doc;
    const textPrototype = Object.getPrototypeOf(
      Object.getPrototypeOf(doc),
    ) as typeof doc;
    const toString = vi.spyOn(textPrototype, 'toString');

    act(() =>
      latest!.setText(
        `${Array.from({ length: 10_000 }, () => 'draft').join('\n')}\n/`,
      ),
    );

    expect(toString).toHaveBeenCalledOnce();
  });

  it('keeps slash completion replacement coordinates absolute', async () => {
    await mount({
      commands: [
        {
          name: 'help',
          description: 'Show help',
          source: 'builtin-command',
        },
      ],
    });

    act(() => latest!.setText('context\n/he'));

    expect(latest!.slashMenu).toMatchObject({ from: 8, to: 11 });
    act(() => latest!.acceptSlashCompletion());
    expect(latest!.getText()).toBe('context\n/help ');
  });

  it('does not reread history storage on unrelated rerenders', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });
    const readsAfterMount = getItem.mock.calls.length;

    mounted.rerender();

    expect(getItem).toHaveBeenCalledTimes(readsAfterMount);
  });

  it('blocks submission while an external ingestion lane is busy', async () => {
    const onSubmit = vi.fn();
    await mount({ onSubmit, workspaceUploadBusy: true });

    act(() => {
      latest!.setText('review the upload');
      latest!.submitText();
    });

    expect(latest!.canSubmit).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('blocks history retry and search-match submit while an upload is busy', async () => {
    const workspaceCwd = '/workspace/upload-busy';
    localStorage.setItem(
      getPromptHistoryStorageKey(workspaceCwd),
      JSON.stringify(['previous prompt']),
    );
    const onSubmit = vi.fn();
    await mount({
      onSubmit,
      sessionId: 'session-upload-busy',
      atWorkspaceCwd: workspaceCwd,
      workspaceUploadBusy: true,
    });

    act(() => latest!.retryLast());
    expect(onSubmit).not.toHaveBeenCalled();

    act(() => latest!.searchState.openHistorySearch());
    expect(latest!.searchState.searchMatches).toEqual(['previous prompt']);
    act(() => latest!.searchState.submitSearchMatch('previous prompt'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('falls back to legacy prompt history until the workspace has its own history', async () => {
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['legacy prompt']),
    );
    await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });

    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('legacy prompt');

    act(() => latest!.submitText());
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/a')) ??
          '[]',
      ),
    ).toEqual(['legacy prompt']);

    act(() => {
      latest!.setText('workspace prompt');
      latest!.submitText();
    });
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/a')) ??
          '[]',
      ),
    ).toEqual(['legacy prompt', 'workspace prompt']);
  });

  it('isolates prompt history by workspace and reloads it when the workspace changes', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });

    act(() => {
      latest!.setText('prompt from a');
      latest!.submitText();
    });

    mounted.switchSession('session-b', '/workspace/b');
    act(() => {
      latest!.setText('prompt from b');
      latest!.submitText();
      pressHistoryKey('ArrowUp');
    });
    expect(latest!.getText()).toBe('prompt from b');

    mounted.switchSession('session-a', '/workspace/a');
    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('prompt from a');

    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/a')) ??
          '[]',
      ),
    ).toEqual(['prompt from a']);
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/b')) ??
          '[]',
      ),
    ).toEqual(['prompt from b']);
  });

  it('isolates standalone history without falling back to legacy workspace prompts', async () => {
    const scope = 'standalone';
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['legacy workspace prompt']),
    );
    await mount({
      sessionId: 'session-a',
      composerScopeKey: scope,
      disableLegacyHistoryFallback: true,
    });

    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('');

    act(() => {
      latest!.setText('standalone prompt');
      latest!.submitText();
      pressHistoryKey('ArrowUp');
    });
    expect(latest!.getText()).toBe('standalone prompt');
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey(scope)) ?? '[]',
      ),
    ).toEqual(['standalone prompt']);
  });

  it('keeps legacy prompt history available in the Live scope', async () => {
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['legacy Live prompt']),
    );
    await mount({
      sessionId: 'session-a',
      composerScopeKey: 'live',
      disableLegacyHistoryFallback: false,
    });

    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('legacy Live prompt');
  });

  it('resets history navigation when the session changes', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/shared',
    });

    act(() => {
      latest!.setText('oldest');
      latest!.submitText();
      latest!.setText('newest');
      latest!.submitText();
      latest!.setText('draft a');
      pressHistoryKey('ArrowUp');
    });
    expect(latest!.getText()).toBe('newest');

    mounted.switchSession('session-b', '/workspace/shared');
    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('newest');

    mounted.switchSession('session-a', '/workspace/shared');
    expect(latest!.getText()).toBe('draft a');
  });

  it('restores unsent text for each session and clears accepted drafts', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/shared',
    });

    act(() => latest!.setText('draft a'));
    mounted.switchSession('session-b', '/workspace/shared');
    expect(latest!.getText()).toBe('');

    act(() => latest!.setText('draft b'));
    mounted.switchSession('session-a', '/workspace/shared');
    expect(latest!.getText()).toBe('draft a');

    mounted.switchSession('session-b', '/workspace/shared');
    expect(latest!.getText()).toBe('draft b');

    act(() => latest!.submitText());
    expect(localStorage.getItem(getSessionDraftKey('session-b'))).toBeNull();
  });

  it.each(['inline', 'top'] as const)(
    'persists complete selected-file metadata through a real %s draft remount',
    async (placement) => {
      const tag = {
        id: 'file:a.ts',
        kind: 'file' as const,
        value: 'a.ts',
        serialized: '@a.ts',
        metadata: {
          managedFile: {
            text: '\uFEFF你好\r\noriginal bytes',
            sha256: 'frozen',
            source: 'session-a',
          },
        },
      };
      await mount({ sessionId: 'session-a', persistFileReferences: true });
      act(() => {
        latest!.setText('explain');
        latest!.addTags([tag], { placement, position: 'end' });
        window.dispatchEvent(new Event('pagehide'));
      });
      act(() => root!.unmount());
      root = null;
      container?.remove();
      container = null;
      const { onSubmit } = await mount({
        sessionId: 'session-a',
        persistFileReferences: true,
      });
      if (placement === 'inline')
        expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([tag]);
      else expect(latest!.composerTags).toEqual([tag]);
      act(() => latest!.submitText());
      expect(onSubmit.mock.calls[0]?.[4]).toMatchObject({
        inputAnnotations: [
          expect.objectContaining({
            reference: expect.objectContaining({ metadata: tag.metadata }),
          }),
        ],
      });
      expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBeNull();
    },
  );

  it.each(['submit', 'clear', 'clearTags'] as const)(
    'does not resurrect selected-file metadata after %s and immediate unmount',
    async (action) => {
      await mount({ sessionId: 'session-a', persistFileReferences: true });
      act(() => {
        latest!.setText('explain');
        latest!.addTags(
          [
            {
              id: 'file:a',
              kind: 'file',
              serialized: '@a',
              metadata: { managedFile: { text: 'selected bytes' } },
            },
          ],
          { placement: 'top' },
        );
      });
      act(() => window.dispatchEvent(new Event('pagehide')));
      act(() => {
        if (action === 'submit') latest!.submitText();
        else
          latest!.clear(
            action === 'clearTags' ? { text: false, tags: true } : undefined,
          );
        root!.unmount();
        root = null;
      });
      expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
        action === 'clearTags' ? 'explain' : null,
      );
    },
  );

  it('clears a reloaded snapshot draft after an accepted pending replay', async () => {
    await mount({ sessionId: 'session-a', persistFileReferences: true });
    act(() => {
      latest!.setText('explain');
      latest!.addTags(
        [
          {
            id: 'file:a',
            kind: 'file',
            serialized: '@a',
            metadata: { managedFile: { text: 'frozen bytes' } },
          },
        ],
        { placement: 'top' },
      );
    });
    act(() => window.dispatchEvent(new Event('pagehide')));
    act(() => root!.unmount());
    root = null;
    container?.remove();
    container = null;
    await mount({ sessionId: 'session-a', persistFileReferences: true });
    expect(latest!.composerTags).toHaveLength(1);
    act(() => {
      latest!.handle.clear();
      root!.unmount();
      root = null;
    });
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBeNull();
  });

  it('restores an unsent new-task draft after leaving and returning', async () => {
    vi.useFakeTimers();
    const workspaceCwd = '/workspace/shared';
    const mounted = await mount({ atWorkspaceCwd: workspaceCwd });

    act(() => latest!.setText('new task draft still typing'));
    expect(
      localStorage.getItem(getPendingTaskDraftKey(workspaceCwd)),
    ).toBeNull();
    act(() => vi.advanceTimersByTime(1999));
    expect(
      localStorage.getItem(getPendingTaskDraftKey(workspaceCwd)),
    ).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(localStorage.getItem(getPendingTaskDraftKey(workspaceCwd))).toBe(
      'new task draft still typing',
    );

    act(() => latest!.setText('draft flushed on switch'));
    mounted.switchSession('session-a', workspaceCwd);
    expect(latest!.getText()).toBe('');
    expect(localStorage.getItem(getPendingTaskDraftKey(workspaceCwd))).toBe(
      'draft flushed on switch',
    );

    mounted.switchSession(undefined, '/workspace/other');
    expect(latest!.getText()).toBe('');

    mounted.switchSession(undefined, workspaceCwd);
    expect(latest!.getText()).toBe('draft flushed on switch');

    act(() => latest!.setText('draft flushed on unmount'));
    act(() => root?.unmount());
    expect(localStorage.getItem(getPendingTaskDraftKey(workspaceCwd))).toBe(
      'draft flushed on unmount',
    );
    container?.remove();
    root = null;
    container = null;
    latest = null;

    await mount({ atWorkspaceCwd: workspaceCwd });
    expect(latest!.getText()).toBe('draft flushed on unmount');
  });

  it('keeps an unscoped new-task draft in memory until its workspace resolves', async () => {
    localStorage.setItem(
      'qwen-web-shell-pending-task-draft:',
      'draft from another workspace',
    );
    const mounted = await mount();

    expect(latest!.getText()).toBe('');
    act(() => latest!.setText('current pending draft'));

    mounted.switchSession(undefined, '/workspace/current');

    expect(latest!.getText()).toBe('current pending draft');
    expect(
      localStorage.getItem(getPendingTaskDraftKey('/workspace/current')),
    ).toBe('current pending draft');
    expect(localStorage.getItem('qwen-web-shell-pending-task-draft:')).toBe(
      'draft from another workspace',
    );
  });

  it('keeps newer unscoped input when the resolved workspace has an older draft', async () => {
    const workspaceCwd = '/workspace/current';
    localStorage.setItem(
      getPendingTaskDraftKey(workspaceCwd),
      'older persisted draft',
    );
    const mounted = await mount();

    act(() => latest!.setText('newer in-memory draft'));
    mounted.switchSession(undefined, workspaceCwd);

    expect(latest!.getText()).toBe('newer in-memory draft');
    expect(localStorage.getItem(getPendingTaskDraftKey(workspaceCwd))).toBe(
      'newer in-memory draft',
    );
  });

  it('restores an older workspace draft after a programmatic unscoped reset', async () => {
    const workspaceCwd = '/workspace/current';
    localStorage.setItem(
      getPendingTaskDraftKey(workspaceCwd),
      'persisted workspace draft',
    );
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });

    mounted.switchSession(undefined, undefined);
    mounted.switchSession(undefined, workspaceCwd);

    expect(latest!.getText()).toBe('persisted workspace draft');
  });

  it('commits a new-task prompt after its session is allocated', async () => {
    let commitPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitPrompt = commitAccepted;
        return false;
      },
    );
    const workspaceCwd = '/workspace/new-task';
    const mounted = await mount({ onSubmit, atWorkspaceCwd: workspaceCwd });

    act(() => {
      latest!.setText('first prompt');
      latest!.submitText();
    });
    mounted.switchSession('session-created', workspaceCwd);
    expect(latest!.getText()).toBe('');

    act(() => commitPrompt?.());

    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey(workspaceCwd)) ?? '[]',
      ),
    ).toEqual(['first prompt']);
    expect(
      localStorage.getItem(getPendingTaskDraftKey(workspaceCwd)),
    ).toBeNull();
  });

  it('commits a delayed queued prompt to history exactly once', async () => {
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    await mount({
      onSubmit,
      sessionId: 'queued-session',
      atWorkspaceCwd: '/workspace/queue',
    });

    act(() => latest!.setText('stale saved draft'));
    act(() => blurEditor());
    expect(localStorage.getItem(getSessionDraftKey('queued-session'))).toBe(
      'stale saved draft',
    );

    act(() => {
      latest!.setText('queued prompt');
      latest!.submitText();
    });
    expect(latest!.getText()).toBe('queued prompt');
    expect(
      localStorage.getItem(getPromptHistoryStorageKey('/workspace/queue')),
    ).toBeNull();

    act(() => {
      commitQueuedPrompt?.();
      commitQueuedPrompt?.();
    });
    expect(latest!.getText()).toBe('');
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/queue')) ??
          '[]',
      ),
    ).toEqual(['queued prompt']);
    expect(
      localStorage.getItem(getSessionDraftKey('queued-session')),
    ).toBeNull();
  });

  it('does not clear newer input when a prompt is accepted in the same session', async () => {
    vi.useFakeTimers();
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    await mount({
      onSubmit,
      sessionId: 'queued-session',
      atWorkspaceCwd: '/workspace/queue',
    });

    act(() => {
      latest!.setText('queued prompt');
      latest!.submitText();
      latest!.setText('newer draft');
      latest!.addTags([
        {
          id: 'newer-tag',
          value: 'newer tag',
          serialized: '@newer-tag',
        },
      ]);
    });
    act(() => commitQueuedPrompt?.());

    expect(latest!.getText()).toBe('newer draft');
    expect(latest!.composerTags).toEqual([
      expect.objectContaining({ id: 'newer-tag' }),
    ]);
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/queue')) ??
          '[]',
      ),
    ).toEqual(['queued prompt']);

    act(() => vi.advanceTimersByTime(2000));
    expect(localStorage.getItem(getSessionDraftKey('queued-session'))).toBe(
      'newer draft',
    );
  });

  it('does not clear retyped identical input after delayed acceptance', async () => {
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    await mount({
      onSubmit,
      sessionId: 'queued-session',
      atWorkspaceCwd: '/workspace/queue',
    });

    act(() => {
      latest!.setText('same text');
      latest!.submitText();
      latest!.setText('');
      latest!.setText('same text');
    });
    act(() => commitQueuedPrompt?.());

    expect(latest!.getText()).toBe('same text');
  });

  it('does not clear the next session when a delayed prompt is accepted', async () => {
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    const mounted = await mount({
      onSubmit,
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });

    act(() => {
      latest!.setText('queued in a');
      latest!.submitText();
    });
    mounted.switchSession('session-b', '/workspace/b');
    act(() => latest!.setText('draft b'));
    act(() => commitQueuedPrompt?.());

    expect(latest!.getText()).toBe('draft b');
    expect(localStorage.getItem(getSessionDraftKey('session-b'))).toBeNull();
    act(() => blurEditor());
    expect(localStorage.getItem(getSessionDraftKey('session-b'))).toBe(
      'draft b',
    );
    expect(
      JSON.parse(
        localStorage.getItem(getPromptHistoryStorageKey('/workspace/a')) ??
          '[]',
      ),
    ).toEqual(['queued in a']);
    expect(
      localStorage.getItem(getPromptHistoryStorageKey('/workspace/b')),
    ).toBeNull();
  });

  it('updates in-memory history for a delayed prompt in the same workspace', async () => {
    vi.useFakeTimers();
    let commitQueuedPrompt: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitQueuedPrompt = commitAccepted;
        return false;
      },
    );
    const mounted = await mount({
      onSubmit,
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/shared',
    });

    act(() => {
      latest!.setText('queued in a');
      latest!.submitText();
    });
    mounted.switchSession('session-b', '/workspace/shared');
    act(() => latest!.setText('draft b'));
    act(() => commitQueuedPrompt?.());
    act(() => pressHistoryKey('ArrowUp'));

    expect(latest!.getText()).toBe('queued in a');
    act(() => vi.advanceTimersByTime(2000));
    expect(localStorage.getItem(getSessionDraftKey('session-b'))).toBe(
      'draft b',
    );
  });

  it('closes history search when the session or workspace changes', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });
    act(() => {
      latest!.setText('prompt from a');
      latest!.submitText();
      latest!.searchState.openHistorySearch();
    });
    expect(latest!.searchState.searchMode).toBe(true);
    expect(latest!.searchState.searchMatches).toEqual(['prompt from a']);

    mounted.switchSession('session-b', '/workspace/b');
    expect(latest!.searchState.searchMode).toBe(false);
    expect(latest!.searchState.searchMatches).toEqual([]);
  });

  it('hides unpinned bare slash commands on desktop while retaining parameterized and pinned slash commands', async () => {
    const workspaceCwd = '/workspace/desktop-slash-filter';
    localStorage.setItem(
      getPromptHistoryStorageKey(workspaceCwd),
      JSON.stringify(['/help', '/clear', '/theme dark', 'plain prompt']),
    );
    localStorage.setItem(
      `${getPromptHistoryStorageKey(workspaceCwd)}:meta`,
      JSON.stringify({
        '/clear': { count: 1, lastUsedAt: 1000, pinned: true, pinnedAt: 1000 },
      }),
    );
    await mount({
      sessionId: 'session-desktop-slash',
      atWorkspaceCwd: workspaceCwd,
    });

    act(() => latest!.searchState.openHistorySearch());
    // Bare unpinned slash commands like `/help` stay hidden because the slash
    // menu re-offers them; parameterized commands (`/theme dark`) and pinned
    // slash entries (`/clear`) remain searchable on desktop.
    expect(latest!.searchState.searchMatches).toEqual([
      '/clear',
      'plain prompt',
      '/theme dark',
    ]);
  });

  it('keeps the stored draft when a history panel recall is followed by a session switch', async () => {
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/panel-recall',
    });
    act(() => {
      latest!.setText('older saved input');
      latest!.submitText();
      latest!.setText('my draft');
    });
    act(() => blurEditor());
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.restoreSearchMatch!('older saved input'));
    expect(latest!.getText()).toBe('older saved input');
    // The panel click flow closes without restoring the pre-search draft.
    act(() => latest!.searchState.closeSearch(false));

    mounted.switchSession('session-b', '/workspace/panel-recall');
    expect(localStorage.getItem(getSessionDraftKey('session-a'))).toBe(
      'my draft',
    );

    mounted.switchSession('session-a', '/workspace/panel-recall');
    expect(latest!.getText()).toBe('my draft');
  });

  it('flushes the draft to localStorage on visibilitychange and pagehide', async () => {
    vi.useFakeTimers();
    await mount({
      sessionId: 'vis-session',
      atWorkspaceCwd: '/workspace/vis',
    });

    act(() => latest!.setText('draft before hide'));
    expect(localStorage.getItem(getSessionDraftKey('vis-session'))).toBeNull();

    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(localStorage.getItem(getSessionDraftKey('vis-session'))).toBe(
      'draft before hide',
    );

    act(() => latest!.setText('draft before pagehide'));
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
    });
    expect(localStorage.getItem(getSessionDraftKey('vis-session'))).toBe(
      'draft before pagehide',
    );

    Object.defineProperty(document, 'visibilityState', {
      value: originalVisibility,
      configurable: true,
    });
  });

  it('clears history browsing when editShellCommand replaces a recalled entry', async () => {
    const workspaceCwd = '/workspace/shell-edit-browse';
    localStorage.setItem(
      getPromptHistoryStorageKey(workspaceCwd),
      JSON.stringify(['recalled']),
    );
    await mount({
      sessionId: 'shell-edit-browse',
      atWorkspaceCwd: workspaceCwd,
    });
    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.restoreSearchMatch!('recalled'));
    act(() => latest!.searchState.closeSearch(false));
    act(() => latest!.handle.editShellCommand('make test'));
    act(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    expect(localStorage.getItem(getSessionDraftKey('shell-edit-browse'))).toBe(
      'make test',
    );
  });
});

describe('useComposerCore paste', () => {
  it.each([
    { text: 'https://example.com/image.png', images: 1, attach: true },
    { text: ' http://example.com/image.png ', images: 1, attach: true },
    {
      text: 'PPT text with https://example.com/image.png',
      images: 1,
      attach: false,
    },
    {
      text: 'https://example.com/image.png\ncaption',
      images: 1,
      attach: false,
    },
    { text: 'https://example.com/image.png', images: 0, attach: false },
    { text: 'https://example.com/image.png', images: 2, attach: false },
  ])(
    'distinguishes image URLs from editable text: $text / $images images',
    async ({ text, images, attach }) => {
      const onImageIngestionNotice = vi.fn();
      await mount({ onImageIngestionNotice });
      const files = Array.from(
        { length: images },
        () => new File(['png'], 'image.png', { type: 'image/png' }),
      );
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files,
          items: [],
          types: images ? ['Files', 'text/plain'] : ['text/plain'],
          getData: (type: string) => (type === 'text/plain' ? text : ''),
        },
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
      await waitForImageIngestion();

      expect(latest!.getText()).toBe(attach ? '' : text);
      expect(latest!.pastedImages).toHaveLength(attach ? 1 : 0);
      expect(onImageIngestionNotice).not.toHaveBeenCalled();
    },
  );

  it.each(['/fork ', '  /extensions install ', '!curl '])(
    'keeps image URL arguments inline in command drafts: %s',
    async (draft) => {
      const { onSubmit } = await mount();
      act(() => {
        latest!.setText(draft);
        latest!.viewRef.current!.dispatch({
          selection: { anchor: draft.length },
        });
      });
      const text = 'https://example.com/image.png';
      const image = new File(['png'], 'image.png', { type: 'image/png' });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [image],
          items: [],
          types: ['Files', 'text/plain'],
          getData: () => text,
        },
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
      await waitForImageIngestion();
      expect(latest!.getText()).toBe(draft + text);
      expect(latest!.pastedImages).toEqual([]);
      act(() => latest!.submitText());
      expect(onSubmit.mock.calls[0]![0]).toBe((draft + text).trim());
      expect(onSubmit.mock.calls[0]![1]).toBeUndefined();
    },
  );

  it.each(['disabled', 'shell', 'attachments-disabled', 'other-control'])(
    'keeps URL text editable for %s',
    async (mode) => {
      await mount({
        disabled: mode === 'disabled',
        attachmentsEnabled: mode !== 'attachments-disabled',
      });
      if (mode === 'shell') act(() => latest!.toggleShellMode());
      const text = 'https://example.com/image.png';
      const image = new File(['png'], 'image.png', { type: 'image/png' });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [image],
          items: [],
          types: ['Files', 'text/plain'],
          getData: () => text,
        },
      });
      const target = container!.querySelector(
        mode === 'other-control'
          ? '[data-testid="composer-surface-input"]'
          : '.cm-content',
      )!;
      act(() => target.dispatchEvent(event));
      await waitForImageIngestion();
      expect(latest!.pastedImages).toEqual([]);
      expect(latest!.pendingImageBatchCount).toBe(0);
      if (mode === 'shell' || mode === 'attachments-disabled') {
        expect(latest!.getText()).toBe(text);
      }
      if (mode === 'other-control') expect(event.defaultPrevented).toBe(false);
    },
  );

  it('warns when a paste advertises files without exposing any file', async () => {
    const onImageIngestionNotice = vi.fn();
    await mount({ onImageIngestionNotice });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { files: [], items: [], types: ['Files'], getData: () => '' },
    });
    act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
    await waitForImageIngestion();
    expect(latest!.pastedImages).toEqual([]);
    expect(onImageIngestionNotice).toHaveBeenCalledOnce();
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      '1 file(s) were unavailable and skipped.',
    );
  });

  it('pastes editable text when PPT clipboard also includes an image', async () => {
    const { onSubmit } = await mount();
    const text = '第一季度收入增长 20%\n请改写这段文字。';
    const image = new File(['png'], 'ppt-text.png', { type: 'image/png' });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [image],
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => image },
          { kind: 'string', type: 'text/plain', getAsFile: () => null },
        ],
        types: ['Files', 'text/plain'],
        getData: (type: string) => (type === 'text/plain' ? text : ''),
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });
    await waitForImageIngestion();

    expect.soft(latest!.getText()).toBe(text);
    expect.soft(latest!.pastedImages).toEqual([]);

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      text,
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('lets short plain text paste directly into the editor', async () => {
    await mount();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => 'line\n'.repeat(20),
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    expect(latest!.getText()).toBe('line\n'.repeat(20));
    expect(latest!.pastedFiles).toEqual([]);
  });

  it.each([
    { draft: 'old draft', from: 0, to: 9, paste: 'x'.repeat(8000) },
    {
      draft: '',
      from: 0,
      to: 0,
      paste: '!echo ' + 'x'.repeat(8000),
      shellModeEnabled: false,
    },
    { draft: '', from: 0, to: 0, paste: '/fork ' + 'x'.repeat(8000) },
    { draft: '/fork ', from: 6, to: 6, paste: 'x'.repeat(8000) },
    { draft: '/clear', from: 0, to: 0, paste: 'x'.repeat(8000) },
    { draft: '/fork do something', from: 0, to: 0, paste: 'x'.repeat(8000) },
    { draft: '!echo hi', from: 0, to: 0, paste: 'x'.repeat(8000) },
    { draft: '  !echo ', from: 8, to: 8, paste: 'x'.repeat(8000) },
  ])(
    'keeps replacement and command pastes inline: $draft',
    async ({ draft, from, to, paste, shellModeEnabled }) => {
      const { onSubmit } = await mount({ shellModeEnabled });
      act(() => {
        latest!.setText(draft);
        latest!.viewRef.current!.dispatch({
          selection: { anchor: from, head: to },
        });
      });
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: { getData: () => paste },
      });
      act(() => {
        container!.querySelector('.cm-content')!.dispatchEvent(event);
      });
      const expected = draft.slice(0, from) + paste + draft.slice(to);
      expect(latest!.getText()).toBe(expected);
      expect(latest!.pastedFiles).toEqual([]);
      act(() => latest!.submitText());
      expect(onSubmit.mock.calls[0]![0]).toBe(expected.trim());
      expect(onSubmit.mock.calls[0]![2]).toBeUndefined();
    },
  );

  it('folds a long plain text paste into an attachment card', async () => {
    await mount();
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    expect(latest!.getText()).toBe('');
    expect(latest!.pastedFiles).toEqual([
      {
        name: 'line line line line line….txt',
        media_type: 'text/plain',
        text,
        size: text.length,
      },
    ]);
  });

  it('folds a single minified line into a card', async () => {
    await mount();
    const text = 'x'.repeat(8_000);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    expect.soft(latest!.getText()).toBe('');
    expect.soft(latest!.pastedFiles).toHaveLength(1);
  });

  it('keeps inline when attachments are unavailable', async () => {
    await mount({ attachmentsEnabled: false });
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    expect.soft(latest!.getText()).toBe(text);
    expect.soft(latest!.pastedFiles).toEqual([]);
  });

  it('folds the text and skips the image when both are on the clipboard', async () => {
    await mount();
    const text = 'line\n'.repeat(200);
    const image = new File(['png'], 'shot.png', { type: 'image/png' });
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [image],
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => image },
          { kind: 'string', type: 'text/plain', getAsFile: () => null },
        ],
        types: ['Files', 'text/plain'],
        getData: (type: string) => (type === 'text/plain' ? text : ''),
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });
    await waitForImageIngestion();

    expect.soft(latest!.getText()).toBe('');
    expect.soft(latest!.pastedImages).toEqual([]);
    expect.soft(latest!.pastedFiles).toHaveLength(1);
  });

  it('submits a folded paste as an attachment alongside the typed text', async () => {
    const { onSubmit } = await mount();
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });
    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    act(() => latest!.insertText('summarise this'));
    act(() => latest!.submitText());

    expect(onSubmit).toHaveBeenCalledWith(
      'summarise this',
      undefined,
      [
        {
          name: 'line line line line line….txt',
          media_type: 'text/plain',
          text,
          size: text.length,
        },
      ],
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('submits the folded paste rather than a visible follow-up suggestion', async () => {
    const { onSubmit } = await mount({
      followupState: {
        isVisible: true,
        shownAt: Date.now(),
        suggestion: 'inspect the orders table and summarize',
      },
    });
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });
    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    act(() => latest!.submitText());

    expect(onSubmit).toHaveBeenCalledWith(
      '',
      undefined,
      [
        {
          name: 'line line line line line….txt',
          media_type: 'text/plain',
          text,
          size: text.length,
        },
      ],
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('leaves a paste aimed at another control on the surface alone', async () => {
    await mount();
    const text = 'line\n'.repeat(250);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!
        .querySelector('[data-testid="composer-surface-input"]')!
        .dispatchEvent(event);
    });

    expect.soft(event.defaultPrevented).toBe(false);
    expect.soft(latest!.pastedFiles).toEqual([]);
    expect.soft(latest!.getText()).toBe('');
  });

  it('keeps "!" and "?" typed into a focused Managed composer literal', async () => {
    await mount({
      shellModeEnabled: false,
      composerScopeKey: 'managed:tenant:actor:session',
      disableLegacyHistoryFallback: true,
    });
    const view = EditorView.findFromDOM(
      document.querySelector<HTMLElement>('.cm-content')!,
    )!;
    for (const key of ['!', '?']) {
      const handled = view.state
        .facet(EditorView.inputHandler)
        .some((handler) =>
          handler(view, 0, 0, key, () =>
            view.state.update({ changes: { from: 0, insert: key } }),
          ),
        );
      expect({ key, handled }).toEqual({ key, handled: false });
      expect(latest!.shellMode).toBe(false);
    }
  });

  it('keeps Managed bang input literal and cannot enter the global Shell history mode', async () => {
    await mount({
      shellModeEnabled: false,
      composerScopeKey: 'managed:tenant:actor:session',
      disableLegacyHistoryFallback: true,
    });
    act(() => latest!.toggleShellMode());
    expect(latest!.shellMode).toBe(false);
    act(() => latest!.setShellMode(true));
    expect(latest!.shellMode).toBe(false);
    const event = new KeyboardEvent('keydown', {
      key: '!',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      (document.activeElement as HTMLElement)?.blur();
      document.body.dispatchEvent(event);
    });
    expect(latest!.shellMode).toBe(false);
    expect(latest!.getText()).toBe('!');
  });

  it('captures type-anywhere keystrokes when focus parks on a marked focus region', async () => {
    await mount();
    // The managed page wrapper is a non-interactive tabindex=-1 parking spot
    // for discard/task-panel focus, and it wraps the composer; typing there
    // must still reach the editor.
    const region = document.createElement('div');
    region.tabIndex = -1;
    region.setAttribute('data-web-shell-focus-region', '');
    region.appendChild(container!);
    document.body.appendChild(region);
    try {
      act(() => region.focus());
      expect(document.activeElement).toBe(region);
      const event = new KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        cancelable: true,
      });
      act(() => region.dispatchEvent(event));
      expect(latest!.getText()).toBe('a');
    } finally {
      region.remove();
    }
  });

  it('captures type-anywhere keystrokes when a shadow mount parks focus on a focus region', async () => {
    await mount();
    // A shadow-root mount retargets document.activeElement and event.target to
    // the host, so the parked wrapper has to be read from the container root.
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    const region = document.createElement('div');
    region.tabIndex = -1;
    region.setAttribute('data-web-shell-focus-region', '');
    region.appendChild(container!);
    shadow.appendChild(region);
    try {
      act(() => region.focus());
      expect(document.activeElement).toBe(host);
      const event = new KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      act(() => region.dispatchEvent(event));
      expect(latest!.getText()).toBe('a');
    } finally {
      host.remove();
    }
  });

  it('leaves keystrokes to the shell that owns the parked focus region', async () => {
    await mount();
    // Two managed shells can share one shadow root and park focus on sibling
    // wrappers; only the shell whose wrapper contains this composer may take
    // the keystroke, otherwise it lands in the wrong conversation.
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.body.appendChild(host);
    const ownRegion = document.createElement('div');
    ownRegion.tabIndex = -1;
    ownRegion.setAttribute('data-web-shell-focus-region', '');
    ownRegion.appendChild(container!);
    const foreignRegion = document.createElement('div');
    foreignRegion.tabIndex = -1;
    foreignRegion.setAttribute('data-web-shell-focus-region', '');
    shadow.appendChild(foreignRegion);
    shadow.appendChild(ownRegion);
    try {
      act(() => foreignRegion.focus());
      expect(shadow.activeElement).toBe(foreignRegion);
      const event = new KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      act(() => foreignRegion.dispatchEvent(event));
      expect(latest!.getText()).toBe('');
    } finally {
      host.remove();
    }
  });

  it('only takes typing from its own focused transcript', async () => {
    await mount();
    container!.setAttribute('data-web-shell-chat-surface', '');
    const other = document.createElement('div');
    other.setAttribute('data-web-shell-chat-surface', '');
    document.body.append(other);
    const list = document.createElement('div');
    list.setAttribute('data-web-shell-message-list', '');
    list.tabIndex = -1;
    const button = document.createElement('button');
    list.append(button);
    const type = (target: HTMLElement) => {
      target.focus();
      expect(document.activeElement).toBe(target);
      const init = { key: 'x', bubbles: true, cancelable: true };
      target.dispatchEvent(new KeyboardEvent('keydown', init));
    };
    try {
      other.append(list);
      act(() => type(list));
      container!.prepend(list);
      act(() => type(button));
      expect(latest!.getText()).toBe('');
      act(() => type(list));
      expect(latest!.getText()).toBe('x');
    } finally {
      other.remove();
    }
  });

  it('leaves keystrokes alone when focus parks on an unmarked focusable element', async () => {
    await mount();
    const outside = document.createElement('div');
    outside.tabIndex = -1;
    document.body.appendChild(outside);
    try {
      act(() => outside.focus());
      expect(document.activeElement).toBe(outside);
      const event = new KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        cancelable: true,
      });
      act(() => outside.dispatchEvent(event));
      expect(latest!.getText()).toBe('');
    } finally {
      outside.remove();
    }
  });

  it('leaves a long paste inline in shell mode', async () => {
    await mount();
    act(() => latest!.toggleShellMode());
    expect.soft(latest!.shellMode).toBe(true);
    const text = 'line\n'.repeat(250);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    // CodeMirror preventDefaults its own pastes, so the behaviour is the
    // oracle here: the command text stays in the editor and no card appears.
    expect.soft(latest!.pastedFiles).toEqual([]);
    expect(latest!.getText()).toBe(text);
  });

  it('leaves a long paste inline in a disabled composer', async () => {
    await mount({ disabled: true });
    const text = 'line\n'.repeat(250);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    // A disabled composer has no prompt to attach to, so nothing is folded.
    expect(latest!.pastedFiles).toEqual([]);
  });

  it('deduplicates the name of a second folded paste', async () => {
    await mount();
    const paste = (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [],
          items: [
            { kind: 'string', type: 'text/plain', getAsFile: () => null },
          ],
          types: ['text/plain'],
          getData: () => text,
        },
      });
      act(() => {
        container!.querySelector('.cm-content')!.dispatchEvent(event);
      });
    };

    // Two pastes of the same content share a title, so the second one still
    // needs a name of its own.
    paste('line\n'.repeat(200));
    paste('line\n'.repeat(200));

    expect(latest!.pastedFiles.map((file) => file.name)).toEqual([
      'line line line line line….txt',
      'line line line line line… (1).txt',
    ]);
  });

  it('moves a folded paste into the editor and undoes it in one step', async () => {
    await mount();
    act(() => latest!.insertText('prefix'));
    const text = 'line\n'.repeat(200);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: {
        files: [],
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        types: ['text/plain'],
        getData: () => text,
      },
    });

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(event);
    });

    act(() => latest!.expandPastedText(0));

    expect.soft(latest!.getText()).toBe('prefix' + text);
    expect.soft(latest!.pastedFiles).toEqual([]);

    act(() => {
      undo(latest!.viewRef.current!);
    });

    expect(latest!.getText()).toBe('prefix');
  });

  it('ingests copied file references after a drop intent choice', async () => {
    await mount();
    const files = [
      new File(['png'], 'photo.png', { type: 'image/png' }),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    ];

    await act(async () => {
      expect(latest!.ingestFiles(files)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(latest!.pastedImages).toMatchObject([{ media_type: 'image/png' }]);
    expect(latest!.pastedFiles).toMatchObject([
      { name: 'notes.txt', data: files[1] },
    ]);
  });

  it('drops held attachments with a notice when attachments become unavailable', async () => {
    const onImageIngestionNotice = vi.fn();
    const mounted = await mount({ onImageIngestionNotice });
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    await act(async () => {
      expect(latest!.ingestFiles([file])).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(latest!.pastedFiles).toHaveLength(1);

    mounted.setAttachmentsEnabled(false);

    expect(latest!.pastedImages).toEqual([]);
    expect(latest!.pastedFiles).toEqual([]);
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      expect.any(String),
    );
  });

  it('rejects new attachment ingestion while attachments are unavailable', async () => {
    const onImageIngestionNotice = vi.fn();
    await mount({ attachmentsEnabled: false, onImageIngestionNotice });
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    await act(async () => {
      expect(latest!.ingestFiles([file])).toBe(true);
      await Promise.resolve();
    });

    expect(latest!.pastedImages).toEqual([]);
    expect(latest!.pastedFiles).toEqual([]);
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      expect.any(String),
    );
  });

  it('keeps draft images and pasted files across a session switch', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const mounted = await mount({ sessionId: 'session-a' });
    const files = [
      new File(['png'], 'photo.png', { type: 'image/png' }),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    ];

    await act(async () => {
      expect(latest!.ingestFiles(files)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const stagedImages = [...latest!.pastedImages];
    const stagedFiles = [...latest!.pastedFiles];
    expect(stagedImages).toHaveLength(1);
    expect(stagedFiles).toHaveLength(1);
    await flushDraftAttachments();

    mounted.switchSession('session-b', undefined);
    await flushDraftAttachments();
    expect.soft(latest!.pastedImages).toEqual([]);
    expect.soft(latest!.pastedFiles).toEqual([]);
    expect(
      fake.stores.get('attachments')?.has(getSessionDraftKey('session-b')),
    ).toBe(false);

    mounted.switchSession('session-a', undefined);
    await flushDraftAttachments();

    expect(latest!.pastedImages).toEqual(stagedImages);
    expect(latest!.pastedFiles).toEqual(stagedFiles);
  });

  it('restores draft attachments after the composer remounts', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const staged = [...latest!.pastedImages];
    expect(staged).toHaveLength(1);

    act(() => root?.unmount());
    container?.remove();

    await mount({ sessionId: 'session-a' });
    await flushDraftAttachments();

    expect(latest!.pastedImages).toEqual(staged);
  });

  it('drops the stored attachments once the prompt is sent', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const onSubmit = vi.fn();
    await mount({ sessionId: 'session-a', onSubmit });
    act(() => latest!.insertText('hello'));
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const stored = fake.stores.get('attachments')!;
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(true);

    act(() => latest!.submitText());
    await flushDraftAttachments();

    expect(onSubmit).toHaveBeenCalled();
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(false);
  });

  it('drops the stored attachments when the composer is cleared', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const stored = fake.stores.get('attachments')!;
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(true);

    act(() => latest!.handle.clear());
    await flushDraftAttachments();

    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(false);
  });

  it('keeps the archive when attachments are unavailable on the first frame', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(true);

    act(() => root?.unmount());
    container?.remove();

    // The daemon has not advertised `session_attachments` yet: the composer
    // must not delete a draft it has never read.
    const remounted = await mount({
      sessionId: 'session-a',
      attachmentsEnabled: false,
    });
    await flushDraftAttachments();
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(true);
    expect(latest!.pastedImages).toEqual([]);

    remounted.setAttachmentsEnabled(true);
    await flushDraftAttachments();
    expect(latest!.pastedImages).toHaveLength(1);
  });

  it('drops stored attachments as chips are removed', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['a'], 'a.png', { type: 'image/png' }),
          new File(['b'], 'b.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const stored = fake.stores.get('attachments')!;
    expect(
      (stored.get(SESSION_A_DRAFT_KEY) as { images: unknown[] }).images,
    ).toHaveLength(2);

    act(() => latest!.removeImage(0));
    await flushDraftAttachments();
    expect(
      (stored.get(SESSION_A_DRAFT_KEY) as { images: unknown[] }).images,
    ).toHaveLength(1);

    act(() => latest!.removeImage(0));
    await flushDraftAttachments();
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(false);
  });

  it('moves draft attachments onto the session key when the draft materializes', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const onSubmit = vi.fn(() => false);
    const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/b' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const pendingKey = getPendingTaskDraftKey('/work/b');
    expect(fake.stores.get('attachments')?.has(pendingKey)).toBe(true);

    act(() => {
      latest!.setText('original');
      latest!.submitText();
    });
    // A rejected submit keeps the staged attachments as the live draft.
    expect(latest!.pastedImages).toHaveLength(1);
    const call = onSubmit.mock.calls[0] as unknown as [
      string,
      unknown,
      unknown,
      () => void,
      import('./useComposerCore').ComposerSubmitMetadata,
    ];
    await call[4].retainDraftDuringSessionCreation!(
      async (onSessionAllocated) => {
        onSessionAllocated('created-session');
        mounted.switchSession('created-session', '/work/b');
        await act(async () => {});
      },
    );
    await flushDraftAttachments();

    expect(
      fake.stores
        .get('attachments')
        ?.has(getSessionDraftKey('created-session')),
    ).toBe(true);
    expect(fake.stores.get('attachments')?.has(pendingKey)).toBe(false);
  });

  it('does not leak or delete an archive while its restore is still reading', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const keyA = getSessionDraftKey('session-a');
    const stored = {
      images: [{ data: 'c3RvcmVk', media_type: 'image/png' }],
      files: [],
    };
    // Pre-create the store so the schema's upgrade does not replace the seed.
    fake.db.createObjectStore('attachments');
    fake.db.seed('attachments', keyA, stored);

    const mounted = await mount({ sessionId: 'session-a' });
    // A's read is held, so the composer is still empty when we leave for B.
    mounted.switchSession('session-b', undefined);
    await flushDraftAttachments();

    fake.releaseLoads();
    await flushDraftAttachments();

    // A's late read must not land in B, and the empty outgoing snapshot must
    // not have deleted A's archive.
    expect(latest!.pastedImages).toEqual([]);
    expect(fake.stores.get('attachments')?.get(keyA)).toEqual(stored);
  });

  it('drops the stored attachments when Backspace removes the last chip', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await act(async () => {
      expect(
        latest!.ingestFiles([
          new File(['png'], 'photo.png', { type: 'image/png' }),
        ]),
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await flushDraftAttachments();
    const stored = fake.stores.get('attachments')!;
    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(true);

    act(() => {
      container!.querySelector('.cm-content')!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          bubbles: true,
        }),
      );
    });
    await flushDraftAttachments();

    expect(stored.has(SESSION_A_DRAFT_KEY)).toBe(false);
  });

  it('claims image drops, blocks submit while reading, and submits image-only', async () => {
    const onSubmit = vi.fn();
    await mount({ onSubmit });
    const file = new File(['png'], 'photo.png', { type: 'image/png' });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { files: [file], items: [], types: ['Files'], dropEffect: 'none' },
    });

    act(() => {
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
      latest!.submitText();
    });
    expect(event.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.pendingImageBatchCount).toBe(1);

    await waitForImageIngestion();
    expect(latest!.pendingImageBatchCount).toBe(0);
    expect(latest!.pastedImages).toMatchObject([{ media_type: 'image/png' }]);

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '',
      [expect.objectContaining({ media_type: 'image/png' })],
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('ingests dropped text files, sanitizes names, and submits them', async () => {
    const onSubmit = vi.fn();
    await mount({ onSubmit });
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: [], types: ['Files'], dropEffect: 'none' },
      });
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    };

    act(() => {
      drop([
        new File(['line1\nline2'], 'my app.log', { type: 'text/plain' }),
        new File(['second'], 'my app.log', { type: '' }),
      ]);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(latest!.pastedFiles).toMatchObject([
      { name: 'my app.log', data: expect.any(File) },
      { name: 'my app (1).log', data: expect.any(File) },
    ]);
    expect(latest!.hasAttachments).toBe(true);

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      '',
      undefined,
      [
        expect.objectContaining({ name: 'my app.log' }),
        expect.objectContaining({ name: 'my app (1).log' }),
      ],
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('removes a pasted file via its chip index', async () => {
    await mount();
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: [], types: ['Files'], dropEffect: 'none' },
      });
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    };

    act(() => {
      drop([
        new File(['one'], 'one.log', { type: 'text/plain' }),
        new File(['two'], 'two.log', { type: 'text/plain' }),
      ]);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(latest!.pastedFiles).toHaveLength(2);

    act(() => latest!.removeFile(0));
    expect(latest!.pastedFiles).toMatchObject([{ name: 'two.log' }]);
  });

  it('restores files with sanitized deduped names', async () => {
    await mount();
    act(() => {
      latest!.handle.restoreFiles([
        { name: 'app.log', media_type: 'text/plain', text: 'a' },
        { name: 'app.log', media_type: 'text/plain', text: 'b' },
      ]);
    });

    expect(latest!.pastedFiles).toMatchObject([
      { name: 'app.log', text: 'a' },
      { name: 'app (1).log', text: 'b' },
    ]);
  });

  it('keeps drag feedback across composer children and clears it globally', async () => {
    await mount();
    const surface = container!.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const editor = container!.querySelector('.cm-content')!;
    const dataTransfer = {
      files: [],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
      types: ['Files'],
      dropEffect: 'none',
    };
    const dispatchDrag = (
      target: Element,
      type: 'dragenter' | 'dragleave' | 'dragover',
      relatedTarget: EventTarget | null = null,
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        dataTransfer: { value: dataTransfer },
        relatedTarget: { value: relatedTarget },
      });
      target.dispatchEvent(event);
      return event;
    };

    act(() => {
      dispatchDrag(editor, 'dragenter');
    });
    expect(latest!.imageDragActive).toBe(true);

    act(() => {
      dispatchDrag(editor, 'dragleave', surface);
      dispatchDrag(editor, 'dragover');
    });
    expect(latest!.imageDragActive).toBe(true);
    expect(dataTransfer.dropEffect).toBe('copy');

    act(() => {
      window.dispatchEvent(new Event('dragend'));
    });
    expect(latest!.imageDragActive).toBe(false);
  });

  it('fileDragEnabled={false} leaves file drag-and-drop inert', async () => {
    await mount({ fileDragEnabled: false });
    const surface = container!.querySelector(
      '[data-web-shell-composer-surface]',
    )!;
    const editor = container!.querySelector('.cm-content')!;
    const dataTransfer = {
      files: [],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
      types: ['Files'],
      dropEffect: 'none',
    };
    const dispatchDrag = (target: Element, type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      target.dispatchEvent(event);
      return event;
    };

    act(() => {
      dispatchDrag(editor, 'dragenter');
      dispatchDrag(editor, 'dragover');
    });
    // No drag highlight, no drop-target feedback.
    expect(latest!.imageDragActive).toBe(false);
    expect(dataTransfer.dropEffect).toBe('none');

    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: {
        files: [new File(['png'], 'photo.png', { type: 'image/png' })],
        items: [],
        types: ['Files'],
        dropEffect: 'none',
      },
    });
    act(() => {
      surface.dispatchEvent(drop);
    });
    await waitForImageIngestion();
    // Nothing is ingested on the inline lane, and the drop itself is
    // cancelled so the browser cannot navigate to the dropped file.
    expect(drop.defaultPrevented).toBe(true);
    expect(latest!.pastedImages).toEqual([]);
    expect(latest!.pastedFiles).toEqual([]);
  });

  it('keeps batch order, normalizes BMP, and aggregates rejected drops', async () => {
    const onImageIngestionNotice = vi.fn();
    await mount({ onImageIngestionNotice });
    const first = new File(['first'], 'first.bmp', { type: 'image/x-bmp' });
    const tooLarge = new File(['zip'], 'archive.zip', {
      type: 'application/zip',
    });
    Object.defineProperty(tooLarge, 'size', { value: 8 * 1024 * 1024 + 1 });
    const second = new File(['second'], 'second.png', { type: 'image/png' });
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: [], types: ['Files'], dropEffect: 'none' },
      });
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    };

    act(() => {
      drop([first, tooLarge]);
      drop([second]);
    });
    await waitForImageIngestion();

    expect(latest!.pastedImages.map((image) => image.media_type)).toEqual([
      'image/bmp',
      'image/png',
    ]);
    expect(onImageIngestionNotice).toHaveBeenCalledTimes(1);
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('1'),
    );
  });

  it('continues later image batches when the notice consumer throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onImageIngestionNotice = vi.fn(() => {
      throw new Error('host notice failed');
    });
    await mount({ onImageIngestionNotice });
    const drop = (files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: [], types: ['Files'], dropEffect: 'none' },
      });
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    };

    act(() => {
      const tooLarge = new File(['zip'], 'archive.zip', {
        type: 'application/zip',
      });
      Object.defineProperty(tooLarge, 'size', {
        value: 8 * 1024 * 1024 + 1,
      });
      drop([tooLarge]);
      drop([new File(['png'], 'photo.png', { type: 'image/png' })]);
    });
    await waitForImageIngestion();

    expect(onImageIngestionNotice).toHaveBeenCalledOnce();
    expect(latest!.pastedImages).toMatchObject([{ media_type: 'image/png' }]);
    expect(latest!.pendingImageBatchCount).toBe(0);
  });

  it('aborts and isolates readers when the composer owner changes', async () => {
    class DeferredFileReader {
      static instances: DeferredFileReader[] = [];
      result: string | ArrayBuffer | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: ((event: ProgressEvent<FileReader>) => void) | null = null;
      abort = vi.fn(() => this.onabort?.({} as ProgressEvent<FileReader>));

      constructor() {
        DeferredFileReader.instances.push(this);
      }

      readAsDataURL() {}
    }
    vi.stubGlobal('FileReader', DeferredFileReader);
    const onImageIngestionNotice = vi.fn();
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
      onImageIngestionNotice,
    });
    const file = new File(['png'], 'photo.png', { type: 'image/png' });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { files: [file], items: [], types: ['Files'], dropEffect: 'none' },
    });

    act(() => {
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    });
    await act(async () => Promise.resolve());
    expect(latest!.pendingImageBatchCount).toBe(1);
    expect(DeferredFileReader.instances).toHaveLength(1);
    expect(latest!.handle.getContinuationInput?.()).toBeUndefined();

    mounted.switchSession('session-b', '/workspace/b');
    expect(DeferredFileReader.instances[0]!.abort).toHaveBeenCalledOnce();
    expect(latest!.pendingImageBatchCount).toBe(0);
    expect(latest!.pastedImages).toEqual([]);
    expect(onImageIngestionNotice).not.toHaveBeenCalled();
  });

  it('stops queued image reads once the batch is cancelled', async () => {
    class PendingFileReader {
      static calls = 0;
      result: string | ArrayBuffer | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: ((event: ProgressEvent<FileReader>) => void) | null = null;
      abort = vi.fn(() => this.onabort?.({} as ProgressEvent<FileReader>));

      readAsDataURL() {
        PendingFileReader.calls += 1;
      }
    }
    vi.stubGlobal('FileReader', PendingFileReader);
    await mount();
    const files = Array.from(
      { length: 10 },
      (_, index) =>
        new File(['png'], `photo-${index}.png`, { type: 'image/png' }),
    );
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { files, items: [], types: ['Files'], dropEffect: 'none' },
    });

    act(() => {
      container!
        .querySelector('[data-web-shell-composer-surface]')!
        .dispatchEvent(event);
    });
    await act(async () => Promise.resolve());
    expect(latest!.pendingImageBatchCount).toBe(1);
    expect(PendingFileReader.calls).toBe(4);

    act(() => latest!.handle.clear());
    await act(async () => Promise.resolve());

    expect(PendingFileReader.calls).toBe(4);
    expect(latest!.pendingImageBatchCount).toBe(0);
    expect(latest!.pastedImages).toEqual([]);
  });

  it('still reads the whole batch when it is not cancelled', async () => {
    class CompletingFileReader {
      static calls = 0;
      result: string | ArrayBuffer | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onabort: ((event: ProgressEvent<FileReader>) => void) | null = null;
      abort = vi.fn(() => this.onabort?.({} as ProgressEvent<FileReader>));

      readAsDataURL() {
        CompletingFileReader.calls += 1;
        queueMicrotask(() => {
          this.result = 'data:image/png;base64,AAAA';
          this.onload?.({} as ProgressEvent<FileReader>);
        });
      }
    }
    vi.stubGlobal('FileReader', CompletingFileReader);
    await mount();
    const files = Array.from(
      { length: 10 },
      (_, index) =>
        new File(['png'], `photo-${index}.png`, { type: 'image/png' }),
    );

    await act(async () => {
      expect(latest!.ingestFiles(files)).toBe(true);
    });

    expect(CompletingFileReader.calls).toBe(10);
    expect(latest!.pastedImages).toHaveLength(10);
    expect(latest!.pendingImageBatchCount).toBe(0);
  });
});

describe('useComposerCore tags', () => {
  it('copies portable references into a continuation without changing the source', async () => {
    await mount({ sessionId: 'source', persistFileReferences: true });
    const file = {
      id: 'file:index.ts',
      kind: 'file' as const,
      value: 'index.ts',
      serialized: '@index.ts',
    };
    act(() => {
      latest!.setText('Check the tests');
      latest!.addTags([file], { placement: 'inline', position: 'end' });
    });
    const input = latest!.handle.getContinuationInput?.();
    expect(input?.text.trim()).toBe('Check the tests');
    expect(input?.files).toEqual([file]);
    expect(getInlineComposerTags(latest!.viewRef.current!)).toEqual([file]);
    act(() =>
      latest!.addTags([
        { id: 'session:other', kind: 'session', value: 'other' },
      ]),
    );
    expect(latest!.handle.getContinuationInput?.()).toBeUndefined();
  });
  it('makes only inline file tags previewable with the file click handler', async () => {
    const onFileTagClick = vi.fn();
    await mount({
      composerInput: {
        tags: [
          { id: 'file:notes.txt', kind: 'file', value: 'notes.txt' },
          { id: 'table:orders', kind: 'table', value: 'orders' },
        ],
        tagPlacement: 'inline',
      },
      onFileTagClick,
    });

    const chips = document.body.querySelectorAll('span[role="button"]');
    expect(chips).toHaveLength(1);
    act(() => (chips[0] as HTMLElement).click());
    expect(onFileTagClick).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: expect.objectContaining({ kind: 'file', value: 'notes.txt' }),
        placement: 'composer',
        readonly: false,
      }),
    );
  });

  it('uses file format icons while preserving explicit icons and directories', async () => {
    await mount({
      composerInput: {
        tags: [
          { id: 'html', kind: 'file', value: 'docs/page.html' },
          {
            id: 'custom',
            kind: 'file',
            value: 'other.html',
            icon: '/custom.svg',
          },
          {
            id: 'folder',
            kind: 'file',
            value: 'docs',
            metadata: { fileKind: 'directory' },
          },
        ],
        tagPlacement: 'inline',
      },
    });

    expect(
      document.body.querySelectorAll('[data-file-type-icon="html"]'),
    ).toHaveLength(1);
    expect(
      document.body.querySelectorAll('[style*="--composer-tag-icon-url"]'),
    ).toHaveLength(2);
    expect(latest!.viewRef.current!.state.doc.toString()).toContain(
      'docs/page.html',
    );
  });

  it('resubmits restored input annotations with the draft', async () => {
    const { onSubmit } = await mount();
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 0,
        end: 8,
        text: '@file.ts',
        reference: { id: 'file:file.ts', kind: 'file', value: 'file.ts' },
      },
    ];

    act(() => {
      latest!.handle.setText('@file.ts\n\nfix it');
      latest!.handle.restoreInputAnnotations?.(inputAnnotations);
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      '@file.ts\n\nfix it',
      undefined,
      undefined,
      expect.any(Function),
      {
        inputAnnotations,
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('keeps earlier annotations when another restored prompt is prepended', async () => {
    const { onSubmit } = await mount();

    act(() => {
      latest!.handle.setText('@a old');
      latest!.handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 2,
          text: '@a',
          reference: { id: 'file:a' },
        },
      ]);
      latest!.handle.setText('@b new\n@a old');
      latest!.handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 2,
          text: '@b',
          reference: { id: 'file:b' },
        },
      ]);
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      '@b new\n@a old',
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({ start: 0, end: 2, text: '@b' }),
          expect.objectContaining({ start: 7, end: 9, text: '@a' }),
        ],
      },
    );
  });

  it('maps restored annotations through edits before their range', async () => {
    const { onSubmit } = await mount();

    act(() => {
      latest!.handle.setText('@file.ts\n\nfix it');
      latest!.handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 8,
          text: '@file.ts',
          reference: { id: 'file:file.ts', kind: 'file', value: 'file.ts' },
        },
      ]);
      latest!.viewRef.current!.dispatch({
        changes: { from: 0, insert: 'please ' },
      });
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      'please @file.ts\n\nfix it',
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 7,
            end: 15,
            text: '@file.ts',
          }),
        ],
      },
    );
  });

  it('drops a restored annotation when its range is edited', async () => {
    const { onSubmit } = await mount();

    act(() => {
      latest!.handle.setText('@file.ts\n\nfix it');
      latest!.handle.restoreInputAnnotations?.([
        {
          type: 'reference',
          start: 0,
          end: 8,
          text: '@file.ts',
          reference: { id: 'file:file.ts', kind: 'file', value: 'file.ts' },
        },
      ]);
      latest!.viewRef.current!.dispatch({
        changes: { from: 1, to: 2, insert: 'X' },
      });
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      '@Xile.ts\n\nfix it',
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('keeps the composer API stable across tag updates', async () => {
    await mount();
    const api = latest!.handle;

    act(() => {
      api.addTags([{ id: 'orders', value: 'orders' }]);
    });

    expect(latest!.handle).toBe(api);
  });

  it('does not rerender when removing a missing tag', async () => {
    await mount();
    const render = latest;
    const dispatch = vi.spyOn(latest!.viewRef.current!, 'dispatch');

    act(() => {
      latest!.handle.removeTag('missing');
    });

    expect(latest).toBe(render);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('falls back when inline custom tag rendering throws', async () => {
    const error = new Error('boom');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mount({
      composerInput: {
        tags: [{ id: 'orders', label: 'Table', value: 'orders' }],
        tagPlacement: 'inline',
      },
      renderComposerTag: () => {
        throw error;
      },
    });

    expect(warn).toHaveBeenCalledWith(
      '[WebShell] inline tag renderContent failed',
      error,
    );
    expect(document.body.textContent).toContain('orders');

    warn.mockRestore();
  });

  it('falls back when inline custom tag tooltip rendering throws', async () => {
    const error = new Error('bad tooltip');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mount({
      composerInput: {
        tags: [{ id: 'orders', label: 'Table', value: 'orders' }],
        tagPlacement: 'inline',
      },
      renderComposerTagTooltip: () => {
        throw error;
      },
    });

    expect(warn).toHaveBeenCalledWith(
      '[WebShell] inline tag tooltip render failed',
      error,
    );
    expect(document.body.textContent).toContain('orders');

    warn.mockRestore();
  });

  it.each([undefined, 'file'] as const)(
    'uses a custom inline tooltip without a native title for kind %s',
    async (kind) => {
      await mount({
        composerInput: {
          tags: [{ id: 'orders', kind, label: 'Table', value: 'orders' }],
          tagPlacement: 'inline',
        },
        renderComposerTagTooltip: () => 'Details',
      });

      const tooltip = document.body.querySelector('[role="tooltip"]');
      expect(tooltip?.textContent).toBe('Details');
      expect(tooltip?.parentElement?.getAttribute('title')).toBeNull();
      expect(tooltip?.id).toBeTruthy();
      expect(tooltip?.parentElement?.getAttribute('aria-describedby')).toBe(
        tooltip?.id,
      );
    },
  );

  it('falls back to a native title when attaching an inline tooltip fails', async () => {
    const error = new Error('append failed');
    const appendChild = HTMLElement.prototype.appendChild;
    let failingTooltip: HTMLElement | null = null;
    let readFailingChipTitle: (() => string) | null = null;
    let dispatchOnFailingChip: ((event: Event) => boolean) | null = null;
    const appendChildSpy = vi
      .spyOn(HTMLElement.prototype, 'appendChild')
      .mockImplementation(function (child) {
        if (
          child instanceof HTMLElement &&
          child.getAttribute('role') === 'tooltip'
        ) {
          failingTooltip = child;
          readFailingChipTitle = () => this.title;
          dispatchOnFailingChip = (event) => this.dispatchEvent(event);
          throw error;
        }
        return appendChild.call(this, child);
      });
    // The failed tooltip root's unmount is only observable from inside the
    // catch: mount()'s act() drains the deferred microtask before returning.
    const probeRoot = createRoot(document.createElement('span'));
    const unmount = vi.spyOn(
      Object.getPrototypeOf(probeRoot) as Root,
      'unmount',
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      expect(readFailingChipTitle?.()).toBe('Details');
      // Root.unmount() flushes sync work across ALL roots, which would re-enter
      // CodeMirror mid-update (#12826), so it must not run inside the catch.
      expect(unmount).not.toHaveBeenCalled();
    });

    try {
      await mount({
        composerInput: {
          tags: [{ id: 'orders', label: 'Table', value: 'orders' }],
          tagPlacement: 'inline',
        },
        renderComposerTagTooltip: () => 'Details',
      });

      expect(warn).toHaveBeenCalledWith(
        '[WebShell] inline tag tooltip render failed',
        error,
      );
      // Deferred, not skipped: the failed root is still unmounted exactly once.
      expect(unmount).toHaveBeenCalledTimes(1);
      const chip = document.body.querySelector('[title="Details"]');
      expect(chip).not.toBeNull();
      expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
      dispatchOnFailingChip?.(new MouseEvent('mouseenter'));
      expect(failingTooltip?.style.display).toBe('none');
    } finally {
      warn.mockRestore();
      unmount.mockRestore();
      probeRoot.unmount();
      appendChildSpy.mockRestore();
    }
  });

  it('guards inline mask icon sources', async () => {
    await mount({
      composerInput: {
        tags: [
          {
            id: 'orders',
            label: 'Table',
            value: 'orders',
            icon: 'javascript:alert(1)',
          },
        ],
        tagPlacement: 'inline',
      },
    });

    expect(document.body.innerHTML).not.toContain('javascript:alert');
    expect(
      document.body.querySelector('[style*="--composer-tag-icon-url"]'),
    ).toBeNull();
  });

  it('renders built-in icons for inline composer tags', async () => {
    const kinds = ['extension', 'file', 'mcp', 'skill'] as const;
    await mount({
      composerInput: {
        tags: kinds.map((kind) => ({
          id: `${kind}:reference`,
          kind,
          value: kind,
          serialized: `@${kind}:reference`,
        })),
        tagPlacement: 'inline',
      },
    });

    expect(
      document.body.querySelectorAll('[style*="--composer-tag-icon-url"]'),
    ).toHaveLength(kinds.length - 1);
    expect(
      document.body.querySelector('[data-file-type-icon="file"]'),
    ).not.toBeNull();
  });

  it('reports inline composer tags as attachments', async () => {
    await mount();

    expect(latest!.handle.hasAttachments()).toBe(false);
    expect(latest!.hasAttachments).toBe(false);

    act(() => {
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline' },
      );
    });
    expect(latest!.handle.hasAttachments()).toBe(true);
    expect(latest!.hasAttachments).toBe(true);

    act(() => {
      latest!.removeInlineTags();
    });
    expect(latest!.handle.hasAttachments()).toBe(false);
    expect(latest!.hasAttachments).toBe(false);
    expect(latest!.viewRef.current!.state.doc.toString()).toBe('');
    expect(document.body.querySelector('.cm-placeholder')).not.toBeNull();
  });

  it('preserves surrounding text when an inline tag chip is removed', async () => {
    await mount();

    act(() => {
      latest!.insertText('please review ');
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline' },
      );
      latest!.insertText(' now');
    });
    expect(latest!.hasAttachments).toBe(true);

    const removeButton = document.body.querySelector(
      'button[aria-label="Remove orders"]',
    ) as HTMLButtonElement | null;
    expect(removeButton).not.toBeNull();
    act(() => {
      removeButton!.click();
    });

    const text = latest!.viewRef.current!.state.doc.toString();
    expect(text).toContain('please review');
    expect(text).toContain('now');
    // The chip's serialized text must be removed from the doc, not just its
    // decoration — uncovered text would be submitted as plain prompt text.
    expect(text).not.toContain('@orders');
    expect(latest!.hasAttachments).toBe(false);
  });

  it('localizes the inline tag remove button in zh-CN and refreshes it on a language switch', async () => {
    const mounted = await mount({ language: 'zh-CN' });
    act(() => {
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline' },
      );
    });
    expect(
      document.body.querySelector('button[aria-label="移除 orders"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector('button[aria-label="Remove orders"]'),
    ).toBeNull();

    mounted.setLanguage('en');
    expect(
      document.body.querySelector('button[aria-label="Remove orders"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector('button[aria-label="移除 orders"]'),
    ).toBeNull();

    mounted.setLanguage('zh-CN');
    expect(
      document.body.querySelector('button[aria-label="移除 orders"]'),
    ).not.toBeNull();
  });

  it('appends end-placed inline tags without stealing focus', async () => {
    await mount();

    act(() => {
      latest!.insertText('draft text');
    });
    const view = latest!.viewRef.current!;
    // Caret sits mid-text; an end-placement insert must still append.
    act(() => {
      view.dispatch({ selection: { anchor: 5 } });
    });
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement).toBe(outside);

    act(() => {
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline', position: 'end' },
      );
    });

    const doc = view.state.doc.toString();
    // A boundary separates the appended reference from the preceding text,
    // and the caret stays where the user left it (no teleport to doc end).
    expect(doc).toBe('draft text @orders ');
    expect(view.state.selection.main.from).toBe(5);
    expect(document.activeElement).toBe(outside);

    // The end-placed tag must become a real chip decoration: a wrong
    // effect-range offset would leave the doc text correct but decorate the
    // wrong span, breaking the remove button and atomic-range behavior.
    expect(latest!.hasAttachments).toBe(true);
    const removeButton = document.body.querySelector(
      'button[aria-label="Remove orders"]',
    ) as HTMLButtonElement | null;
    expect(removeButton).not.toBeNull();
    act(() => {
      removeButton!.click();
    });
    // The remove button deletes the chip's serialized text (separator
    // spacing aside), restoring the pre-upload content.
    const removed = view.state.doc.toString();
    expect(removed).not.toContain('@orders');
    expect(removed.trim()).toBe('draft text');
    expect(latest!.hasAttachments).toBe(false);
    outside.remove();
  });

  describe('insertQuote', () => {
    const quoteTag = {
      id: 'quote:test-1',
      kind: 'quote',
      value: 'fragment',
      serialized: '<quoted-message>fragment</quoted-message>',
    };

    it('puts the quote where the next keystroke follows it', async () => {
      await mount();
      const view = latest!.viewRef.current!;
      const dispatch = vi.spyOn(view, 'dispatch');

      let inserted = false;
      act(() => {
        inserted = latest!.handle.insertQuote!(quoteTag);
      });

      expect(inserted).toBe(true);
      expect(view.state.doc.toString()).toBe(
        '<quoted-message>fragment</quoted-message>\n',
      );
      expect(view.state.selection.main.from).toBe(view.state.doc.length);
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ scrollIntoView: true }),
      );
      expect(latest!.hasAttachments).toBe(true);
      act(() => {
        view.dispatch(view.state.replaceSelection('explain this'));
      });
      expect(view.state.doc.toString()).toBe(
        '<quoted-message>fragment</quoted-message>\nexplain this',
      );
    });

    it('still focuses the composer for a synchronous gesture (default)', async () => {
      await mount();
      const view = latest!.viewRef.current!;
      const outside = container!.querySelector<HTMLInputElement>(
        'input[data-testid="composer-surface-input"]',
      )!;
      outside.focus();
      expect(document.activeElement).toBe(outside);

      act(() => {
        latest!.handle.insertQuote!(quoteTag);
      });

      expect(view.state.doc.toString()).toBe(
        '<quoted-message>fragment</quoted-message>\n',
      );
      expect(document.activeElement).not.toBe(outside);
    });

    it("keeps the user's control focused for an asynchronous delivery ({ focus: false })", async () => {
      await mount();
      const view = latest!.viewRef.current!;
      const dispatch = vi.spyOn(view, 'dispatch');
      const outside = container!.querySelector<HTMLInputElement>(
        'input[data-testid="composer-surface-input"]',
      )!;
      outside.focus();
      expect(document.activeElement).toBe(outside);

      // The ask-in-side-task handoff reaches insertQuote seconds after the
      // click, once the child settles empty: nothing on that path is a
      // user gesture, so it must not steal focus or the viewport from the
      // control the user moved to while the child was provisioning.
      let inserted = false;
      act(() => {
        inserted = latest!.handle.insertQuote!(quoteTag, { focus: false });
      });

      expect(inserted).toBe(true);
      expect(view.state.doc.toString()).toBe(
        '<quoted-message>fragment</quoted-message>\n',
      );
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ scrollIntoView: false }),
      );
      expect(document.activeElement).toBe(outside);
    });

    it('sends the follow-up on its own line after a click back onto the fence line', async () => {
      const onSubmit = vi.fn();
      await mount({ onSubmit });
      const view = latest!.viewRef.current!;

      act(() => {
        latest!.handle.insertQuote!(quoteTag);
      });
      // A click in the composer lands at the end of the chip's line —
      // before the trailing break, not after it.
      act(() => {
        view.dispatch({ selection: { anchor: view.state.doc.length - 1 } });
      });
      act(() => {
        view.dispatch(view.state.replaceSelection('explain this'));
      });
      // The draft keeps the typed text where the caret put it...
      expect(view.state.doc.toString()).toBe(
        '<quoted-message>fragment</quoted-message>explain this\n',
      );
      // ...but the sent prompt breaks the follow-up onto its own line.
      act(() => {
        latest!.submitText();
      });
      expect(onSubmit.mock.calls[0]?.[0]).toBe(
        '<quoted-message>fragment</quoted-message>\nexplain this',
      );
    });

    it('starts the quote on its own line after an existing draft', async () => {
      await mount();
      act(() => {
        latest!.insertText('What does this mean?');
      });
      const view = latest!.viewRef.current!;
      act(() => {
        view.dispatch({ selection: { anchor: 4 } });
      });

      act(() => {
        latest!.handle.insertQuote!(quoteTag);
      });

      expect(view.state.doc.toString()).toBe(
        'What does this mean?\n<quoted-message>fragment</quoted-message>\n',
      );
      expect(view.state.selection.main.from).toBe(view.state.doc.length);
    });

    it('declines in shell mode and says why', async () => {
      const onImageIngestionNotice = vi.fn();
      await mount({ onImageIngestionNotice });
      act(() => {
        latest!.insertText('git status');
      });
      act(() => latest!.toggleShellMode());
      expect(latest!.shellMode).toBe(true);
      const view = latest!.viewRef.current!;
      const before = view.state.doc.toString();

      let inserted = true;
      act(() => {
        inserted = latest!.handle.insertQuote!(quoteTag);
      });

      expect(inserted).toBe(false);
      expect(view.state.doc.toString()).toBe(before);
      expect(view.state.doc.toString()).not.toContain('>');
      expect(onImageIngestionNotice).toHaveBeenCalledWith(
        'warning',
        'Leave shell mode to quote into the composer',
      );
    });

    it('declines while the composer is disabled', async () => {
      await mount({ disabled: true });
      const view = latest!.viewRef.current!;

      let inserted = true;
      act(() => {
        inserted = latest!.handle.insertQuote!(quoteTag);
      });

      expect(inserted).toBe(false);
      expect(view.state.doc.toString()).toBe('');
    });

    // A shell reads the fence as redirections: `#` comments out the closing
    // tag and truncates a file named after the first word; `; … #` also runs
    // the message text as a command.
    const shellHostileFragments = [
      'see issue #123 for details',
      'notes; echo INJECTED-FROM-MESSAGE #',
    ];
    const quoteOf = (fragment: string) => ({
      id: `quote:${fragment}`,
      kind: 'quote',
      value: fragment,
      serialized: `<quoted-message>${fragment}</quoted-message>`,
    });
    const blocksShellMode = 'Remove the quote from the draft to use shell mode';

    it.each(shellHostileFragments)(
      'keeps a draft holding a quote out of shell mode: %s',
      async (fragment) => {
        const onSubmit = vi.fn();
        const onImageIngestionNotice = vi.fn();
        await mount({ onSubmit, onImageIngestionNotice });
        act(() => {
          latest!.handle.insertQuote!(quoteOf(fragment));
        });
        const view = latest!.viewRef.current!;
        const draft = view.state.doc.toString();

        act(() => latest!.toggleShellMode());

        expect(latest!.shellMode).toBe(false);
        expect(view.state.doc.toString()).toBe(draft);
        expect(onImageIngestionNotice).toHaveBeenCalledWith(
          'warning',
          blocksShellMode,
        );
        act(() => {
          view.dispatch(view.state.replaceSelection('echo typed-command'));
        });
        act(() => latest!.submitText());
        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(onSubmit.mock.calls[0]![0]).not.toMatch(/^!/);
      },
    );

    it.each(shellHostileFragments)(
      'refuses to submit a quote chip from a shell-mode draft: %s',
      async (fragment) => {
        const onSubmit = vi.fn();
        const onImageIngestionNotice = vi.fn();
        await mount({ onSubmit, onImageIngestionNotice });
        act(() => latest!.toggleShellMode());
        expect(latest!.shellMode).toBe(true);
        // A host can still place a quote chip through addTags.
        act(() => {
          latest!.addTags([quoteOf(fragment)], { placement: 'inline' });
        });
        const view = latest!.viewRef.current!;
        act(() => {
          view.dispatch(view.state.replaceSelection('echo typed-command'));
        });
        const draft = view.state.doc.toString();

        act(() => latest!.submitText());

        expect(onSubmit).not.toHaveBeenCalled();
        expect(view.state.doc.toString()).toBe(draft);
        expect(latest!.shellMode).toBe(true);
        expect(onImageIngestionNotice).toHaveBeenCalledWith(
          'warning',
          blocksShellMode,
        );
      },
    );

    it.each(shellHostileFragments)(
      'refuses a typed "!" command line that carries a quote chip: %s',
      async (fragment) => {
        const onSubmit = vi.fn();
        const onImageIngestionNotice = vi.fn();
        await mount({ onSubmit, onImageIngestionNotice });
        act(() => {
          latest!.handle.insertQuote!(quoteOf(fragment));
        });
        const view = latest!.viewRef.current!;
        act(() => {
          view.dispatch({ changes: { from: 0, insert: '!' } });
          view.dispatch(view.state.replaceSelection('echo typed-command'));
        });
        const draft = view.state.doc.toString();
        expect(latest!.shellMode).toBe(false);

        act(() => latest!.submitText());

        expect(onSubmit).not.toHaveBeenCalled();
        expect(view.state.doc.toString()).toBe(draft);
        expect(onImageIngestionNotice).toHaveBeenCalledWith(
          'warning',
          blocksShellMode,
        );
      },
    );

    it.each(shellHostileFragments)(
      'refuses a shell command that holds the fence as plain text: %s',
      async (fragment) => {
        const onSubmit = vi.fn();
        const onImageIngestionNotice = vi.fn();
        await mount({ onSubmit, onImageIngestionNotice });
        act(() => latest!.toggleShellMode());
        expect(latest!.shellMode).toBe(true);
        // Prompt-history recall and draft restore bring the fence back as
        // text, without the chip.
        act(() => {
          latest!.insertText(
            `${quoteOf(fragment).serialized}\necho typed-command`,
          );
        });
        const draft = latest!.getText();

        act(() => latest!.submitText());

        expect(onSubmit).not.toHaveBeenCalled();
        expect(latest!.getText()).toBe(draft);
        expect(onImageIngestionNotice).toHaveBeenCalledWith(
          'warning',
          blocksShellMode,
        );
      },
    );
  });

  describe('quote paste rehydration', () => {
    const quoteTag = {
      id: 'quote:paste-1',
      kind: 'quote',
      value: 'fragment',
      serialized: '<quoted-message>fragment</quoted-message>',
    };
    const fence = quoteTag.serialized;

    const pasteText = (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [],
          items: [],
          types: ['text/plain'],
          getData: (type: string) => (type === 'text/plain' ? text : ''),
        },
      });
      act(() => container!.querySelector('.cm-content')!.dispatchEvent(event));
    };

    it('rehydrates a cut quote chip when it is pasted back', async () => {
      await mount();
      const view = latest!.viewRef.current!;
      act(() => {
        latest!.handle.insertQuote!(quoteTag);
      });
      expect(view.state.doc.toString()).toBe(`${fence}\n`);
      // Cut: the clipboard receives the chip's serialized fence and the
      // chip text leaves the document, caret at the cut point.
      act(() => {
        view.dispatch({
          changes: { from: 0, to: fence.length, insert: '' },
          selection: { anchor: 0 },
        });
      });
      expect(view.state.doc.toString()).toBe('\n');

      pasteText(fence);

      expect(view.state.doc.toString()).toBe(`${fence}\n`);
      const tags = getInlineComposerTags(view);
      expect(tags).toHaveLength(1);
      expect(tags[0]).toMatchObject({ kind: 'quote', value: 'fragment' });
      // A re-pasted chip gets a fresh id: it is an independent chip, so the
      // draft-persistence filters and the remove button treat it on its own.
      expect(tags[0]?.id).not.toBe(quoteTag.id);
    });

    it('rehydrates a fence embedded in surrounding pasted text', async () => {
      await mount();
      const view = latest!.viewRef.current!;
      const text = `see ${fence} and more`;
      pasteText(text);
      expect(view.state.doc.toString()).toBe(text);
      const tags = getInlineComposerTags(view);
      expect(tags).toHaveLength(1);
      expect(tags[0]).toMatchObject({ kind: 'quote', value: 'fragment' });
    });

    it('keeps a plain paste plain', async () => {
      await mount();
      const view = latest!.viewRef.current!;
      pasteText('nothing to rehydrate');
      expect(view.state.doc.toString()).toBe('nothing to rehydrate');
      expect(getInlineComposerTags(view)).toHaveLength(0);
    });

    it('keeps an unclosed fence as literal text', async () => {
      await mount();
      const view = latest!.viewRef.current!;
      const text = 'unclosed <quoted-message>half';
      pasteText(text);
      expect(view.state.doc.toString()).toBe(text);
      expect(getInlineComposerTags(view)).toHaveLength(0);
    });

    it('keeps a pasted fence literal in shell mode', async () => {
      await mount();
      act(() => latest!.toggleShellMode());
      expect(latest!.shellMode).toBe(true);
      const view = latest!.viewRef.current!;
      pasteText(fence);
      expect(view.state.doc.toString()).toBe(fence);
      expect(getInlineComposerTags(view)).toHaveLength(0);
    });
  });

  describe('quote draft persistence on non-persistent hosts', () => {
    const quoteTag = {
      id: 'quote:draft-1',
      kind: 'quote',
      value: 'fragment',
      serialized: '<quoted-message>fragment</quoted-message>',
    };
    const sessionKey = getSessionDraftKey('quote-draft-session');

    it('keeps the quote chip when leaving and returning to the session', async () => {
      vi.useFakeTimers();
      const mounted = await mount({
        sessionId: 'quote-draft-session',
        atWorkspaceCwd: '/workspace/shared',
      });
      act(() => {
        latest!.handle.insertQuote!(quoteTag);
      });
      act(() => vi.advanceTimersByTime(2000));
      expect(localStorage.getItem(sessionKey)).toContain('"kind":"quote"');

      // split -> overview -> split: leave the session and come back.
      mounted.switchSession('other-session', '/workspace/shared');
      mounted.switchSession('quote-draft-session', '/workspace/shared');

      const view = latest!.viewRef.current!;
      expect(view.state.doc.toString()).toContain(quoteTag.serialized);
      expect(
        getInlineComposerTags(view).some((tag) => tag.kind === 'quote'),
      ).toBe(true);
    });

    it('restores the quote chip after a full remount', async () => {
      vi.useFakeTimers();
      await mount({
        sessionId: 'quote-draft-session',
        atWorkspaceCwd: '/workspace/shared',
      });
      act(() => {
        latest!.handle.insertQuote!(quoteTag);
      });
      act(() => vi.advanceTimersByTime(2000));
      act(() => root?.unmount());
      container?.remove();
      root = null;
      container = null;
      latest = null;

      await mount({
        sessionId: 'quote-draft-session',
        atWorkspaceCwd: '/workspace/shared',
      });
      const view = latest!.viewRef.current!;
      expect(view.state.doc.toString()).toContain(quoteTag.serialized);
      expect(
        getInlineComposerTags(view).some((tag) => tag.kind === 'quote'),
      ).toBe(true);
    });
  });

  it('updates inline tag state when a document change removes the last tag', async () => {
    await mount();

    act(() => {
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '@orders' }],
        { placement: 'inline' },
      );
    });
    expect(latest!.hasAttachments).toBe(true);

    const view = latest!.viewRef.current!;
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '' },
      });
    });

    expect(latest!.hasAttachments).toBe(false);
  });

  it('keeps inline tags after trimming leading whitespace on submit', async () => {
    const { onSubmit } = await mount();

    act(() => {
      latest!.setText('  ');
      latest!.addTags(
        [{ id: 'orders', value: 'orders', serialized: '<table />' }],
        { placement: 'inline' },
      );
      latest!.insertText('explain');
      latest!.submitText();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      '<table /> explain',
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          {
            end: 9,
            reference: {
              id: 'orders',
              serialized: '<table />',
              value: 'orders',
            },
            start: 0,
            text: '<table />',
            type: 'reference',
          },
        ],
      },
    );
  });

  it('restores parsed inline tags when arrow keys browse prompt history', async () => {
    const serialized = '<context id="orders">orders</context>';
    const prompt = `inspect ${serialized} now`;
    const parseUserMessageContent: UserMessageContentParser = (content) => {
      if (content !== prompt) return undefined;
      return [
        { type: 'text', text: 'inspect ' },
        {
          type: 'tag',
          tag: { id: 'orders', value: 'orders', serialized },
        },
        { type: 'text', text: ' now' },
      ];
    };
    const { onSubmit } = await mount({ parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
      latest!.setText('draft');
    });

    const editor = container!.querySelector('.cm-content')!;
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });

    expect(editor.textContent).toContain('inspect');
    expect(editor.textContent).toContain('orders');
    expect(editor.textContent).not.toContain(serialized);

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 8,
            end: 8 + serialized.length,
            text: serialized,
            reference: expect.objectContaining({ id: 'orders', serialized }),
          }),
        ],
      },
    );

    act(() => {
      latest!.setText('draft');
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          code: 'ArrowDown',
          bubbles: true,
        }),
      );
    });
    expect(latest!.getText()).toBe('draft');
    expect(editor.textContent).not.toContain('orders');
  });

  it('restores shell history as raw command text without parsing tags', async () => {
    const serialized = '<context id="orders">orders</context>';
    const command = `echo ${serialized}`;
    const parseUserMessageContent = vi.fn<UserMessageContentParser>(
      (content) =>
        content === command
          ? [
              { type: 'text', text: 'echo ' },
              {
                type: 'tag',
                tag: { id: 'orders', value: 'orders', serialized },
              },
            ]
          : undefined,
    );
    await mount({ parseUserMessageContent });

    act(() => {
      latest!.setShellMode(true);
    });
    act(() => {
      latest!.setText(command);
      latest!.submitText();
      latest!.setText('draft');
    });

    const editor = container!.querySelector('.cm-content')!;
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });

    expect(latest!.getText()).toBe(command);
    expect(editor.textContent).toBe(command);
    expect(
      editor.querySelectorAll('button[aria-label^="Remove "]'),
    ).toHaveLength(0);
    expect(parseUserMessageContent).not.toHaveBeenCalled();
  });

  it('restores draft top tags after ArrowDown exits prompt history', async () => {
    const historyText = 'previous prompt';
    const draftText = 'draft prompt';
    const draftTag = {
      id: 'file:draft.txt',
      value: 'draft.txt',
      serialized: '@draft.txt',
    };
    await mount();

    act(() => {
      latest!.setText(historyText);
      latest!.submitText();
      latest!.setText(draftText);
      latest!.addTags([draftTag]);
    });

    const editor = container!.querySelector('.cm-content')!;
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });

    expect(latest!.getText()).toBe(historyText);
    expect(latest!.composerTags).toEqual([]);

    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          code: 'ArrowDown',
          bubbles: true,
        }),
      );
    });

    expect(latest!.getText()).toBe(draftText);
    expect(latest!.composerTags).toEqual([draftTag]);
  });

  it('restores draft top tags after ArrowDown exits shell history', async () => {
    const commandText = 'echo previous';
    const draftText = 'git status';
    const draftTag = {
      id: 'file:draft.txt',
      value: 'draft.txt',
      serialized: '@draft.txt',
    };
    await mount();
    act(() => latest!.setShellMode(true));
    act(() => {
      latest!.setText(commandText);
      latest!.submitText();
      latest!.setText(draftText);
      latest!.addTags([draftTag]);
    });

    const editor = container!.querySelector('.cm-content')!;
    const press = (key: 'ArrowUp' | 'ArrowDown') =>
      act(() => {
        editor.dispatchEvent(
          new KeyboardEvent('keydown', { key, code: key, bubbles: true }),
        );
      });

    press('ArrowUp');
    expect(latest!.getText()).toBe(commandText);
    expect(latest!.composerTags).toEqual([]);

    press('ArrowDown');
    expect(latest!.getText()).toBe(draftText);
    expect(latest!.composerTags).toEqual([draftTag]);
  });

  it('does not restore old draft tags after paging from a panel recall', async () => {
    await mount();
    act(() => {
      latest!.setText('previous prompt');
      latest!.submitText();
      latest!.setText('draft prompt');
      latest!.addTags([
        { id: 'file:draft.txt', value: 'draft.txt', serialized: '@draft.txt' },
      ]);
    });
    act(() => pressHistoryKey('ArrowUp'));
    act(() => latest!.searchState.restoreSearchMatch!('selected prompt'));
    act(() => pressHistoryKey('ArrowUp'));
    act(() => pressHistoryKey('ArrowDown'));
    expect(latest!.getText()).toBe('selected prompt');
    expect(latest!.composerTags).toEqual([]);
  });

  it.each(['edit', 'run'] as const)(
    'discards the shell draft tags when using the history panel to %s a command',
    async (action) => {
      localStorage.setItem(
        'qwen-web-shell-command-history',
        JSON.stringify(['echo selected', 'echo recent']),
      );
      const { onSubmit } = await mount();
      act(() => latest!.setShellMode(true));
      act(() => {
        latest!.setText('echo draft');
        latest!.addTags([
          {
            id: 'file:draft.txt',
            value: 'draft.txt',
            serialized: '@draft.txt',
          },
        ]);
      });
      act(() => pressHistoryKey('ArrowUp'));
      expect(latest!.getText()).toBe('echo recent');
      expect(latest!.composerTags).toEqual([]);

      if (action === 'edit') {
        act(() => latest!.searchState.restoreSearchMatch!('echo selected'));
      } else {
        act(() => latest!.searchState.submitSearchMatch('echo selected'));
        expect(onSubmit).toHaveBeenCalledWith(
          '!echo selected',
          undefined,
          undefined,
          expect.any(Function),
          { shellMode: true },
        );
      }
      const panelDraft = action === 'edit' ? 'echo selected' : '';
      expect(latest!.getText()).toBe(panelDraft);
      act(() => pressHistoryKey('ArrowUp'));
      expect(latest!.getText()).toBe(
        action === 'edit' ? 'echo recent' : 'echo selected',
      );
      act(() => pressHistoryKey('ArrowDown'));
      expect(latest!.getText()).toBe(panelDraft);
      expect(latest!.composerTags).toEqual([]);
    },
  );

  it('preserves the draft and resets one-shot shell mode once a history match is admitted', async () => {
    const onSubmit = vi.fn(() => false);
    await mount({ onSubmit, oneShotShellMode: true });
    act(() => latest!.setShellMode(true));
    act(() => latest!.searchState.submitSearchMatch('echo hi'));
    expect(onSubmit).toHaveBeenCalledWith(
      '!echo hi',
      undefined,
      undefined,
      expect.any(Function),
      { shellMode: true },
    );
    // Managed shell admission is asynchronous: until the host admits the
    // command, the selected match stays in the composer and shell mode is
    // left on.
    expect(latest!.getText()).toBe('echo hi');
    expect(latest!.shellMode).toBe(true);
    act(() => onSubmit.mock.calls[0][3]!());
    // On admission the draft is cleared and one-shot shell mode turns off,
    // or the next ordinary message stays prefixed with '!' and is executed
    // as a shell command.
    expect(latest!.getText()).toBe('');
    expect(latest!.shellMode).toBe(false);
  });

  it('keeps the selected match when a history-search command is refused', async () => {
    const onSubmit = vi.fn(() => false);
    await mount({ onSubmit, oneShotShellMode: true });
    act(() => latest!.setShellMode(true));
    act(() => latest!.searchState.submitSearchMatch('echo hi'));
    expect(onSubmit).toHaveBeenCalledWith(
      '!echo hi',
      undefined,
      undefined,
      expect.any(Function),
      { shellMode: true },
    );
    // A refused admission never fires the commit callback, so the command
    // stays in the composer as the live draft and shell mode is left on.
    expect(latest!.getText()).toBe('echo hi');
    expect(latest!.shellMode).toBe(true);
  });

  it('preserves newer input when a history-search command is admitted late', async () => {
    let commitCommand: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitCommand = commitAccepted;
        return false;
      },
    );
    await mount({ onSubmit, oneShotShellMode: true });
    act(() => latest!.setShellMode(true));
    act(() => latest!.searchState.submitSearchMatch('echo hi'));
    expect(latest!.getText()).toBe('echo hi');
    act(() => latest!.setText('newer draft'));
    act(() => commitCommand?.());
    // The command was admitted, but the draft typed while admission was
    // pending must survive instead of being cleared, and it must keep shell
    // mode so the preserved text is still routed as a shell command.
    expect(latest!.getText()).toBe('newer draft');
    expect(latest!.shellMode).toBe(true);
  });

  it('clears an admitted history-search command exactly once', async () => {
    let commitCommand: ComposerSubmitCommit | undefined;
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      (_text, _images, _files, commitAccepted) => {
        commitCommand = commitAccepted;
        return false;
      },
    );
    await mount({ onSubmit, oneShotShellMode: true });
    act(() => latest!.setShellMode(true));
    act(() => latest!.searchState.submitSearchMatch('echo hi'));
    act(() => {
      commitCommand?.();
      commitCommand?.();
    });
    expect(latest!.getText()).toBe('');
    expect(latest!.shellMode).toBe(false);
    // A repeated acceptance is a no-op, so a newer draft typed afterwards is
    // never cleared by the stale callback.
    act(() => latest!.setText('next draft'));
    act(() => commitCommand?.());
    expect(latest!.getText()).toBe('next draft');
  });

  it('keeps shell draft tags with shell history when switching to prompt history', async () => {
    localStorage.setItem(
      'qwen-web-shell-command-history',
      JSON.stringify(['echo recent']),
    );
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['previous prompt']),
    );
    await mount();
    const draftTag = {
      id: 'file:draft.txt',
      value: 'draft.txt',
      serialized: '@draft.txt',
    };
    act(() => latest!.setShellMode(true));
    act(() => {
      latest!.setText('echo draft');
      latest!.addTags([draftTag]);
    });
    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('echo recent');
    expect(latest!.composerTags).toEqual([]);

    act(() => latest!.setShellMode(false));
    act(() => pressHistoryKey('ArrowUp'));
    expect(latest!.getText()).toBe('previous prompt');
    act(() => pressHistoryKey('ArrowDown'));
    expect(latest!.getText()).toBe('echo recent');
    expect(latest!.composerTags).toEqual([]);

    act(() => latest!.setShellMode(true));
    act(() => pressHistoryKey('ArrowDown'));
    expect(latest!.getText()).toBe('echo draft');
    expect(latest!.composerTags).toEqual([draftTag]);
  });

  it('restores tags when Tab or a search-result selection recalls history', async () => {
    const serialized = '<context id="search-orders">orders</context>';
    const prompt = `inspect ${serialized} now`;
    const parseUserMessageContent: UserMessageContentParser = (content) =>
      content === prompt
        ? [
            { type: 'text', text: 'inspect ' },
            {
              type: 'tag',
              tag: { id: 'orders', value: 'orders', serialized },
            },
            { type: 'text', text: ' now' },
          ]
        : undefined;
    const { onSubmit } = await mount({ parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
      latest!.setText('draft');
      latest!.searchState.openHistorySearch();
    });

    const preventDefault = vi.fn();
    act(() => {
      latest!.searchState.handleSearchKeyDown({
        key: 'Tab',
        nativeEvent: { isComposing: false },
        preventDefault,
      } as unknown as React.KeyboardEvent<HTMLInputElement>);
    });

    const editor = container!.querySelector('.cm-content')!;
    expect(preventDefault).toHaveBeenCalled();
    expect(editor.textContent).toContain('orders');
    expect(editor.textContent).not.toContain(serialized);

    act(() => latest!.searchState.restoreSearchMatch?.(prompt));
    expect(editor.textContent).toContain('orders');
    expect(editor.textContent).not.toContain(serialized);

    act(() => {
      latest!.setText('draft');
      latest!.searchState.openHistorySearch();
    });
    act(() => {
      latest!.searchState.handleSearchKeyDown({
        key: 'Enter',
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent<HTMLInputElement>);
    });
    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 8,
            end: 8 + serialized.length,
            text: serialized,
            reference: expect.objectContaining({ id: 'orders', serialized }),
          }),
        ],
      },
    );
  });

  it('does not prepend stale top tags when Ctrl-R submits a recalled inline tag', async () => {
    const serialized = '<context id="search-stale-orders">orders</context>';
    const prompt = `inspect ${serialized} now`;
    const parseUserMessageContent: UserMessageContentParser = (content) =>
      content === prompt
        ? [
            { type: 'text', text: 'inspect ' },
            {
              type: 'tag',
              tag: { id: 'orders', value: 'orders', serialized },
            },
            { type: 'text', text: ' now' },
          ]
        : undefined;
    const { onSubmit } = await mount({ parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
    });
    act(() => {
      latest!.addTags([
        {
          id: 'stale',
          value: 'stale',
          serialized: '<context id="stale">stale</context>',
        },
      ]);
    });
    expect(latest!.composerTags).toHaveLength(1);

    act(() => {
      latest!.setText('draft');
      latest!.searchState.openHistorySearch();
    });
    act(() => {
      latest!.searchState.handleSearchKeyDown({
        key: 'Enter',
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
      } as unknown as React.KeyboardEvent<HTMLInputElement>);
    });

    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 8,
            end: 8 + serialized.length,
            text: serialized,
            reference: expect.objectContaining({ id: 'orders', serialized }),
          }),
        ],
      },
    );
  });

  it('submits the selected plain Ctrl-R history text instead of a visible followup', async () => {
    const historyText = 'inspect the orders';
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify([historyText]),
    );
    const { onSubmit } = await mount({
      followupState: {
        isVisible: true,
        shownAt: Date.now(),
        suggestion: 'inspect the orders table and summarize',
      },
    });

    act(() => {
      latest!.setText('draft');
      latest!.searchState.openHistorySearch();
      latest!.searchState.submitSearchMatch(historyText);
    });

    expect(onSubmit).toHaveBeenLastCalledWith(
      historyText,
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('keeps history source text and skips annotations for mismatched parser output', async () => {
    const prompt = '<context id="orders">orders</context>';
    const parseUserMessageContent: UserMessageContentParser = (content) =>
      content === prompt
        ? [
            {
              type: 'tag',
              tag: {
                id: 'orders',
                value: 'orders',
                serialized: '<context id="other">other</context>',
              },
            },
          ]
        : undefined;
    const { onSubmit } = await mount({ parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
      latest!.setText('draft');
    });

    const editor = container!.querySelector('.cm-content')!;
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });

    expect(editor.textContent).toContain(prompt);
    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
      },
    );
  });

  it('restores tags when a history search submission is rejected', async () => {
    const serialized = '<context id="rejected-orders">orders</context>';
    const prompt = `inspect ${serialized} now`;
    const parseUserMessageContent: UserMessageContentParser = (content) =>
      content === prompt
        ? [
            { type: 'text', text: 'inspect ' },
            {
              type: 'tag',
              tag: { id: 'orders', value: 'orders', serialized },
            },
            { type: 'text', text: ' now' },
          ]
        : undefined;
    const onSubmit = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(false);
    await mount({ onSubmit, parseUserMessageContent });

    act(() => {
      latest!.setText(prompt);
      latest!.submitText();
      latest!.searchState.submitSearchMatch(prompt);
    });

    const editor = container!.querySelector('.cm-content')!;
    expect(onSubmit).toHaveBeenLastCalledWith(
      prompt,
      undefined,
      undefined,
      expect.any(Function),
      {
        draftText: expect.any(String),
        isCurrentDraft: expect.any(Function),
        retainDraftDuringSessionCreation: expect.any(Function),
        inputAnnotations: [
          expect.objectContaining({
            start: 8,
            end: 8 + serialized.length,
            text: serialized,
            reference: expect.objectContaining({ id: 'orders', serialized }),
          }),
        ],
      },
    );
    expect(editor.textContent).toContain('orders');
    expect(editor.textContent).not.toContain(serialized);
  });
});

it('invalidates a pending capacity continuation when the composer draft changes', async () => {
  const onSubmit = vi.fn(() => false);
  await mount({ onSubmit });
  act(() => {
    latest!.setText('original');
    latest!.submitText();
  });
  const metadata = onSubmit.mock.calls[0]?.[4] as unknown as {
    isCurrentDraft(): boolean;
  };
  expect(metadata.isCurrentDraft()).toBe(true);
  act(() => latest!.setText('new draft'));
  expect(metadata.isCurrentDraft()).toBe(false);
  act(() => latest!.setText('original'));
  expect(metadata.isCurrentDraft()).toBe(false);
});

it('treats a committed and cleared draft as current until new input is typed', async () => {
  const onSubmit = vi.fn(() => false);
  const mounted = await mount({ onSubmit });
  act(() => {
    latest!.setText('hello');
    latest!.submitText();
  });
  const call = onSubmit.mock.calls[0] as unknown as [
    string,
    unknown,
    unknown,
    () => void,
    import('./useComposerCore').ComposerSubmitMetadata,
  ];
  act(() => call[3]());
  expect(latest!.getText()).toBe('');
  expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(true);
  await call[4].retainDraftDuringSessionCreation!(async (allocated) => {
    allocated('created-session');
    mounted.switchSession('created-session', '/work/b');
    await act(async () => {});
    expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
      true,
    );
  });
  act(() => latest!.setText('new draft'));
  expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(false);
});

it('retains the guarded retry draft across its initial session allocation and clears it only on acceptance', async () => {
  const onSubmit = vi.fn(() => false);
  const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/b' });
  act(() => {
    latest!.setText('original');
    latest!.submitText();
  });
  const call = onSubmit.mock.calls[0] as unknown as [
    string,
    unknown,
    unknown,
    () => void,
    import('./useComposerCore').ComposerSubmitMetadata,
  ];
  await call[4].retainDraftDuringSessionCreation!(
    async (onSessionAllocated) => {
      onSessionAllocated('created-session');
      mounted.switchSession('created-session', '/work/b');
      await act(async () => {});
      expect(latest!.getText()).toBe('original');
      expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
        true,
      );
      act(() => call[3]());
    },
  );
  expect(latest!.getText()).toBe('');
});

it('retains the draft when a menu prepares an initial session', async () => {
  const onSubmit = vi.fn(() => false);
  const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/a' });
  act(() => latest!.setText('menu draft'));
  act(() => window.dispatchEvent(new Event('pagehide')));
  expect(localStorage.getItem(getPendingTaskDraftKey('/work/a'))).toBe(
    'menu draft',
  );
  await latest!.handle.retainDraftDuringSessionCreation(
    async (onSessionAllocated) => {
      onSessionAllocated('created-session');
      mounted.switchSession('created-session', '/work/a');
      await act(async () => {});
      expect(latest!.getText()).toBe('menu draft');
      expect(localStorage.getItem(getSessionDraftKey('created-session'))).toBe(
        'menu draft',
      );
      // The pre-session record moves into the session instead of lingering as a
      // pending-task draft.
      expect(
        localStorage.getItem(getPendingTaskDraftKey('/work/a')),
      ).toBeNull();
    },
  );
});

it.each(['immediate', 'deferred', 'after leaving'] as const)(
  'does not store a recalled history entry as the prepared session draft (%s acceptance)',
  async (acceptance) => {
    const workspace = '/work/a';
    const sessionId = 'created-session';
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    localStorage.setItem(
      getPromptHistoryStorageKey(workspace),
      JSON.stringify(['recalled prompt']),
    );
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
      () => acceptance === 'immediate',
    );
    const mounted = await mount({ onSubmit, atWorkspaceCwd: workspace });
    await flushDraftAttachments();
    const file = { name: 'notes.txt', media_type: 'text/plain', text: 'notes' };
    act(() => {
      latest!.setText('menu draft');
      latest!.handle.restoreFiles([file]);
      pressHistoryKey('ArrowUp');
    });
    expect(latest!.getText()).toBe('recalled prompt');
    expect(localStorage.getItem(getPendingTaskDraftKey(workspace))).toBe(
      'menu draft',
    );
    await latest!.handle.retainDraftDuringSessionCreation(async (allocate) => {
      allocate(sessionId);
      mounted.switchSession(sessionId, workspace);
      await flushDraftAttachments();
    });
    expect(latest!.getText()).toBe('recalled prompt');
    expect(localStorage.getItem(getSessionDraftKey(sessionId))).toBe(
      'menu draft',
    );
    expect(localStorage.getItem(getPendingTaskDraftKey(workspace))).toBeNull();

    act(() => latest!.submitText());
    expect(onSubmit.mock.calls[0]?.[0]).toBe('recalled prompt');
    if (acceptance === 'after leaving') {
      mounted.switchSession('other-session', workspace);
    }
    if (acceptance !== 'immediate') {
      act(() => onSubmit.mock.calls[0][3]!());
    }
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(localStorage.getItem(getSessionDraftKey(sessionId))).toBe(
      'menu draft',
    );
    if (acceptance !== 'after leaving') {
      expect(latest!.getText()).toBe('menu draft');
      mounted.switchSession('other-session', workspace);
    }

    act(() => root!.unmount());
    container!.remove();
    await mount({ sessionId, atWorkspaceCwd: workspace });
    await flushDraftAttachments();
    expect(latest!.getText()).toBe('menu draft');
    expect(latest!.pastedFiles).toEqual([file]);
  },
);

it('unrelated existing session keeps its draft during retry creation', async () => {
  const onSubmit = vi.fn(() => false);
  const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/b' });
  localStorage.setItem(getSessionDraftKey('existing-b'), 'B draft');
  act(() => {
    latest!.setText('original');
    latest!.submitText();
  });
  const call = onSubmit.mock.calls[0] as unknown as [
    string,
    unknown,
    unknown,
    () => void,
    import('./useComposerCore').ComposerSubmitMetadata,
  ];
  await call[4].retainDraftDuringSessionCreation!(async () => {
    mounted.switchSession('existing-b', '/work/b');
    await act(async () => {});
    expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
      false,
    );
    expect(latest!.getText()).toBe('B draft');
    expect(localStorage.getItem(getSessionDraftKey('existing-b'))).toBe(
      'B draft',
    );
  });
});
it('late acceptance does not clear unrelated existing session draft', async () => {
  const onSubmit = vi.fn(() => false);
  const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work/b' });
  localStorage.setItem(getSessionDraftKey('existing-b'), 'B draft');
  act(() => {
    latest!.setText('original');
    latest!.submitText();
  });
  const call = onSubmit.mock.calls[0] as unknown as [
    string,
    unknown,
    unknown,
    () => void,
    import('./useComposerCore').ComposerSubmitMetadata,
  ];
  await call[4].retainDraftDuringSessionCreation!(async () => {
    mounted.switchSession('existing-b', '/work/b');
    await act(async () => {});
    act(() => call[3]());
    expect(latest!.getText()).toBe('B draft');
  });
});

describe('composer draft attachment races', () => {
  function seed(
    fake: ReturnType<typeof createFakeIndexedDB>,
    session: string,
    attachments: unknown,
  ) {
    if (!fake.stores.has('attachments'))
      fake.db.createObjectStore('attachments');
    fake.db.seed('attachments', getSessionDraftKey(session), attachments);
  }

  it('clears an attachment-only archive when a host accepts after unmount', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    await mount({ sessionId: 'session-a' });
    await flushDraftAttachments();
    act(() =>
      latest!.handle.restoreImages([{ data: 'sent', media_type: 'image/png' }]),
    );
    await flushDraftAttachments();
    act(() => root!.unmount());
    clearComposerDraftIfMatches(SESSION_A_DRAFT_KEY, '');
    await flushDraftAttachments();
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(
      false,
    );
    root = null;
  });

  it('invalidates a host cleanup guard when a newer attachment is staged', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    await mount({ sessionId: 'session-a' });
    await flushDraftAttachments();
    act(() => latest!.setText('same text'));
    const isDraftUnchanged = captureComposerDraftGuard(SESSION_A_DRAFT_KEY);
    expect(isDraftUnchanged()).toBe(true);
    act(() =>
      latest!.handle.restoreFiles([
        { name: 'new.txt', media_type: 'text/plain', text: 'unsent' },
      ]),
    );
    expect(isDraftUnchanged()).toBe(false);
  });

  it.each([
    'switch',
    'new pending',
    'unmount',
    'attachments-only',
    'text',
    'file',
    'edit before allocation',
    'unscoped edit before allocation',
  ])('handles migrated draft acceptance after %s', async (action) => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const cwd = action.startsWith('unscoped') ? undefined : '/work';
    const onSubmit = vi.fn(() => false);
    const mounted = await mount({ onSubmit, atWorkspaceCwd: cwd });
    await flushDraftAttachments();
    const image = { data: 'migration-X', media_type: 'image/png' };
    const file = { name: 'X.txt', media_type: 'text/plain', text: 'X bytes' };
    const newer = { name: 'Y.txt', media_type: 'text/plain', text: 'Y bytes' };
    const submittedText =
      action === 'attachments-only' ? '' : 'submitted draft';
    act(() => {
      latest!.setText(submittedText);
      latest!.handle.restoreImages([image]);
      latest!.handle.restoreFiles([file]);
      latest!.submitText();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const call = onSubmit.mock.calls[0] as unknown as [
      string,
      unknown,
      unknown,
      ComposerSubmitCommit,
      import('./useComposerCore').ComposerSubmitMetadata,
    ];
    expect(call.slice(0, 3)).toEqual([submittedText, [image], [file]]);
    const editedBefore = action.endsWith('edit before allocation');
    if (editedBefore) act(() => latest!.setText('new unsent draft'));
    await call[4].retainDraftDuringSessionCreation!(async (allocated) => {
      allocated('created-session');
      mounted.switchSession('created-session', cwd);
      await flushDraftAttachments();
      expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
        !editedBefore,
      );
      if (action === 'text') act(() => latest!.setText('new unsent draft'));
      if (action === 'file') act(() => latest!.handle.restoreFiles([newer]));
      if (action === 'unmount') act(() => root!.unmount());
      else
        mounted.switchSession(
          action === 'new pending' ? undefined : 'session-b',
          cwd,
        );
      act(() => call[3]());
      await flushDraftAttachments();
    });
    const keepDraft = editedBefore || action === 'text' || action === 'file';
    if (cwd)
      expect(localStorage.getItem(getPendingTaskDraftKey(cwd))).toBeNull();
    expect(
      fake.stores
        .get('attachments')
        ?.get(getSessionDraftKey('created-session')),
    ).toEqual(
      keepDraft
        ? { images: [image], files: action === 'file' ? [file, newer] : [file] }
        : undefined,
    );
    if (action === 'unmount') {
      container!.remove();
      await mount({ sessionId: 'created-session', atWorkspaceCwd: cwd });
    } else mounted.switchSession('created-session', cwd);
    await flushDraftAttachments();
    expect(latest!.getText()).toBe(
      editedBefore || action === 'text'
        ? 'new unsent draft'
        : keepDraft
          ? 'submitted draft'
          : '',
    );
    expect(latest!.pastedImages).toEqual(keepDraft ? [image] : []);
    expect(latest!.pastedFiles).toEqual(
      keepDraft ? (action === 'file' ? [file, newer] : [file]) : [],
    );
  });

  it.each(['active', 'leave', 'unmount', 'new text', 'edit undo', 'new file'])(
    'handles allocation after removing a submitted image (%s)',
    async (action) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', fake.factory);
      const onSubmit = vi.fn(() => false);
      const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work' });
      await flushDraftAttachments();
      const image = { data: 'submitted image', media_type: 'image/png' };
      const file = { name: 'sent.txt', media_type: 'text/plain', text: 'sent' };
      const newer = { name: 'new.txt', media_type: 'text/plain', text: 'new' };
      act(() => {
        latest!.setText('original');
        latest!.handle.restoreImages([image]);
        latest!.handle.restoreFiles([file]);
        latest!.submitText();
      });
      const call = onSubmit.mock.calls[0] as unknown as [
        string,
        unknown,
        unknown,
        ComposerSubmitCommit,
        import('./useComposerCore').ComposerSubmitMetadata,
      ];
      await call[4].retainDraftDuringSessionCreation!(async (allocated) => {
        act(() => {
          latest!.removeImage(0);
          if (action === 'new text' || action === 'edit undo')
            latest!.setText('new draft');
          if (action === 'edit undo') latest!.setText('original');
          if (action === 'new file') latest!.handle.restoreFiles([newer]);
        });
        allocated('created-session');
        mounted.switchSession('created-session', '/work');
        await flushDraftAttachments();
        expect(call[4].isCurrentDraft!({ allowSessionAssignment: true })).toBe(
          false,
        );
        if (action === 'leave') mounted.switchSession('session-b', '/work');
        if (action === 'unmount') act(() => root!.unmount());
        act(() => call[3]());
        await flushDraftAttachments();
      });
      const keepDraft = ['new text', 'edit undo', 'new file'].includes(action);
      const text = action === 'new text' ? 'new draft' : 'original';
      const key = getSessionDraftKey('created-session');
      expect(localStorage.getItem(getPendingTaskDraftKey('/work'))).toBeNull();
      expect(localStorage.getItem(key)).toBe(keepDraft ? text : null);
      expect(fake.stores.get('attachments')?.get(key)).toEqual(
        keepDraft
          ? {
              images: [],
              files: action === 'new file' ? [file, newer] : [file],
            }
          : undefined,
      );
      if (action === 'unmount') {
        container!.remove();
        await mount({ sessionId: 'created-session', atWorkspaceCwd: '/work' });
      } else mounted.switchSession('created-session', '/work');
      await flushDraftAttachments();
      expect(latest!.getText()).toBe(keepDraft ? text : '');
      expect(latest!.pastedImages).toEqual([]);
      expect(latest!.pastedFiles).toEqual(
        keepDraft ? (action === 'new file' ? [file, newer] : [file]) : [],
      );
    },
  );

  it('keeps a reader busy through allocation for every submission entry', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
    const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(() => false);
    localStorage.setItem(
      getPromptHistoryStorageKey('/work'),
      JSON.stringify(['prior prompt']),
    );
    const mounted = await mount({ onSubmit, atWorkspaceCwd: '/work' });
    await flushDraftAttachments();
    act(() => {
      latest!.setText('submitted');
      latest!.submitText();
    });
    const metadata = onSubmit.mock.calls[0][4]!;
    let release!: () => void;
    const read = FileReader.prototype.readAsDataURL;
    const held = vi
      .spyOn(FileReader.prototype, 'readAsDataURL')
      .mockImplementation(function (this: FileReader, blob: Blob) {
        release = () => read.call(this, blob);
      });
    try {
      act(() =>
        latest!.ingestFiles([
          new File(['png'], 'loading.png', { type: 'image/png' }),
        ]),
      );
      await flushDraftAttachments();
      await metadata.retainDraftDuringSessionCreation!(async (allocated) => {
        allocated('created-session');
        mounted.switchSession('created-session', '/work');
        await flushDraftAttachments();
        expect(latest!.pendingImageBatchCount).toBe(1);
        expect(latest!.canSubmit).toBe(false);
        act(() => {
          latest!.submitText();
          latest!.handle.retryLast();
          latest!.searchState.submitSearchMatch('history');
        });
        expect(onSubmit).toHaveBeenCalledTimes(1);
        release();
        await waitForImageIngestion();
        expect(latest!.canSubmit).toBe(true);
        expect(latest!.pastedImages).toHaveLength(1);
      });
    } finally {
      held.mockRestore();
    }
  });

  it.each([false, true])(
    'clears an accepted draft after removing its submitted image (leave: %s)',
    async (leave) => {
      vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);
      let accepted: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, commit) => {
          accepted = commit;
          return false;
        },
      );
      const mounted = await mount({ sessionId: 'session-a', onSubmit });
      await flushDraftAttachments();
      act(() => {
        latest!.setText('sent text');
        latest!.handle.restoreImages([
          { data: 'sent-X', media_type: 'image/png' },
        ]);
        latest!.submitText();
        latest!.removeImage(0);
      });
      if (leave) mounted.switchSession('session-b', undefined);
      act(() => accepted!());
      await flushDraftAttachments();
      expect(localStorage.getItem(SESSION_A_DRAFT_KEY)).toBeNull();
      if (leave) mounted.switchSession('session-a', undefined);
      expect(latest!.getText()).toBe('');
      expect(latest!.pastedImages).toEqual([]);
    },
  );

  it.each([false, true])(
    'preserves host attachments restored during layout (storage available: %s)',
    async (storageAvailable) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', storageAvailable ? fake.factory : undefined);
      const archived = {
        name: 'archived.txt',
        media_type: 'text/plain',
        text: 'old bytes',
      };
      seed(fake, 'session-a', { images: [], files: [archived] });
      localStorage.setItem(SESSION_A_DRAFT_KEY, 'saved text');
      const image = { data: 'host image', media_type: 'image/png' };
      const file = { name: 'host.txt', media_type: 'text/plain', text: 'host' };
      function Composer() {
        const composer = useComposerCore({
          sessionId: 'session-a',
          onSubmit: vi.fn(),
          commands: [],
          editorTheme: {},
        });
        latest = composer;
        useLayoutEffect(() => {
          composer.handle.restoreImages([image]);
          composer.handle.restoreFiles([file]);
        }, [composer.handle]);
        return <div ref={composer.containerRef} />;
      }
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <Composer />
          </I18nProvider>,
        ),
      );
      await flushDraftAttachments();
      expect(latest!.getText()).toBe('saved text');
      expect(latest!.pastedImages).toEqual([image]);
      expect(latest!.pastedFiles).toEqual(
        storageAvailable ? [file, archived] : [file],
      );
    },
  );

  it.each([
    'add',
    'clear',
    'submit',
    'search submit',
    'managed accept',
  ] as const)(
    'shares the session draft between retained main and split composers (%s)',
    async (edit) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', fake.factory);
      const composers = {} as Record<'main' | 'pane', UseComposerCoreReturn>;
      const submissions = { main: vi.fn(), pane: vi.fn() };
      let acceptOldMain: ComposerSubmitCommit | undefined;
      function Composer({
        slot,
        sessionId,
      }: {
        slot: 'main' | 'pane';
        sessionId: string;
      }) {
        const composer = useComposerCore({
          sessionId,
          onSubmit: submissions[slot],
          commands: [],
          editorTheme: {},
        });
        composers[slot] = composer;
        useLayoutEffect(() => {
          if (slot === 'pane') composer.handle.restoreFiles([y]);
        }, [composer.handle, slot]);
        return <div ref={composer.containerRef} />;
      }
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      const render = (mainSession: string, showPane: boolean) => {
        act(() => {
          root!.render(
            <I18nProvider language="en">
              <Composer key="main" slot="main" sessionId={mainSession} />
              {showPane && (
                <Composer key="pane" slot="pane" sessionId="session-a" />
              )}
            </I18nProvider>,
          );
        });
      };
      const x = { data: 'main-X', media_type: 'image/png' };
      const y = { name: 'Y.txt', media_type: 'text/plain', text: 'pane-Y' };
      const z = { name: 'Z.txt', media_type: 'text/plain', text: 'main-Z' };
      render('session-a', false);
      await flushDraftAttachments();
      act(() => {
        composers.main.setText('main text');
        composers.main.handle.restoreImages([x]);
      });
      await flushDraftAttachments();
      render('session-a', true);
      await flushDraftAttachments();
      expect(composers.pane.pastedImages).toEqual([x]);
      expect(composers.pane.getText()).toBe('main text');
      act(() => undo(composers.pane.viewRef.current!));
      expect(composers.pane.getText()).toBe('main text');
      expect(composers.main.getText()).toBe('main text');
      expect(composers.main.pastedFiles).toEqual([y]);
      act(() => composers.pane.removeFile(0));
      expect(composers.main.pastedFiles).toEqual([]);
      if (edit === 'add') {
        submissions.main.mockImplementationOnce(
          (_text, _images, _files, accepted) => {
            acceptOldMain = accepted;
            return false;
          },
        );
        act(() => composers.main.submitText());
        let release!: () => void;
        const read = FileReader.prototype.readAsDataURL;
        const held = vi
          .spyOn(FileReader.prototype, 'readAsDataURL')
          .mockImplementation(function (this: FileReader, blob: Blob) {
            release = () => read.call(this, blob);
          });
        act(() =>
          composers.pane.ingestFiles([
            new File(['png'], 'loading.png', { type: 'image/png' }),
          ]),
        );
        await flushDraftAttachments();
        expect(composers.main.canSubmit).toBe(false);
        expect(composers.pane.canSubmit).toBe(false);
        act(() => composers.pane.submitText());
        expect(submissions.pane).not.toHaveBeenCalled();
        const abort = vi.spyOn(FileReader.prototype, 'abort');
        act(() => acceptOldMain!());
        expect(abort).not.toHaveBeenCalled();
        release();
        await vi.waitFor(async () => {
          await flushDraftAttachments();
          expect(composers.main.pendingImageBatchCount).toBe(0);
          expect(composers.pane.pendingImageBatchCount).toBe(0);
          expect(composers.main.canSubmit).toBe(true);
          expect(composers.pane.canSubmit).toBe(true);
          expect(composers.pane.pastedImages).toHaveLength(2);
        });
        abort.mockRestore();
        held.mockRestore();
        act(() => composers.main.removeImage(1));
        expect(composers.pane.pastedImages).toEqual([x]);
      }
      const tag = {
        id: 'shared-file',
        kind: 'file' as const,
        value: 'shared.txt',
        serialized: '@shared.txt',
      };
      act(() => composers.main.addTags([tag], { placement: 'top' }));
      expect(composers.pane.composerTags).toEqual([tag]);
      act(() => composers.pane.removeTopTag(tag.id));
      expect(composers.main.composerTags).toEqual([]);
      act(() =>
        composers.main.addTags([tag], { placement: 'inline', position: 'end' }),
      );
      expect(
        getInlineComposerTags(composers.pane.viewRef.current!).map(
          (entry) => entry.id,
        ),
      ).toEqual([tag.id]);
      act(() =>
        composers.main.searchState.restoreSearchMatch!('temporary history'),
      );
      expect(composers.pane.getText()).toContain('main text');
      act(() => {
        composers.pane.setText('pane text');
        composers.pane.handle.restoreFiles([y]);
      });
      expect(composers.main.getText()).toBe('pane text');
      act(() => {
        composers.pane.viewRef.current!.dispatch({ selection: { anchor: 4 } });
        composers.main.setText('pane text!');
      });
      expect(composers.pane.viewRef.current!.state.selection.main.anchor).toBe(
        4,
      );
      act(() => composers.main.setText('pane text'));
      expect(getInlineComposerTags(composers.main.viewRef.current!)).toEqual(
        [],
      );
      expect(composers.main.pastedFiles).toEqual([y]);
      act(() => composers.main.handle.restoreFiles([z]));
      expect(composers.pane.pastedFiles).toEqual([y, z]);
      act(() => composers.pane.removeFile(0));
      expect(composers.main.pastedFiles).toEqual([z]);
      const annotation = {
        start: 0,
        end: 4,
        text: 'pane',
        reference: {
          id: 'file:shared',
          kind: 'file' as const,
          value: 'shared.txt',
        },
      };
      act(() => composers.main.handle.restoreInputAnnotations([annotation]));
      act(() => {
        if (edit === 'add') {
          composers.pane.handle.restoreFiles([y]);
          expect(acceptOldMain).toBeTypeOf('function');
          acceptOldMain!();
        } else if (edit === 'managed accept') {
          clearComposerDraftIfMatches(SESSION_A_DRAFT_KEY, 'pane text');
        } else if (edit === 'submit') composers.pane.submitText();
        else if (edit === 'search submit') {
          composers.pane.searchState.openHistorySearch();
          composers.pane.searchState.submitSearchMatch('from history');
        } else {
          composers.main.searchState.restoreSearchMatch!('old history');
          composers.main.handle.clear();
        }
      });
      if (edit === 'submit') {
        expect(submissions.pane).toHaveBeenCalledWith(
          'pane text',
          [x],
          [z],
          expect.any(Function),
          expect.objectContaining({ inputAnnotations: [annotation] }),
        );
      }
      await flushDraftAttachments();
      const expected =
        edit === 'add' ? { images: [x], files: [z, y] } : undefined;
      const archive = () =>
        fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY);
      expect(archive()).toEqual(expected);
      render('session-a', false);
      expect(composers.main.pastedImages).toEqual(edit === 'add' ? [x] : []);
      expect(composers.main.getText()).toBe(edit === 'add' ? 'pane text' : '');
      render('session-b', false);
      await flushDraftAttachments();
      expect(archive()).toEqual(expected);
      render('session-a', false);
      await flushDraftAttachments();
      expect(composers.main.pastedImages).toEqual(edit === 'add' ? [x] : []);
      expect(composers.main.pastedFiles).toEqual(edit === 'add' ? [z, y] : []);
    },
  );

  it.each(
    [true, false].flatMap((storageAvailable) =>
      ['attachment', 'text', 'tag'].map((edit) => ({ storageAvailable, edit })),
    ),
  )(
    'preserves a newer remounted draft when the old instance accepts ($edit edit, storage available: $storageAvailable)',
    async ({ storageAvailable, edit }) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', storageAvailable ? fake.factory : undefined);
      let commit: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, accepted) => {
          commit = accepted;
          return false;
        },
      );
      const x = { data: 'submitted-X', media_type: 'image/png' };
      const y = { name: 'Y.txt', media_type: 'text/plain', text: 'unsent-Y' };
      const tag = {
        id: 'file:new',
        kind: 'file' as const,
        value: 'new',
        serialized: '@new',
        metadata: { managedFile: { text: 'new bytes' } },
      };
      await mount({
        sessionId: 'session-a',
        onSubmit,
        persistFileReferences: true,
      });
      await flushDraftAttachments();
      act(() => {
        latest!.handle.restoreImages([x]);
        latest!.setText('same text');
        latest!.submitText();
      });
      act(() => root!.unmount());
      container!.remove();
      await mount({ sessionId: 'session-a', persistFileReferences: true });
      await flushDraftAttachments();
      act(() => {
        if (edit === 'text') latest!.setText('new unsent text');
        else if (edit === 'tag') latest!.addTags([tag], { placement: 'top' });
        else latest!.handle.restoreFiles([y]);
      });
      await flushDraftAttachments();
      expect(localStorage.getItem(SESSION_A_DRAFT_KEY)).toBe('same text');
      act(() => commit!());
      await flushDraftAttachments();
      expect(localStorage.getItem(SESSION_A_DRAFT_KEY)).toBe('same text');
      if (storageAvailable) {
        expect(
          fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY),
        ).toEqual({
          images: [x],
          files: edit === 'attachment' ? [y] : [],
        });
      }
      act(() => root!.unmount());
      container!.remove();
      await mount({ sessionId: 'session-a', persistFileReferences: true });
      await flushDraftAttachments();
      expect(latest!.getText()).toBe(
        edit === 'text' ? 'new unsent text' : 'same text',
      );
      expect(latest!.pastedImages).toEqual(storageAvailable ? [x] : []);
      expect(latest!.pastedFiles).toEqual(
        storageAvailable && edit === 'attachment' ? [y] : [],
      );
      expect(latest!.composerTags).toEqual(edit === 'tag' ? [tag] : []);
    },
  );

  it.each([false, true])(
    'preserves outgoing and unread destination archives during an atomic capability switch (read pending: %s)',
    async (deferGets) => {
      const fake = createFakeIndexedDB({ deferGets });
      vi.stubGlobal('indexedDB', fake.factory);
      const image = { data: 'A image', media_type: 'image/png' };
      const file = { name: 'A.txt', media_type: 'text/plain', text: 'A file' };
      const bFile = { name: 'B.txt', media_type: 'text/plain', text: 'B file' };
      seed(fake, 'session-a', { images: [image], files: [file] });
      seed(fake, 'session-b', { images: [], files: [bFile] });
      const mounted = await mount({
        sessionId: 'session-a',
        attachmentsEnabled: true,
      });
      await flushDraftAttachments();
      mounted.switchSession('session-b', '/work/b', false);
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([]);
      expect(latest!.pastedFiles).toEqual([]);
      expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
        images: [image],
        files: [file],
      });
      expect(
        fake.stores.get('attachments')?.get(getSessionDraftKey('session-b')),
      ).toEqual({ images: [], files: [bFile] });
      mounted.switchSession('session-a', undefined, true);
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([image]);
      expect(latest!.pastedFiles).toEqual([file]);
    },
  );

  it('preserves the departing archive when target context changes before session ID', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'A image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const mounted = await mount({
      sessionId: 'session-a',
      atWorkspaceCwd: '/work',
      composerScopeKey: '/work',
      attachmentsEnabled: true,
    });
    await flushDraftAttachments();
    mounted.switchSession('session-a', undefined, false, 'live');
    await flushDraftAttachments();
    mounted.switchSession('session-b', undefined, false, 'live');
    await flushDraftAttachments();
    mounted.switchSession('session-a', '/work', true, '/work');
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [image],
      files: [],
    });
  });

  it('restores on re-enabling while same-session workspace metadata resolves', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'A image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const mounted = await mount({
      sessionId: 'session-a',
      attachmentsEnabled: false,
    });
    mounted.switchSession('session-a', '/work', true);
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    mounted.setAttachmentsEnabled(false);
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([]);
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(
      false,
    );
  });

  it('restores a previously disabled archive when a pending context change is cancelled', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'A image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const mounted = await mount({
      sessionId: 'session-a',
      composerScopeKey: '/work',
      attachmentsEnabled: false,
    });
    mounted.switchSession('session-a', undefined, false, 'live');
    mounted.switchSession('session-a', '/work', true, '/work');
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
  });

  it.each([false, true])(
    'keeps same-session attachments when workspace resolves (read pending: %s)',
    async (deferGets) => {
      const fake = createFakeIndexedDB({ deferGets });
      vi.stubGlobal('indexedDB', fake.factory);
      const image = { data: 'archived', media_type: 'image/png' };
      seed(fake, 'session-a', { images: [image], files: [] });
      const mounted = await mount({ sessionId: 'session-a' });
      await flushDraftAttachments();
      mounted.switchSession('session-a', '/work');
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([image]);
      expect(latest!.canSubmit).toBe(true);
    },
  );

  it('keeps a waiting host submission when only workspace metadata resolves', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const onSubmit = vi.fn();
    const mounted = await mount({
      sessionId: 'session-a',
      onSubmit,
      composerInput: { text: 'host prompt', submit: true },
    });
    await flushDraftAttachments();
    mounted.switchSession('session-a', '/work');
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0].slice(0, 2)).toEqual([
      'host prompt',
      [image],
    ]);
  });

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    'restores pending attachments when workspace resolves (new attachment: %s, stored text: %s)',
    async (addAttachment, hasStoredText) => {
      const fake = createFakeIndexedDB({ deferGets: true });
      vi.stubGlobal('indexedDB', fake.factory);
      const image = { data: 'archived', media_type: 'image/png' };
      const archived = {
        name: 'old.txt',
        media_type: 'text/plain',
        text: 'old',
      };
      const added = { name: 'new.txt', media_type: 'text/plain', text: 'new' };
      fake.db.createObjectStore('attachments');
      const key = getPendingTaskDraftKey('/work');
      fake.db.seed('attachments', key, { images: [image], files: [archived] });
      if (hasStoredText) localStorage.setItem(key, 'older draft');
      const mounted = await mount();
      if (addAttachment) act(() => latest!.handle.restoreFiles([added]));
      mounted.switchSession(undefined, '/work');
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([image]);
      expect(latest!.getText()).toBe(hasStoredText ? 'older draft' : '');
      expect(latest!.pastedFiles).toEqual(
        addAttachment ? [added, archived] : [archived],
      );
      expect(fake.stores.get('attachments')?.get(key)).toEqual({
        images: [image],
        files: addAttachment ? [added, archived] : [archived],
      });
    },
  );

  it('waits for archived attachments before enabling or accepting submission', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived-image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    localStorage.setItem(SESSION_A_DRAFT_KEY, 'please review image');
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['from history']),
    );
    const onSubmit = vi.fn();
    await mount({ sessionId: 'session-a', onSubmit });
    await flushDraftAttachments();
    expect(latest!.getText()).toBe('please review image');
    expect(latest!.pastedImages).toEqual([]);
    expect(latest!.canSubmit).toBe(false);
    act(() => latest!.submitText());
    act(() => latest!.retryLast());
    act(() => latest!.setShellMode(true));
    act(() => latest!.searchState.submitSearchMatch('from history'));
    act(() => latest!.setShellMode(false));
    expect(onSubmit).not.toHaveBeenCalled();
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(latest!.canSubmit).toBe(true);
    act(() => latest!.submitText());
    expect(onSubmit.mock.calls[0][0]).toBe('please review image');
    expect(onSubmit.mock.calls[0][1]).toEqual([image]);
    await flushDraftAttachments();
    expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(
      false,
    );
  });

  it('keeps both same-name files added before and during a restore', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const archived = {
      name: 'notes.txt',
      media_type: 'text/plain',
      text: 'old unique content',
    };
    const newer = {
      name: 'notes.txt',
      media_type: 'text/plain',
      text: 'new different content',
    };
    seed(fake, 'session-a', { images: [], files: [archived] });
    await mount({ sessionId: 'session-a' });
    await flushDraftAttachments();
    act(() => latest!.handle.restoreFiles([newer]));
    fake.releaseLoads();
    await flushDraftAttachments();
    const files = [newer, { ...archived, name: 'notes (1).txt' }];
    expect(latest!.pastedFiles).toEqual(files);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [],
      files,
    });
  });

  it.each(['A prompt', ''])(
    'finishes B restore when A is accepted (text: %s)',
    async (text) => {
      const fake = createFakeIndexedDB({ deferGets: true });
      vi.stubGlobal('indexedDB', fake.factory);
      const bImage = { data: 'session-b-image', media_type: 'image/png' };
      seed(fake, 'session-b', { images: [bImage], files: [] });
      let commit: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, accepted) => {
          commit = accepted;
          return false;
        },
      );
      const mounted = await mount({ sessionId: 'session-a', onSubmit });
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      act(() => {
        latest!.handle.restoreImages([
          { data: 'A image', media_type: 'image/png' },
        ]);
        latest!.setText(text);
        latest!.submitText();
      });
      mounted.switchSession('session-b', undefined);
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([]);
      act(() => commit!());
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([bImage]);
      expect(latest!.canSubmit).toBe(true);
      expect(fake.stores.get('attachments')?.has(SESSION_A_DRAFT_KEY)).toBe(
        false,
      );
      expect(
        fake.stores.get('attachments')?.get(getSessionDraftKey('session-b')),
      ).toEqual({ images: [bImage], files: [] });
      mounted.switchSession('session-c', undefined);
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      mounted.switchSession('session-b', undefined);
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(latest!.pastedImages).toEqual([bImage]);
    },
  );
  it.each([false, true])(
    'keeps newer A attachments after late acceptance (text changed: %s)',
    async (changeText) => {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', fake.factory);
      let commit: ComposerSubmitCommit | undefined;
      const onSubmit = vi.fn<UseComposerCoreOptions['onSubmit']>(
        (_text, _images, _files, accepted) => {
          commit = accepted;
          return false;
        },
      );
      const x = { data: 'submitted-X', media_type: 'image/png' };
      const y = { data: 'new-unsent-Y', media_type: 'image/png' };
      const mounted = await mount({ sessionId: 'session-a', onSubmit });
      await flushDraftAttachments();
      act(() => {
        latest!.handle.restoreImages([x]);
        latest!.setText('submitted A');
        latest!.submitText();
      });
      expect(onSubmit.mock.calls[0][1]).toEqual([x]);
      act(() => {
        latest!.handle.restoreImages([y]);
        if (changeText) latest!.setText('new unsent A draft');
      });
      await flushDraftAttachments();
      mounted.switchSession('session-b', undefined);
      await flushDraftAttachments();
      expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
        images: [x, y],
        files: [],
      });
      act(() => commit!());
      await flushDraftAttachments();
      expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
        images: [x, y],
        files: [],
      });
      mounted.switchSession('session-a', undefined);
      await flushDraftAttachments();
      expect(latest!.getText()).toBe(
        changeText ? 'new unsent A draft' : 'submitted A',
      );
      expect(latest!.pastedImages).toEqual([x, y]);
    },
  );
  it('keeps both archives through A-B-A switches before either read finishes', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const mounted = await mount({ sessionId: 'session-a' });
    const added = { name: 'new.txt', media_type: 'text/plain', text: 'new' };
    act(() => latest!.handle.restoreFiles([added]));
    mounted.switchSession('session-b', undefined);
    await flushDraftAttachments();
    mounted.switchSession('session-a', undefined);
    await flushDraftAttachments();
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(latest!.pastedFiles).toEqual([added]);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [image],
      files: [added],
    });
  });

  it('does not revive cleared attachments when new ones arrive during the read', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    seed(fake, 'session-a', {
      images: [{ data: 'old', media_type: 'image/png' }],
      files: [],
    });
    await mount({ sessionId: 'session-a' });
    const image = { data: 'new', media_type: 'image/png' };
    act(() => {
      latest!.handle.clear();
      latest!.handle.restoreImages([image]);
    });
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [image],
      files: [],
    });
  });
  it('allows submission after attachment storage fails', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB({ failOpen: true }).factory);
    const onSubmit = vi.fn();
    await mount({ sessionId: 'session-a', onSubmit });
    await flushDraftAttachments();
    act(() => latest!.setText('still usable'));
    expect(latest!.canSubmit).toBe(true);
    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledWith(
      'still usable',
      undefined,
      undefined,
      expect.any(Function),
      expect.any(Object),
    );
  });
  it('waits to auto-submit host input until its draft attachments restore', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived-image', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    const onSubmit = vi.fn();
    await mount({
      sessionId: 'session-a',
      onSubmit,
      composerInput: { text: 'host prompt', submit: true },
    });
    await flushDraftAttachments();
    expect(onSubmit).not.toHaveBeenCalled();
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0].slice(0, 2)).toEqual([
      'host prompt',
      [image],
    ]);
  });
  it.each(['switch', 'edit', 'unmount'])(
    'cancels waiting host submission after %s',
    async (action) => {
      const fake = createFakeIndexedDB({ deferGets: true });
      vi.stubGlobal('indexedDB', fake.factory);
      const onSubmit = vi.fn();
      const mounted = await mount({
        sessionId: 'session-a',
        onSubmit,
        composerInput: { text: 'host prompt', submit: true },
      });
      await flushDraftAttachments();
      if (action === 'switch') mounted.switchSession('session-b', undefined);
      else if (action === 'edit') act(() => latest!.setText('new draft'));
      else act(() => root?.unmount());
      await flushDraftAttachments();
      fake.releaseLoads();
      await flushDraftAttachments();
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );
  it('keeps unread archived attachments when a newly added chip is removed', async () => {
    const fake = createFakeIndexedDB({ deferGets: true });
    vi.stubGlobal('indexedDB', fake.factory);
    const image = { data: 'archived', media_type: 'image/png' };
    seed(fake, 'session-a', { images: [image], files: [] });
    await mount({ sessionId: 'session-a' });
    act(() => {
      latest!.handle.restoreFiles([
        { name: 'temporary.txt', media_type: 'text/plain', text: 'temporary' },
      ]);
      latest!.removeFile(0);
    });
    fake.releaseLoads();
    await flushDraftAttachments();
    expect(latest!.pastedImages).toEqual([image]);
    expect(latest!.pastedFiles).toEqual([]);
    expect(fake.stores.get('attachments')?.get(SESSION_A_DRAFT_KEY)).toEqual({
      images: [image],
      files: [],
    });
  });
});

function pressEditorKey(key: string, isComposing = false) {
  const init = { key, code: key, isComposing, bubbles: true, cancelable: true };
  const editor = container!.querySelector('.cm-content')!;
  editor.dispatchEvent(new KeyboardEvent('keydown', init));
}
const pressEnter = () => pressEditorKey('Enter');

describe('useComposerCore follow-up submission', () => {
  const followupState = {
    isVisible: true,
    shownAt: 0,
    suggestion: 'inspect the orders table',
  };

  it.each(['Tab', 'ArrowRight'])(
    '%s accepts only a visible remainder',
    async (key) => {
      const onAcceptFollowup = vi.fn();
      const suggestion = '/review changes';
      await mount({
        followupState: { ...followupState, suggestion },
        onAcceptFollowup,
        commands: [],
        allowEmptySlashMenu: true,
      });
      const view = latest!.viewRef.current!;
      const press = (ime = false) => act(() => pressEditorKey(key, ime));
      act(() => latest!.insertText('/review'));
      expect(latest!.slashMenu).not.toBeNull();
      press();
      act(() => latest!.closeSlashMenu());
      press(true);
      for (const head of [2, 7]) {
        act(() => view.dispatch({ selection: { anchor: 2, head } }));
        press();
        expect(view.state.doc.toString()).toBe('/review');
      }
      act(() => latest!.setText(suggestion));
      press();
      expect(onAcceptFollowup).not.toHaveBeenCalled();
      act(() => latest!.setText(''));
      press();
      expect(onAcceptFollowup).toHaveBeenCalledOnce();
      expect(view.state.doc.toString()).toBe(suggestion);
    },
  );

  it.each([
    { name: 'photo.png', type: 'image/png', text: '', method: 'Enter' },
    { name: 'notes.txt', type: 'text/plain', text: '', method: 'Enter' },
    { name: 'photo.png', type: 'image/png', text: 'inspect', method: 'button' },
  ])(
    'submits $name via $method with only the draft text',
    async ({ name, type, text, method }) => {
      const onAcceptFollowup = vi.fn();
      const { onSubmit } = await mount({ followupState, onAcceptFollowup });
      act(() => {
        latest!.setText(text);
        latest!.ingestFiles([new File(['contents'], name, { type })]);
      });
      await waitForImageIngestion();
      const { pastedImages, pastedFiles } = latest!;
      expect(pastedImages.length + pastedFiles.length).toBe(1);

      act(() => {
        if (method === 'Enter') pressEnter();
        else latest!.submitText();
      });

      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0]!.slice(0, 3)).toEqual([
        text,
        pastedImages.length ? pastedImages : undefined,
        pastedFiles.length ? pastedFiles : undefined,
      ]);
      expect(onAcceptFollowup).not.toHaveBeenCalled();
    },
  );

  it('keeps the suggestion unaccepted if Enter is pressed during attachment ingestion', async () => {
    const onAcceptFollowup = vi.fn();
    const { onSubmit } = await mount({ followupState, onAcceptFollowup });

    act(() => {
      latest!.ingestFiles([
        new File(['contents'], 'notes.txt', { type: 'text/plain' }),
      ]);
      pressEnter();
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(onAcceptFollowup).not.toHaveBeenCalled();
    await waitForImageIngestion();
  });

  it.each(['Enter', 'Send'])(
    '%s ignores an empty hint and sends only a typed prefix',
    async (method) => {
      const onAcceptFollowup = vi.fn();
      const { onSubmit } = await mount({ followupState, onAcceptFollowup });
      const send = () =>
        method === 'Enter' ? pressEnter() : latest!.submitText();
      expect(latest!.hasContent).toBe(false);
      act(send);
      expect(onSubmit).not.toHaveBeenCalled();
      act(() => latest!.setText('inspect'));
      expect(container!.querySelector('.cm-followup-ghost')?.textContent).toBe(
        ' the orders table',
      );
      act(send);
      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit.mock.calls[0]![0]).toBe('inspect');
      expect(latest!.hasContent).toBe(false);
      expect(onAcceptFollowup).not.toHaveBeenCalled();
    },
  );

  it('sends a tag without adding predicted text', async () => {
    const { onSubmit } = await mount({
      followupState,
      composerInput: {
        tags: [{ id: 'file:notes', kind: 'file', value: 'notes.txt' }],
      },
    });
    expect(latest!.hasContent).toBe(true);
    act(() => latest!.submitText());
    expect(onSubmit.mock.calls[0][0]).toContain('notes.txt');
    expect(onSubmit.mock.calls[0][0]).not.toContain(followupState.suggestion);
  });
});

describe('useComposerCore follow-up group escape', () => {
  const pressEscape = () => act(() => pressEditorKey('Escape'));

  it('ignores the group on Escape while preserving the draft and attachments', async () => {
    await checkDraftEscape(mount, () => latest!, pressEscape);
  });

  it('lets an open menu take Escape before ignoring the list-only group', async () => {
    await checkMenuEscape(mount, () => latest!, { pressEscape });
  });
});

describe('useComposerCore prepareSubmit gate', () => {
  function deferredPrepare() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepareSubmit = vi.fn(() => gate);
    return { prepareSubmit, release };
  }

  it('submitText waits for prepareSubmit and sends text inserted during it', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('typed'));

    act(() => latest!.submitText());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(true);

    await act(async () => {
      latest!.insertText(' dictated');
      release();
    });
    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('typed dictated');
    expect(latest!.submitPreparing).toBe(false);
    expect(latest!.getText()).toBe('');
  });

  it('Enter waits for prepareSubmit before submitting', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('typed'));

    act(() => pressEnter());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(true);

    await act(async () => {
      latest!.insertText(' dictated');
      release();
    });
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('typed dictated');
  });

  it('drops reentrant submits while preparation is in flight', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('once'));

    act(() => latest!.submitText());
    act(() => latest!.submitText());
    act(() => pressEnter());
    await act(async () => {
      release();
    });
    expect(prepareSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('once');
  });

  it('cancels the submit when the session switches during preparation', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    // The incoming draft must have content: an empty one would be rejected
    // by the submit itself, letting a missing identity guard pass unnoticed.
    localStorage.setItem(getSessionDraftKey('session-b'), 'draft b');
    const { onSubmit, switchSession } = await mount({
      prepareSubmit,
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });
    act(() => latest!.setText('draft a'));

    act(() => latest!.submitText());
    switchSession('session-b', '/workspace/b');
    expect(latest!.getText()).toBe('draft b');
    await act(async () => {
      release();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('cancels the submit when the composer unmounts during preparation', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('draft'));

    act(() => latest!.submitText());
    act(() => root?.unmount());
    root = null;
    await act(async () => {
      release();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('never executes an empty desktop slash suggestion', async () => {
    const { onSubmit } = await mount({
      followupState: {
        isVisible: true,
        shownAt: 0,
        suggestion: '/clear',
      },
    });

    act(() => latest!.submitText());

    act(() => pressEnter());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.getText()).toBe('');
  });

  it('sends only the dictated prefix after preparation', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { onSubmit } = await mount({
      prepareSubmit: async () => {
        await gate;
        latest!.insertText('dictated');
      },
      followupState: {
        isVisible: true,
        shownAt: 0,
        suggestion: 'dictated prompt',
      },
    });

    act(() => pressEnter());
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      release();
    });
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('dictated');
  });

  it('cancels the submit when the workspace switches without a session', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    // Both drafts are session-less: only the workspace-derived identity
    // fields change, so a sessionId-only guard would let this submit through.
    localStorage.setItem(getPendingTaskDraftKey('/workspace/b'), 'draft b');
    const { onSubmit, switchSession } = await mount({
      prepareSubmit,
      atWorkspaceCwd: '/workspace/a',
    });
    act(() => latest!.setText('draft a'));

    act(() => latest!.submitText());
    switchSession(undefined, '/workspace/b');
    expect(latest!.getText()).toBe('draft b');
    await act(async () => {
      release();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('cancels an Enter submit when the session switches during preparation', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    localStorage.setItem(getSessionDraftKey('session-b'), 'draft b');
    const { onSubmit, switchSession } = await mount({
      prepareSubmit,
      sessionId: 'session-a',
      atWorkspaceCwd: '/workspace/a',
    });
    act(() => latest!.setText('draft a'));

    act(() => pressEnter());
    switchSession('session-b', '/workspace/b');
    expect(latest!.getText()).toBe('draft b');
    await act(async () => {
      release();
    });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not submit or throw when an Enter submit unmounts during preparation', async () => {
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('draft'));

    // After unmount the view ref is null: without the Enter-path guards the
    // continuation throws on the dead view instead of submitting, so the
    // witness is "no unhandled rejection", not just "no submit".
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      act(() => pressEnter());
      act(() => root?.unmount());
      root = null;
      await act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('keeps submits synchronous and never preparing without a finalizer', async () => {
    const { onSubmit } = await mount();
    act(() => latest!.setText('typed'));

    act(() => latest!.submitText());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('typed');
    expect(latest!.submitPreparing).toBe(false);
  });

  it('refuses a guarded Enter submit before arming the finalizer', async () => {
    const prepareSubmit = vi.fn(async () => {});
    const { onSubmit } = await mount({ prepareSubmit, submitDisabled: true });
    act(() => latest!.setText('typed'));

    act(() => pressEnter());
    expect(prepareSubmit).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(false);
    expect(latest!.getText()).toBe('typed');
  });

  it('refuses a guarded submitText before arming the finalizer', async () => {
    const prepareSubmit = vi.fn(async () => {});
    const { onSubmit } = await mount({ prepareSubmit, submitDisabled: true });
    act(() => latest!.setText('typed'));

    act(() => latest!.submitText());
    expect(prepareSubmit).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(latest!.submitPreparing).toBe(false);
    expect(latest!.getText()).toBe('typed');
  });

  it('drops a programmatic submit landing inside the finalization window', async () => {
    localStorage.setItem(
      getPromptHistoryStorageKey(),
      JSON.stringify(['earlier prompt']),
    );
    const { prepareSubmit, release } = deferredPrepare();
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('typed'));

    act(() => latest!.submitText());
    expect(latest!.submitPreparing).toBe(true);
    // History-search Enter submits programmatically while the flush is in
    // flight; it must be dropped, not race the flush continuation.
    act(() => latest!.searchState.openHistorySearch());
    act(() => latest!.searchState.submitSearchMatch('earlier prompt'));
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => {
      release();
    });
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it('cancels the submit without an unhandled rejection when prepareSubmit rejects', async () => {
    const prepareSubmit = vi.fn(async () => {
      throw new Error('prepare failed');
    });
    const { onSubmit } = await mount({ prepareSubmit });
    act(() => latest!.setText('typed'));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await act(async () => {
        latest!.submitText();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(latest!.submitPreparing).toBe(false);
      expect(latest!.getText()).toBe('typed');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('carries an unsent empty-state draft to an empty target workspace and preserves an occupied target draft', async () => {
    const mounted = await mount({ atWorkspaceCwd: '/work/a' });
    act(() => latest!.setText('carry me'));

    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/b');
    });
    mounted.switchSession(undefined, '/work/b');
    expect(latest!.getText()).toBe('carry me');
    expect(localStorage.getItem(getPendingTaskDraftKey('/work/b'))).toBe(
      'carry me',
    );
    expect(localStorage.getItem(getPendingTaskDraftKey('/work/a'))).toBeNull();

    // Switching into a workspace that already has a draft preserves both.
    localStorage.setItem(getPendingTaskDraftKey('/work/c'), 'draft c');
    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/c');
    });
    mounted.switchSession(undefined, '/work/c');
    expect(latest!.getText()).toBe('draft c');
    expect(localStorage.getItem(getPendingTaskDraftKey('/work/b'))).toBe(
      'carry me',
    );
    expect(localStorage.getItem(getPendingTaskDraftKey('/work/c'))).toBe(
      'draft c',
    );
  });
});
