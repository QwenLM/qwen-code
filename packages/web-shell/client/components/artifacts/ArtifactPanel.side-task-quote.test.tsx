/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import { MAX_QUOTED_PROMPT_LENGTH } from '../../utils/reply-quote';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { AssistantMessage } from '../messages/AssistantMessage';
import {
  SideTaskQuoteSelectionContext,
  type SideTaskQuoteSelectionContextValue,
} from '../reply-quote-bridge';
import { ArtifactPanel, type ArtifactPanelTab } from './ArtifactPanel';
import { useSideTaskQuoteSelectionCache } from './use-side-task-quote-selection-cache';

const quoteAnswers = vi.hoisted(() => ({
  first: 'First\r\n/review',
  second: 'Second',
}));
const quotePaneConfig = vi.hoisted(() => ({
  hideSecond: false,
}));
const connection = vi.hoisted(() => ({
  sessionId: 'child',
  workspaceCwd: '/work',
  status: 'connected',
  displayName: 'Build',
  loadingTranscript: false,
  catchingUp: false,
}));
const observeQuote = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
  useConnection: () => connection,
  useWorkspace: () => ({}),
  useActions: () => ({}),
  useWorkspaceActions: () => ({}),
  useTranscriptBlocks: () => [],
  useTranscriptHistory: () => ({}),
}));
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => ({}),
}));
vi.mock('../ChatPane', async () => {
  const { AssistantMessage: MockAssistantMessage } = await import(
    '../messages/AssistantMessage'
  );
  const { SideTaskQuoteContext } = await import('../reply-quote-bridge');
  return {
    ChatPane: () => (
      <>
        <SideTaskQuoteContext.Consumer>
          {(quote) => {
            observeQuote(quote);
            return null;
          }}
        </SideTaskQuoteContext.Consumer>
        <MockAssistantMessage
          messageId="first"
          content={quoteAnswers.first}
          showFooterActions
        />
        {!quotePaneConfig.hideSecond && (
          <MockAssistantMessage
            messageId="second"
            content={quoteAnswers.second}
            showFooterActions
          />
        )}
        <MockAssistantMessage
          messageId="streaming"
          content="Streaming"
          isStreaming
          showFooterActions
        />
        <MockAssistantMessage
          messageId="blank"
          content={' \u200b'}
          showFooterActions
        />
        <MockAssistantMessage messageId="intermediate" content="Intermediate" />
      </>
    ),
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  cleanupReact();
  document
    .querySelectorAll('[data-test-shadow-host]')
    .forEach((element) => element.remove());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

beforeEach(() => {
  quoteAnswers.first = 'First\r\n/review';
  quoteAnswers.second = 'Second';
  quotePaneConfig.hideSecond = false;
  connection.sessionId = 'child';
  connection.workspaceCwd = '/work';
  connection.status = 'connected';
});

const BLOCKED_MESSAGE =
  "Quoting isn't available right now. Clear command or shell drafts in the main chat and try again.";
const TOO_LONG_MESSAGE =
  'The selected quotes are too long to add to the current draft. Remove some quotes or shorten the draft.';

function createComposerTarget(scope = 'parent') {
  const editor = {
    getText: vi.fn(() => 'draft'),
    insertText: vi.fn(),
    focus: vi.fn(),
    addTags: vi.fn(),
    isShellMode: vi.fn(() => false),
  };
  const isCurrent = vi.fn(() => true);
  const target = {
    scope,
    editor: { current: editor as typeof editor | null },
    isCurrent,
    enabled: true,
    reveal: vi.fn(),
  };
  return { editor, isCurrent, target };
}

function sideTaskTab(
  overrides: Partial<Extract<ArtifactPanelTab, { kind: 'side_task' }>> = {},
): ArtifactPanelTab {
  return {
    kind: 'side_task',
    id: 'task',
    sessionId: 'child',
    parentSessionId: 'parent',
    workspaceCwd: '/work',
    title: 'Old title',
    ...overrides,
  };
}

const pendingTab: ArtifactPanelTab = {
  id: 'pending-tab',
  kind: 'pending',
  title: 'Pending',
  targetKind: 'review',
  sourceSessionId: 'parent',
};

function SideTaskQuotePanelHost({
  open = true,
  ...props
}: ComponentProps<typeof ArtifactPanel> & { open?: boolean }) {
  const { initialSelectedQuotes, onSelectedQuotesChange } =
    useSideTaskQuoteSelectionCache(
      props.tabs,
      props.activeTabId,
      props.currentSessionId,
      props.workspaceCwd,
    );
  if (!open) return null;
  return (
    <ArtifactPanel
      {...props}
      initialSideTaskSelectedQuotes={initialSelectedQuotes}
      onSideTaskSelectedQuotesChange={onSelectedQuotesChange}
    />
  );
}

function setup(options: { shadowRoot?: boolean } = {}) {
  const { editor, isCurrent, target } = createComposerTarget();
  const panel = (
    parent = 'parent',
    cwd = '/work',
    split = false,
    panelOptions: {
      tabId?: string;
      tabs?: ArtifactPanelTab[];
      activeTabId?: string;
      tableComposer?: typeof target | null;
      open?: boolean;
      currentSessionId?: string;
    } = {},
  ) => {
    const tabId = panelOptions.tabId ?? 'task';
    const tabs = panelOptions.tabs ?? [
      sideTaskTab({ id: tabId, parentSessionId: parent }),
    ];
    return (
      <I18nProvider language="en">
        <SideTaskQuotePanelHost
          artifacts={[]}
          tabs={tabs}
          currentSessionId={panelOptions.currentSessionId ?? parent}
          workspaceCwd={cwd}
          activeTabId={panelOptions.activeTabId ?? tabId}
          tableComposer={
            split || panelOptions.tableComposer === null
              ? undefined
              : (panelOptions.tableComposer ?? target)
          }
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
          open={panelOptions.open ?? true}
        />
      </I18nProvider>
    );
  };
  let container: HTMLElement;
  if (options.shadowRoot) {
    const host = document.createElement('div');
    host.dataset.testShadowHost = '';
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowContainer = document.createElement('div');
    shadow.appendChild(shadowContainer);
    container = mountReact(panel(), { container: shadowContainer });
  } else {
    container = mountReact(panel());
  }
  const buttons = () =>
    container.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-message-footer] button[aria-label="Quote to main chat"]',
    );
  const selectButtons = () =>
    container.querySelectorAll<HTMLButtonElement>(
      'button[data-side-task-quote-select]',
    );
  const appendButton = () =>
    container.querySelector<HTMLButtonElement>(
      'button[data-side-task-quote-append]',
    );
  const selectionBar = () =>
    container.querySelector('[data-side-task-quote-selection]');
  const notice = () =>
    container.querySelector<HTMLElement>('[data-batch-quote-notice]');
  expect(buttons()).toHaveLength(2);
  return {
    editor,
    isCurrent,
    target,
    panel,
    container,
    buttons,
    selectButtons,
    appendButton,
    selectionBar,
    notice,
  };
}

it.each(['/review', '  /compact', '!ls', '　！pwd'])(
  'leaves pending %s untouched',
  (draft) => {
    const { editor, target, buttons, container } = setup();
    editor.getText.mockReturnValue(draft);
    act(() => buttons()[0]!.click());
    expect(editor.insertText).not.toHaveBeenCalled();
    expect(target.reveal).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      BLOCKED_MESSAGE,
    );
    act(() => {
      buttons()[0]!.dispatchEvent(
        new Event('pointerdown', { bubbles: true, composed: true }),
      );
    });
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    act(() => {
      buttons()[0]!.focus();
      buttons()[0]!.blur();
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  },
);

it('clears blocked feedback on pointer down outside the action', () => {
  const { editor, buttons, container } = setup();
  editor.getText.mockReturnValue('/review');
  act(() => buttons()[0]!.click());
  expect(container.querySelector('[role="status"]')).not.toBeNull();
  act(() => {
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  });
  expect(container.querySelector('[role="status"]')).toBeNull();
});

it('clears blocked feedback when context becomes unavailable and stays clear', () => {
  const { editor, buttons, container, panel } = setup();
  const original = { ...connection };
  try {
    editor.getText.mockReturnValue('/review');
    act(() => buttons()[0]!.click());
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    connection.status = 'connecting';
    rerenderReact(container, panel());
    expect(container.querySelector('[role="status"]')).toBeNull();
    connection.status = original.status;
    rerenderReact(container, panel());
    expect(buttons()).toHaveLength(2);
    expect(container.querySelector('[role="status"]')).toBeNull();
  } finally {
    Object.assign(connection, original);
  }
});

it('keeps the same quote callback across transcript renders', () => {
  const { container, panel } = setup();
  const quote = observeQuote.mock.lastCall![0];
  observeQuote.mockClear();
  rerenderReact(container, panel());
  expect(observeQuote.mock.lastCall![0]).toBe(quote);
});

it.each(['current', 'replaced', 'stale'])(
  'guards deferred focus for a %s editor',
  (state) => {
    vi.useFakeTimers();
    const { editor, target, buttons, isCurrent } = setup();
    act(() => buttons()[0]!.click());
    const replacement = { ...editor, focus: vi.fn() };
    if (state === 'replaced') target.editor.current = replacement;
    if (state === 'stale') isCurrent.mockReturnValue(false);
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(editor.focus).toHaveBeenCalledTimes(state === 'current' ? 1 : 0);
    expect(replacement.focus).not.toHaveBeenCalled();
  },
);

it('rejects unavailable, shell and disabled editors', () => {
  const { editor, target, buttons, selectButtons, container, panel } = setup();
  target.editor.current = null;
  act(() => buttons()[0]!.click());
  expect(container.querySelector('[role="status"]')).toBeNull();
  target.editor.current = editor;
  editor.isShellMode.mockReturnValueOnce(true);
  act(() => buttons()[0]!.click());
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    BLOCKED_MESSAGE,
  );
  target.enabled = false;
  act(() => buttons()[0]!.click());
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(target.reveal).not.toHaveBeenCalled();
  rerenderReact(container, panel());
  expect(buttons()).toHaveLength(0);
  expect(selectButtons()).toHaveLength(0);
});

it('hides quotes when the parent owner guard or editor becomes unavailable', () => {
  const {
    editor,
    target,
    container,
    panel,
    buttons,
    selectButtons,
    isCurrent,
  } = setup();
  isCurrent.mockReturnValue(false);
  rerenderReact(container, panel());
  expect(buttons()).toHaveLength(0);
  expect(selectButtons()).toHaveLength(0);
  isCurrent.mockReturnValue(true);
  target.editor.current = null;
  rerenderReact(container, panel());
  expect(buttons()).toHaveLength(0);
  expect(selectButtons()).toHaveLength(0);
  target.editor.current = editor;
});

it('only appends the clicked completed answer to its current parent', () => {
  const {
    editor,
    target,
    buttons,
    selectButtons,
    container,
    panel,
    isCurrent,
  } = setup();
  act(() => buttons()[0]!.click());
  expect(editor.insertText).toHaveBeenCalledWith(
    '\n\n> Side task: Build\n> First\n> /review\n\n',
    { position: 'end', suppressSessionSuggestion: true },
  );
  expect(target.reveal).toHaveBeenCalledOnce();
  isCurrent.mockReturnValue(false);
  act(() => buttons()[1]!.click());
  expect(editor.insertText).toHaveBeenCalledOnce();
  isCurrent.mockReturnValue(true);
  for (const view of [
    panel('other', '/work', false, {
      tabs: [sideTaskTab({ parentSessionId: 'parent' })],
    }),
    panel('parent', '/elsewhere'),
    panel('parent', '/work', true),
  ]) {
    rerenderReact(container, view);
    expect(buttons()).toHaveLength(0);
    expect(selectButtons()).toHaveLength(0);
  }
});

it.each([
  { sessionId: 'different' },
  { status: 'connecting' },
  { workspaceCwd: '/elsewhere' },
  { loadingTranscript: true },
  { catchingUp: true },
])('hides quotes when the child is not ready: %o', (change) => {
  const { container, panel, buttons, selectButtons } = setup();
  const original = { ...connection };
  try {
    Object.assign(connection, change);
    rerenderReact(container, panel());
    expect(buttons()).toHaveLength(0);
    expect(selectButtons()).toHaveLength(0);
  } finally {
    Object.assign(connection, original);
  }
});

it('selects answers in interaction order and appends them once', () => {
  const { editor, container, selectButtons, appendButton, selectionBar } =
    setup();
  act(() => selectButtons()[1]!.click());
  act(() => selectButtons()[0]!.click());
  expect(
    container.querySelector('[data-side-task-quote-order]')?.textContent,
  ).toContain('1. Second');
  expect(
    container.querySelector('[data-side-task-quote-order]')?.textContent,
  ).toContain('2. First');
  expect(editor.insertText).not.toHaveBeenCalled();

  act(() => appendButton()?.click());
  expect(editor.insertText).toHaveBeenCalledOnce();
  expect(editor.insertText).toHaveBeenCalledWith(
    '\n\n> Side task: Build\n> Second\n\n> Side task: Build\n> First\n> /review\n\n',
    { position: 'end', suppressSessionSuggestion: true },
  );
  expect(selectionBar()).toBeNull();
});

it('toggles a selected answer off and clears the selection', () => {
  const { selectButtons, selectionBar, container } = setup();
  act(() => selectButtons()[0]!.click());
  expect(selectionBar()).not.toBeNull();
  act(() => selectButtons()[0]!.click());
  expect(selectionBar()).toBeNull();

  act(() => {
    selectButtons()[0]!.click();
    selectButtons()[1]!.click();
  });
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Clear selection"]')
      ?.click(),
  );
  expect(selectionBar()).toBeNull();
});

