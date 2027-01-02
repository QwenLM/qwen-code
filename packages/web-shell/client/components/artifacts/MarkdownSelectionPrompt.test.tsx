// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatMarkdownSelectionForComposer,
  MarkdownSelectionMenu,
  MarkdownSelectionPrompt,
  PreviewInsertScope,
} from './MarkdownSelectionPrompt';
import { refreshMarkdownAnnotationsFromStorage } from './markdown-annotations';
import {
  refreshMarkdownSelectionActionsFromStorage,
  setMarkdownSelectionActions,
} from './markdown-selection-actions-store';
import { ArtifactDetail, ArtifactPanel } from './ArtifactPanel';
import { SelectionCopyMenu } from '../messages/SelectionCopyMenu';
import {
  getTranslator,
  I18nProvider,
  WEB_SHELL_LANGUAGES,
  type WebShellLanguage,
} from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';

const mockReadWorkspaceFile = vi.hoisted(() => vi.fn());
const mockStat = vi.hoisted(() => vi.fn());

vi.mock(
  '@qwen-code/web-shell/daemon-react-sdk',
  async (importOriginal: () => Promise<Record<string, unknown>>) => ({
    ...(await importOriginal()),
    useActions: () => ({
      cancelTask: vi.fn(),
      getTasks: vi.fn(),
      getTaskRuntime: vi.fn(),
    }),
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:0',
      token: '',
      capabilities: {
        features: [] as string[],
        workspaceCwd: '/workspace/active',
        workspaces: [
          {
            id: 'ws-active',
            cwd: '/workspace/active',
            primary: true,
            trusted: true,
          },
          {
            id: 'ws-other',
            cwd: '/workspace/other',
            primary: false,
            trusted: true,
          },
        ],
      },
      client: {
        workspaceByCwd: vi.fn(),
        readSessionArtifactContent: vi.fn(),
      },
    }),
    useConnection: () => ({
      sessionId: 'active-session',
      clientId: 'active-viewer',
    }),
    useWorkspaceActions: () => ({
      readWorkspaceFile: mockReadWorkspaceFile,
      readFileBytes: vi.fn(),
      stat: mockStat,
      listDirectory: vi.fn(),
    }),
  }),
);

vi.mock('./useArtifactWorkspaceTarget', () => ({
  useArtifactWorkspaceTarget: (workspaceCwd?: string) => ({
    workspaceId: workspaceCwd === '/workspace/other' ? 'ws-other' : 'ws-active',
    primary: workspaceCwd !== '/workspace/other',
    actions: {
      readWorkspaceFile: mockReadWorkspaceFile,
      readFileBytes: vi.fn(),
      stat: mockStat,
      listDirectory: vi.fn(),
    },
  }),
  resolveArtifactWorkspaceOwner: () => undefined,
}));

const SELECTION_PROMPT_KEYS = [
  'artifact.selectionPromptPlaceholder',
  'artifact.selectionPromptLabel',
  'artifact.selectionMenuLabel',
  'artifact.selectionAddToChat',
  'artifact.selectionAddNote',
  'artifact.selectionAddNoteHint',
  'artifact.selectionNotesCountOne',
  'artifact.selectionNotesShow',
  'artifact.selectionNotesHide',
  'artifact.selectionNotesInsertAll',
  'artifact.selectionNotesClearAll',
  'artifact.selectionNoteOutdated',
  'artifact.selectionNoteOutdatedTitle',
  'artifact.selectionNoteLocate',
  'artifact.selectionNoteInsert',
  'artifact.selectionNoteEdit',
  'artifact.selectionNoteSave',
  'artifact.selectionNoteCancel',
  'artifact.selectionNoteDelete',
  'artifact.selectionActionRemove',
  'artifact.selectionActionRemovePrefix',
  'artifact.selectionActionGoDeeper',
  'artifact.selectionActionGoDeeperPrefix',
  'artifact.selectionActionRephrase',
  'artifact.selectionActionRephrasePrefix',
  'settings.markdownSelectionActions.title',
  'settings.markdownSelectionActions.description',
  'settings.markdownSelectionActions.labelPlaceholder',
  'settings.markdownSelectionActions.prefixPlaceholder',
  'settings.markdownSelectionActions.add',
  'settings.markdownSelectionActions.moveUp',
  'settings.markdownSelectionActions.moveDown',
  'settings.markdownSelectionActions.remove',
  'settings.markdownSelectionActions.reset',
  'settings.markdownSelectionActions.empty',
] as const;

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let portal: HTMLDivElement | undefined;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  container?.remove();
  portal?.remove();
  container = undefined;
  portal = undefined;
  window.getSelection()?.removeAllRanges();
  window.localStorage.clear();
  refreshMarkdownAnnotationsFromStorage();
  refreshMarkdownSelectionActionsFromStorage();
  vi.restoreAllMocks();
});