it('shows a distinct refusal notice for command and oversized batches', () => {
  const { editor, selectButtons, appendButton, selectionBar, notice } = setup();
  editor.getText.mockReturnValue('/review');
  act(() => selectButtons()[0]!.click());
  act(() => selectButtons()[1]!.click());
  act(() => appendButton()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(notice()?.textContent).toBe(BLOCKED_MESSAGE);
  expect(selectionBar()).not.toBeNull();

  editor.getText.mockReturnValue('x'.repeat(MAX_QUOTED_PROMPT_LENGTH));
  act(() => appendButton()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(notice()?.textContent).toBe(TOO_LONG_MESSAGE);
  expect(selectionBar()).not.toBeNull();

  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
  });
  expect(notice()).toBeNull();
  expect(selectionBar()).not.toBeNull();

  act(() => appendButton()?.click());
  expect(notice()?.textContent).toBe(TOO_LONG_MESSAGE);
  act(() => {
    document.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(notice()).toBeNull();
  expect(selectionBar()).not.toBeNull();

  act(() => appendButton()?.click());
  expect(notice()?.textContent).toBe(TOO_LONG_MESSAGE);
  act(() => selectButtons()[1]!.click());
  expect(notice()).toBeNull();
  expect(selectionBar()).not.toBeNull();
});

it('keeps a batch selection when the expanded prompt is oversized', () => {
  const { editor, selectButtons, appendButton, selectionBar } = setup();
  editor.getText.mockReturnValue('x'.repeat(MAX_QUOTED_PROMPT_LENGTH));
  act(() => selectButtons()[0]!.click());
  act(() => selectButtons()[1]!.click());
  act(() => appendButton()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(selectionBar()).not.toBeNull();
});

it('removes a selected answer and clears selections when the task changes', () => {
  const { container, selectButtons, panel, selectionBar } = setup();
  act(() => selectButtons()[0]!.click());
  act(() => selectButtons()[1]!.click());
  const remove = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Remove from batch quote 1"]',
  );
  expect(remove).not.toBeNull();
  act(() => remove!.click());
  expect(
    container.querySelector('[data-side-task-quote-order]')?.textContent,
  ).toContain('1. Second');
  expect(
    container.querySelector('[data-side-task-quote-order]')?.textContent,
  ).not.toContain('First');

  rerenderReact(
    container,
    panel('parent', '/work', false, { tabId: 'other-task' }),
  );
  expect(selectionBar()).toBeNull();
});

it('clears a batch selection on parent, workspace, and scope changes and on return', () => {
  const { container, panel, selectButtons, selectionBar, editor } = setup();
  const selectTwo = () => {
    act(() => {
      selectButtons()[0]!.click();
      selectButtons()[1]!.click();
    });
  };
  selectTwo();
  expect(selectionBar()).not.toBeNull();
  const other = createComposerTarget('other');
  rerenderReact(
    container,
    panel('other', '/work', false, { tableComposer: other.target }),
  );
  expect(selectionBar()).toBeNull();
  expect(selectButtons()).toHaveLength(2);
  rerenderReact(container, panel('parent', '/work', false));
  expect(selectionBar()).toBeNull();
  expect(editor.insertText).not.toHaveBeenCalled();

  selectTwo();
  expect(selectionBar()).not.toBeNull();
  rerenderReact(container, panel('parent', '/elsewhere'));
  expect(selectionBar()).toBeNull();
  rerenderReact(container, panel('parent', '/work'));
  expect(selectionBar()).toBeNull();

  selectTwo();
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs: [sideTaskTab({ sessionId: 'child-2' })],
    }),
  );
  expect(selectionBar()).toBeNull();
});

it('clears selection when currentSessionId changes while tab identity stays fixed', () => {
  const { container, panel, selectButtons, selectionBar } = setup();
  act(() => selectButtons()[0]!.click());
  expect(selectionBar()).not.toBeNull();
  rerenderReact(
    container,
    panel('parent', '/work', false, { currentSessionId: 'other-parent' }),
  );
  expect(selectionBar()).toBeNull();
});

it('clears cached selection when currentSessionId changes while the side-task tab is inactive', () => {
  const { container, panel, selectButtons, selectionBar } = setup();
  act(() => selectButtons()[0]!.click());
  expect(selectionBar()).not.toBeNull();
  const tabs = [sideTaskTab(), pendingTab];
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs,
      activeTabId: 'pending-tab',
    }),
  );
  expect(selectionBar()).toBeNull();
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs,
      activeTabId: 'pending-tab',
      currentSessionId: 'other-parent',
    }),
  );
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs,
      activeTabId: 'task',
      currentSessionId: 'other-parent',
    }),
  );
  expect(selectionBar()).toBeNull();
});

it('keeps a batch selection when the parent composer is temporarily withheld', () => {
  const {
    editor,
    container,
    panel,
    selectButtons,
    appendButton,
    selectionBar,
  } = setup();
  act(() => {
    selectButtons()[0]!.click();
    selectButtons()[1]!.click();
  });
  rerenderReact(container, panel('parent', '/work', true));
  expect(selectionBar()).not.toBeNull();
  expect(selectButtons()).toHaveLength(2);
  expect(appendButton()?.disabled).toBe(true);
  rerenderReact(container, panel());
  expect(selectionBar()).not.toBeNull();
  expect(appendButton()?.disabled).toBe(false);
  act(() => appendButton()?.click());
  expect(editor.insertText).toHaveBeenCalledOnce();
});