function createMousePointerEvent(type: string) {
  const event = new MouseEvent(type, { bubbles: true, button: 0 });
  Object.defineProperty(event, 'pointerType', { value: 'mouse' });
  return event;
}

async function selectElementText(element: HTMLElement) {
  const textNode = element.firstChild;
  if (!textNode) {
    throw new Error('Expected element to contain a text node');
  }
  await act(async () => {
    element.dispatchEvent(createMousePointerEvent('pointerdown'));
  });
  const range = document.createRange();
  range.selectNodeContents(textNode);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => {
    element.dispatchEvent(createMousePointerEvent('pointerup'));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('formatMarkdownSelectionForComposer', () => {
  it('formats file path, multiline quoted excerpt, and instruction', () => {
    expect(
      formatMarkdownSelectionForComposer({
        workspacePath: 'docs/architecture.md',
        selection: 'Line one\r\n\r\nLine two',
        instruction: 'Go deeper on this: focus on database failover',
      }),
    ).toBe(
      'From `docs/architecture.md`:\n> Line one\n>\n> Line two\n\nGo deeper on this: focus on database failover\n',
    );
  });

  it('omits the instruction block when empty and safely fences backticks in path', () => {
    expect(
      formatMarkdownSelectionForComposer({
        workspacePath: 'docs/`plan`.md',
        selection: '  Review this section  ',
        instruction: '   ',
      }),
    ).toBe('From ``docs/`plan`.md``:\n> Review this section\n\n');
  });

  it('omits the path header when workspacePath is blank', () => {
    expect(
      formatMarkdownSelectionForComposer({
        workspacePath: '   ',
        selection: 'Quoted excerpt',
        instruction: 'Rephrase this: keep it brief',
      }),
    ).toBe('> Quoted excerpt\n\nRephrase this: keep it brief\n');
  });
});

describe('MarkdownSelectionPrompt in SelectionCopyMenu', () => {
  function mountMenu(
    onInsertContext: (text: string) => void,
    language: WebShellLanguage = 'en',
  ) {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language={language}>
          <WebShellPortalRootContext.Provider value={portal!}>
            <SelectionCopyMenu
              className="markdown-preview"
              content="Database **failover** is handled manually."
              enabled
              renderExtra={(selection, dismiss) => (
                <MarkdownSelectionPrompt
                  workspacePath="docs/architecture.md"
                  selection={selection}
                  onInsertContext={onInsertContext}
                  onDismiss={dismiss}
                />
              )}
            >
              <p>
                Database <strong>failover</strong> is handled manually.
              </p>
            </SelectionCopyMenu>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }

  it('pre-fills quick-action prefix with caret at end and submits formatted prompt into chat', async () => {
    const onInsertContext = vi.fn();
    mountMenu(onInsertContext);

    const strong = container!.querySelector('strong')!;
    await selectElementText(strong);

    const popover = portal!.querySelector('[data-slot="popover-content"]');
    expect(popover).not.toBeNull();
    expect(
      popover!.querySelector('[data-web-shell-markdown-selection-prompt]'),
    ).not.toBeNull();

    const goDeeperButton = [...popover!.querySelectorAll('button')].find(
      (btn) => btn.textContent === 'Go deeper',
    );
    expect(goDeeperButton).toBeDefined();

    await act(async () => {
      goDeeperButton!.dispatchEvent(createMousePointerEvent('pointerdown'));
      goDeeperButton!.click();
      goDeeperButton!.dispatchEvent(createMousePointerEvent('pointerup'));
    });

    const input = popover!.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('Go deeper on this: ');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe('Go deeper on this: '.length);
    expect(input.selectionEnd).toBe('Go deeper on this: '.length);

    // Clearing document selection while focus is inside the popover input must not dismiss it.
    act(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(
      portal!.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();

    // Scrolling inside the input must not dismiss the popover.
    act(() => {
      input.dispatchEvent(new Event('scroll'));
    });
    expect(
      portal!.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();

    await act(async () => {
      setInputValue(input, 'Go deeper on this: focus on database failover');
    });

    const form = popover!.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });

    expect(onInsertContext).toHaveBeenCalledTimes(1);
    expect(onInsertContext).toHaveBeenCalledWith(
      'From `docs/architecture.md`:\n> **failover**\n\nGo deeper on this: focus on database failover\n',
    );
    expect(portal!.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  it('keeps the popover open when clicking directly into the input before focus settles', async () => {
    const onInsertContext = vi.fn();
    mountMenu(onInsertContext);

    const strong = container!.querySelector('strong')!;
    await selectElementText(strong);

    const input = portal!.querySelector('input') as HTMLInputElement;
    const pointerDown = createMousePointerEvent('pointerdown');
    await act(async () => {
      input.dispatchEvent(pointerDown);
      // Simulate selectionchange firing on mousedown before activeElement updates.
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(pointerDown.defaultPrevented).toBe(false);
    expect(
      portal!.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();

    await act(async () => {
      input.focus();
      input.dispatchEvent(createMousePointerEvent('pointerup'));
    });
    expect(
      portal!.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();

    // Scrolling outside the popover still dismisses it.
    act(() => {
      document.dispatchEvent(new Event('scroll'));
    });
    expect(portal!.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  it('inserts quoted excerpt without instruction when submitted empty', async () => {
    const onInsertContext = vi.fn();
    mountMenu(onInsertContext);

    await selectElementText(container!.querySelector('strong')!);
    const submitButton = portal!.querySelector(
      'button[type="submit"]',
    ) as HTMLButtonElement;
    await act(async () => {
      submitButton.click();
    });

    expect(onInsertContext).toHaveBeenCalledWith(
      'From `docs/architecture.md`:\n> **failover**\n\n',
    );
    expect(portal!.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  it('prevents Enter submission while IME composition is active', async () => {
    const onInsertContext = vi.fn();
    mountMenu(onInsertContext);

    await selectElementText(container!.querySelector('strong')!);
    const input = portal!.querySelector('input') as HTMLInputElement;
    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enterEvent, 'isComposing', { value: true });
    act(() => {
      input.dispatchEvent(enterEvent);
    });

    expect(enterEvent.defaultPrevented).toBe(true);
    expect(onInsertContext).not.toHaveBeenCalled();
  });
});

describe('ArtifactPanel Markdown selection prompt integration', () => {
  it('wires selection prompt for matching workspace Markdown tabs and omits it for foreign workspaces', async () => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);

    mockStat.mockResolvedValue({ type: 'file', sizeBytes: 64 });
    mockReadWorkspaceFile.mockResolvedValue({
      content: 'First **critical** step in the plan.',
      truncated: false,
    });

    const onInsertPreviewContext = vi.fn();
    const renderFileTab = async (
      tabWorkspaceCwd: string,
      workspaceId: string,
    ) => {
      await act(async () => {
        root!.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal!}>
              <ArtifactPanel
                artifacts={[]}
                tabs={[
                  {
                    id: `file:plan.md:${workspaceId}`,
                    kind: 'file',
                    title: 'plan.md',
                    workspacePath: 'docs/plan.md',
                    workspaceCwd: tabWorkspaceCwd,
                    workspaceId,
                  },
                ]}
                activeTabId={`file:plan.md:${workspaceId}`}
                reviewChanges={[]}
                workspaceCwd="/workspace/active"
                onSelectTab={vi.fn()}
                onCloseTab={vi.fn()}
                onOpenFilePreview={vi.fn()}
                onInsertPreviewContext={onInsertPreviewContext}
                onClose={vi.fn()}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
      await vi.waitFor(() => {
        expect(container!.querySelector('strong')?.textContent).toBe(
          'critical',
        );
      });
    };

    await renderFileTab('/workspace/active', 'ws-active');
    await selectElementText(container!.querySelector('strong')!);
    expect(
      portal!.querySelector('[data-web-shell-markdown-selection-prompt]'),
    ).not.toBeNull();

    const removeBtn = [...portal!.querySelectorAll('button')].find(
      (btn) => btn.textContent === 'Remove this',
    )!;
    await act(async () => {
      removeBtn.click();
    });
    await act(async () => {
      portal!
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onInsertPreviewContext).toHaveBeenCalledWith(
      'From `docs/plan.md`:\n> **critical**\n\nRemove this:\n',
    );

    // Foreign workspace tab still allows copying, but must not inject into active workspace composer.
    await renderFileTab('/workspace/other', 'ws-other');
    await selectElementText(container!.querySelector('strong')!);
    expect(
      portal!.querySelector('[data-slot="popover-content"]'),
    ).not.toBeNull();
    expect(
      portal!.querySelector('[data-web-shell-markdown-selection-prompt]'),
    ).toBeNull();
  });

  it('wires selection prompt for Markdown artifacts in ArtifactDetail', async () => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);

    mockStat.mockResolvedValue({ type: 'file', sizeBytes: 64 });
    mockReadWorkspaceFile.mockResolvedValue({
      content: 'Database **failover** strategy.',
      truncated: false,
    });
    const onInsertContext = vi.fn();
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal!}>
            <ArtifactDetail
              artifact={{
                id: 'art-1',
                kind: 'document',
                storage: 'workspace',
                title: 'architecture.md',
                workspacePath: 'docs/architecture.md',
                mimeType: 'text/markdown',
                status: 'available',
              }}
              workspaceActions={{
                readWorkspaceFile: mockReadWorkspaceFile,
                readFileBytes: vi.fn(),
                stat: mockStat,
                listDirectory: vi.fn(),
              }}
              previewContent="Database **failover** strategy."
              onInsertContext={onInsertContext}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(container!.querySelector('strong')?.textContent).toBe('failover');
    });
    await selectElementText(container!.querySelector('strong')!);
    const rephraseBtn = [...portal!.querySelectorAll('button')].find(
      (btn) => btn.textContent === 'Rephrase',
    )!;
    await act(async () => {
      rephraseBtn.click();
    });
    await act(async () => {
      portal!
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onInsertContext).toHaveBeenCalledWith(
      'From `docs/architecture.md`:\n> **failover**\n\nRephrase this:\n',
    );
  });

  it('saves multiple inline notes, marks edited passages outdated, edits notes, and batch-inserts into chat', async () => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);

    const onInsertContext = vi.fn();
    const renderDoc = async (docContent: string) => {
      await act(async () => {
        root!.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal!}>
              <PreviewInsertScope
                workspaceCwd="/workspace/active"
                onInsertContext={onInsertContext}
              >
                <MarkdownSelectionMenu
                  className="markdown-wrap"
                  content={docContent}
                  workspacePath="docs/plan.md"
                >
                  <p data-testid="p1">{docContent.split('\n')[0]}</p>
                  <p data-testid="p2">{docContent.split('\n')[1]}</p>
                </MarkdownSelectionMenu>
              </PreviewInsertScope>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
    };

    await renderDoc('Alpha failover section\nBeta retry policy');

    // No notes bar before any note is saved.
    expect(
      container.querySelector('[data-web-shell-markdown-notes]'),
    ).toBeNull();

    // Save note 1 on paragraph 1.
    await selectElementText(container.querySelector('[data-testid="p1"]')!);
    const popover = portal.querySelector('[data-slot="popover-content"]')!;
    expect(popover.getAttribute('aria-label')).toBe('Selection actions');

    const saveBtn1 = portal.querySelector(
      'button[aria-label="Save note"]',
    ) as HTMLButtonElement;
    expect(saveBtn1.disabled).toBe(true);

    const input1 = portal.querySelector('input') as HTMLInputElement;
    await act(async () => {
      setInputValue(input1, 'Add active-active details');
    });
    expect(saveBtn1.disabled).toBe(false);
    await act(async () => {
      saveBtn1.click();
    });

    // Popover closes, notes bar renders with 1 note, and composer was NOT called yet.
    expect(portal.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(onInsertContext).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-web-shell-markdown-notes]')?.textContent,
    ).toContain('1 note');

    // Save note 2 on paragraph 2.
    await selectElementText(container.querySelector('[data-testid="p2"]')!);
    const input2 = portal.querySelector('input') as HTMLInputElement;
    await act(async () => {
      setInputValue(input2, 'Limit retries to 3');
    });
    const saveBtn2 = portal.querySelector(
      'button[aria-label="Save note"]',
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn2.click();
    });

    expect(
      container.querySelector('[data-web-shell-markdown-notes]')?.textContent,
    ).toContain('2 notes');

    // Edit note 1 inline.
    const editButtons = [
      ...container.querySelectorAll('button[aria-label="Edit note"]'),
    ] as HTMLButtonElement[];
    await act(async () => {
      editButtons[0]!.click();
    });
    const editInput = container.querySelector(
      '[data-web-shell-markdown-notes] input',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(editInput, 'Add multi-region failover details');
    });
    await act(async () => {
      container!
        .querySelector('[data-web-shell-markdown-notes] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(
      container.querySelector('[data-web-shell-markdown-notes]')?.textContent,
    ).toContain('Add multi-region failover details');

    // Simulate the agent rewriting paragraph 1 while paragraph 2 stays intact.
    await renderDoc('Completely rewritten section\nBeta retry policy');
    expect(
      container.querySelector('[data-web-shell-markdown-notes]')?.textContent,
    ).toContain('Outdated');
    // Only the still-anchored note 2 keeps a Locate button.
    expect(
      container.querySelectorAll('button[aria-label="Jump to passage"]'),
    ).toHaveLength(1);

    // Batch-insert all notes into the chat composer and clear the tray.
    const insertAllBtn = [
      ...container.querySelectorAll('[data-web-shell-markdown-notes] button'),
    ].find((btn) =>
      btn.textContent?.includes('Insert all into chat'),
    ) as HTMLButtonElement;
    await act(async () => {
      insertAllBtn.click();
    });

    expect(onInsertContext).toHaveBeenCalledWith(
      'From `docs/plan.md`:\n\n1.\n> Alpha failover section\n\nAdd multi-region failover details\n\n2.\n> Beta retry policy\n\nLimit retries to 3\n',
    );
    expect(
      container.querySelector('[data-web-shell-markdown-notes]'),
    ).toBeNull();
  });

  it('uses customized quick-action templates from the Web Shell store', async () => {
    setMarkdownSelectionActions([
      { id: 'simplify', label: 'Simplify', prefix: 'Simplify this: ' },
      { id: 'examples', label: 'Add example', prefix: 'Add an example for: ' },
    ]);

    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);

    const onInsertContext = vi.fn();
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal!}>
            <MarkdownSelectionMenu
              className="markdown-wrap"
              content="Custom templates work."
              workspacePath="docs/readme.md"
              onInsertContext={onInsertContext}
            >
              <p>Custom templates work.</p>
            </MarkdownSelectionMenu>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    await selectElementText(container.querySelector('p')!);
    const buttons = [...portal.querySelectorAll('button')].map(
      (btn) => btn.textContent,
    );
    expect(buttons).toContain('Simplify');
    expect(buttons).toContain('Add example');
    expect(buttons).not.toContain('Remove this');

    const simplifyBtn = [...portal.querySelectorAll('button')].find(
      (btn) => btn.textContent === 'Simplify',
    )!;
    await act(async () => {
      simplifyBtn.click();
    });
    expect((portal.querySelector('input') as HTMLInputElement).value).toBe(
      'Simplify this: ',
    );
  });
});

describe('Markdown selection prompt i18n parity', () => {
  it('translates all selection prompt keys across all shipped Web Shell locales', () => {
    const en = getTranslator('en');
    for (const language of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(language);
      for (const key of SELECTION_PROMPT_KEYS) {
        const value = t(key);
        expect(value, `${language}:${key}`).not.toBe(key);
        expect(value.trim().length, `${language}:${key}`).toBeGreaterThan(0);
        if (language !== 'en') {
          expect(value, `${language}:${key} fell back to EN`).not.toBe(en(key));
        }
        if (language === 'zh-TW') {
          expect(value, `zh-TW:${key}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
      const plural = t('artifact.selectionNotesCount', { count: 3 });
      expect(plural, `${language}:selectionNotesCount`).toContain('3');
      if (language !== 'en') {
        expect(plural).not.toBe(
          en('artifact.selectionNotesCount', { count: 3 }),
        );
      }
      if (language === 'zh-TW') {
        expect(plural).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
      }
    }
  });
});