it('keeps batch selection across a right-panel tab switch', () => {
  const {
    editor,
    container,
    panel,
    selectButtons,
    appendButton,
    selectionBar,
  } = setup();
  act(() => {
    selectButtons()[1]!.click();
    selectButtons()[0]!.click();
  });
  const sideTab: ArtifactPanelTab = {
    id: 'task',
    kind: 'side_task',
    sessionId: 'child',
    parentSessionId: 'parent',
    workspaceCwd: '/work',
    title: 'Old title',
  };
  const pendingTab: ArtifactPanelTab = {
    id: 'pending-tab',
    kind: 'pending',
    title: 'Pending',
    targetKind: 'review',
    sourceSessionId: 'parent',
  };
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs: [sideTab, pendingTab],
      activeTabId: 'pending-tab',
    }),
  );
  expect(selectionBar()).toBeNull();
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs: [sideTab, pendingTab],
      activeTabId: 'task',
    }),
  );
  expect(selectionBar()).not.toBeNull();
  expect(
    container.querySelector('[data-side-task-quote-order]')?.textContent,
  ).toContain('1. Second');
  act(() => appendButton()?.click());
  expect(editor.insertText).toHaveBeenCalledOnce();
});

it('clears the selection when switching between side-task tabs and back', () => {
  const { container, panel, selectButtons, selectionBar } = setup();
  act(() => selectButtons()[0]!.click());
  expect(selectionBar()).not.toBeNull();
  const tabs = [
    sideTaskTab({ id: 'task', title: 'A' }),
    sideTaskTab({ id: 'other-side', sessionId: 'child-2', title: 'B' }),
  ];
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs,
      activeTabId: 'other-side',
    }),
  );
  expect(selectionBar()).toBeNull();
  rerenderReact(
    container,
    panel('parent', '/work', false, { tabs, activeTabId: 'task' }),
  );
  expect(selectionBar()).toBeNull();
});

it('does not restore selection into another child session on the same tab id', () => {
  const { container, panel, selectButtons, selectionBar } = setup();
  act(() => selectButtons()[0]!.click());
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs: [sideTaskTab({ sessionId: 'child-a' }), pendingTab],
      activeTabId: 'pending-tab',
    }),
  );
  expect(selectionBar()).toBeNull();
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs: [sideTaskTab({ sessionId: 'child-b' }), pendingTab],
      activeTabId: 'task',
    }),
  );
  expect(selectionBar()).toBeNull();
});

it('evicts cached selection when its side-task tab is closed and recreated', () => {
  const { container, panel, selectButtons, selectionBar } = setup();
  act(() => selectButtons()[0]!.click());
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs: [pendingTab],
      activeTabId: 'pending-tab',
    }),
  );
  expect(selectionBar()).toBeNull();
  rerenderReact(
    container,
    panel('parent', '/work', false, {
      tabs: [sideTaskTab()],
      activeTabId: 'task',
    }),
  );
  expect(selectionBar()).toBeNull();
});

it('keeps cached selection across right-panel close and reopen', () => {
  const {
    container,
    panel,
    selectButtons,
    appendButton,
    selectionBar,
    editor,
  } = setup();
  act(() => {
    selectButtons()[1]!.click();
    selectButtons()[0]!.click();
  });
  rerenderReact(container, panel('parent', '/work', false, { open: false }));
  expect(selectionBar()).toBeNull();
  rerenderReact(container, panel('parent', '/work', false, { open: true }));
  expect(selectionBar()).not.toBeNull();
  expect(
    container.querySelector('[data-side-task-quote-order]')?.textContent,
  ).toContain('1. Second');
  act(() => appendButton()?.click());
  expect(editor.insertText).toHaveBeenCalledOnce();
});

it('evicts the cached selection after append, remove-last, and clear', () => {
  const { container, panel, selectButtons, appendButton, selectionBar } =
    setup();
  const tabs = [sideTaskTab(), pendingTab];
  const away = () =>
    rerenderReact(
      container,
      panel('parent', '/work', false, {
        tabs,
        activeTabId: 'pending-tab',
      }),
    );
  const back = () =>
    rerenderReact(
      container,
      panel('parent', '/work', false, { tabs, activeTabId: 'task' }),
    );

  act(() => {
    selectButtons()[0]!.click();
    selectButtons()[1]!.click();
  });
  act(() => appendButton()?.click());
  expect(selectionBar()).toBeNull();
  away();
  back();
  expect(selectionBar()).toBeNull();

  act(() => selectButtons()[0]!.click());
  act(() =>
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Remove from batch quote 1"]',
      )
      ?.click(),
  );
  away();
  back();
  expect(selectionBar()).toBeNull();

  act(() => selectButtons()[0]!.click());
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Clear selection"]')
      ?.click(),
  );
  away();
  back();
  expect(selectionBar()).toBeNull();
});

it('places the batch bar after transcript controls in DOM keyboard order', () => {
  const { container, selectButtons } = setup();
  act(() => selectButtons()[1]!.click());
  const append = container.querySelector<HTMLButtonElement>(
    'button[data-side-task-quote-append]',
  )!;
  const toggle = selectButtons()[1]!;
  expect(
    toggle.compareDocumentPosition(append) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    append.closest('[data-side-task-quote-selection]')?.className,
  ).toContain('order-first');
});

it('focuses the parent editor after appending a batch', () => {
  vi.useFakeTimers();
  const { editor, selectButtons, appendButton } = setup();
  act(() => {
    selectButtons()[1]!.click();
    selectButtons()[0]!.click();
  });
  act(() => appendButton()?.click());
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(editor.focus).toHaveBeenCalledTimes(1);
});

it('restores focus after removing the last item or clearing the selection', () => {
  const { container, selectButtons, selectionBar } = setup();
  act(() => {
    selectButtons()[0]!.click();
    selectButtons()[1]!.click();
  });
  const removeFirst = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Remove from batch quote 1"]',
  )!;
  removeFirst.focus();
  act(() => removeFirst.click());
  expect(selectionBar()).not.toBeNull();
  expect(document.activeElement).toBe(
    container.querySelector('button[aria-label="Remove from batch quote 1"]'),
  );
  const removeLast = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Remove from batch quote 1"]',
  )!;
  removeLast.focus();
  act(() => removeLast.click());
  expect(selectionBar()).toBeNull();
  expect(document.activeElement).toBe(
    container.querySelector('button[data-side-task-quote-select="second"]'),
  );

  act(() => {
    selectButtons()[0]!.click();
    selectButtons()[1]!.click();
  });
  const clear = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Clear selection"]',
  )!;
  clear.focus();
  act(() => clear.click());
  expect(selectionBar()).toBeNull();
  expect(document.activeElement).toBe(selectButtons()[0]);
  expect(container.contains(document.activeElement)).toBe(true);
});

it('clamps focus to the previous remove control when removing the last displayed item', () => {
  const { container, selectButtons } = setup();
  act(() => {
    selectButtons()[0]!.click();
    selectButtons()[1]!.click();
  });
  const removeSecond = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Remove from batch quote 2"]',
  )!;
  removeSecond.focus();
  act(() => removeSecond.click());
  expect(document.activeElement).toBe(
    container.querySelector('button[aria-label="Remove from batch quote 1"]'),
  );
});

it('focuses the panel root with a focus-visible ring when clearing a withheld composer selection', () => {
  const { container, panel, selectButtons } = setup();
  act(() => selectButtons()[0]!.click());
  rerenderReact(container, panel('parent', '/work', true));
  const clear = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Clear selection"]',
  )!;
  clear.focus();
  act(() => clear.click());
  const panelRoot = container.querySelector<HTMLElement>(
    '[data-side-task-panel-root]',
  )!;
  expect(document.activeElement).toBe(panelRoot);
  expect(panelRoot.classList.contains('focus-visible:ring-1')).toBe(true);
  expect(panelRoot.classList.contains('focus-visible:outline-none')).toBe(true);
  expect(panelRoot.classList.contains('outline-none')).toBe(false);
});

it('falls back to the panel root when the removed quote has no transcript toggle', () => {
  const { container, panel, selectButtons, selectionBar } = setup();
  act(() => selectButtons()[1]!.click());
  quotePaneConfig.hideSecond = true;
  rerenderReact(container, panel());
  const remove = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Remove from batch quote 1"]',
  )!;
  remove.focus();
  act(() => remove.click());
  const panelRoot = container.querySelector<HTMLElement>(
    '[data-side-task-panel-root]',
  )!;
  expect(selectionBar()).toBeNull();
  expect(document.activeElement).toBe(panelRoot);
  expect(document.activeElement).not.toBe(document.body);
});

it('restores focus to the removed answer toggle inside a shadow-root panel', () => {
  const { container, selectButtons } = setup({ shadowRoot: true });
  act(() => selectButtons()[1]!.click());
  const remove = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Remove from batch quote 1"]',
  )!;
  remove.focus();
  act(() => remove.click());
  const toggle = container.querySelector(
    'button[data-side-task-quote-select="second"]',
  );
  const shadowRoot = container.getRootNode() as ShadowRoot & {
    activeElement?: Element | null;
  };
  const active = shadowRoot.activeElement ?? document.activeElement;
  expect(toggle).not.toBeNull();
  expect(active).toBe(toggle);
});

it('keeps a batch selection when the parent owner or editor becomes invalid', () => {
  const {
    editor,
    target,
    isCurrent,
    selectButtons,
    appendButton,
    selectionBar,
  } = setup();
  act(() => selectButtons()[0]!.click());
  act(() => selectButtons()[1]!.click());

  target.editor.current = null;
  expect(appendButton()?.disabled).toBe(false);
  act(() => appendButton()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(selectionBar()).not.toBeNull();

  target.editor.current = editor;
  isCurrent.mockReturnValue(false);
  act(() => appendButton()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(selectionBar()).not.toBeNull();

  isCurrent.mockReturnValue(true);
  editor.isShellMode.mockReturnValue(true);
  act(() => appendButton()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(selectionBar()).not.toBeNull();

  editor.isShellMode.mockReturnValue(false);
  target.enabled = false;
  act(() => appendButton()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(selectionBar()).not.toBeNull();
});

it('keeps select controls when a batch exists but the parent is unavailable', () => {
  const {
    container,
    panel,
    isCurrent,
    selectButtons,
    appendButton,
    selectionBar,
  } = setup();
  act(() => {
    selectButtons()[0]!.click();
    selectButtons()[1]!.click();
  });
  isCurrent.mockReturnValue(false);
  rerenderReact(container, panel());
  expect(selectionBar()).not.toBeNull();
  expect(selectButtons()).toHaveLength(2);
  expect(appendButton()?.disabled).toBe(true);
});

it.each(['/review', '!ls', '！ls'])(
  'rejects a batch when the parent draft starts with %s',
  (draft) => {
    const { editor, selectButtons, appendButton, selectionBar, notice } =
      setup();
    editor.getText.mockReturnValue(draft);
    act(() => selectButtons()[0]!.click());
    act(() => selectButtons()[1]!.click());
    act(() => appendButton()?.click());
    expect(editor.insertText).not.toHaveBeenCalled();
    expect(selectionBar()).not.toBeNull();
    expect(notice()?.textContent).toBe(BLOCKED_MESSAGE);
  },
);

it('appends a single answer even when the batch length limit would reject', () => {
  const { editor, buttons, notice } = setup();
  editor.getText.mockReturnValue('x'.repeat(MAX_QUOTED_PROMPT_LENGTH));
  act(() => buttons()[0]!.click());
  expect(editor.insertText).toHaveBeenCalledOnce();
  expect(notice()).toBeNull();
});

it('uses the shared preview formatter once and strips control characters', () => {
  quoteAnswers.second = `${'a'.repeat(50)}\u0007${'b'.repeat(80)}`;
  const { container, selectButtons } = setup();
  act(() => selectButtons()[1]!.click());
  const previewText =
    container.querySelector('[data-side-task-quote-order] li span')
      ?.textContent ?? '';
  expect(previewText).toContain('…');
  expect(previewText).toContain(' ');
  expect(previewText).not.toContain('\u0007');
  expect(previewText.length).toBeLessThanOrEqual(123);
});

it('exposes pressed state, accessible names, and icon changes for selection', () => {
  const { selectButtons } = setup();
  const button = selectButtons()[0]!;
  expect(button.getAttribute('aria-label')).toBe('Select for batch quote');
  expect(button.getAttribute('aria-pressed')).toBe('false');
  const initialIcon = button.querySelector('svg')?.innerHTML;
  act(() => button.click());
  const selected = selectButtons()[0]!;
  expect(selected.getAttribute('aria-label')).toBe('Remove from batch quote');
  expect(selected.getAttribute('aria-pressed')).toBe('true');
  expect(selected.querySelector('svg')?.innerHTML).not.toBe(initialIcon);
  act(() => selected.click());
  expect(selectButtons()[0]!.getAttribute('aria-pressed')).toBe('false');
});

it('hides batch selection controls for document, agent, blank, and no-id messages', () => {
  const selection: SideTaskQuoteSelectionContextValue = {
    toggle: vi.fn(),
    subscribe: () => () => {},
    isSelected: () => false,
  };
  const render = (
    content: ReactNode,
    mode: 'interactive' | 'document' = 'interactive',
  ) =>
    mountReact(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider value={mode}>
          <SideTaskQuoteSelectionContext.Provider value={selection}>
            {content}
          </SideTaskQuoteSelectionContext.Provider>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  const selectable = render(
    <AssistantMessage messageId="answer" content="Answer" showFooterActions />,
  );
  expect(
    selectable.querySelectorAll('button[data-side-task-quote-select]'),
  ).toHaveLength(1);

  const guards: Array<[ReactNode, 'interactive' | 'document']> = [
    [
      <AssistantMessage
        key="document"
        messageId="answer"
        content="Answer"
        showFooterActions
      />,
      'document',
    ],
    [
      <AssistantMessage
        key="agent"
        messageId="agent"
        content="Answer"
        showFooterActions
        agentMessage={{ kind: 'agent_message' }}
      />,
      'interactive',
    ],
    [
      <AssistantMessage
        key="blank"
        messageId="blank"
        content={' \u200b'}
        showFooterActions
      />,
      'interactive',
    ],
    [
      <AssistantMessage key="no-id" content="Answer" showFooterActions />,
      'interactive',
    ],
  ];
  for (const [element, mode] of guards) {
    const guarded = render(element, mode);
    expect(
      guarded.querySelectorAll('button[data-side-task-quote-select]'),
    ).toHaveLength(0);
  }
});
