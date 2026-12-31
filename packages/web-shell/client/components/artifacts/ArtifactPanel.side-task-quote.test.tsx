/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import { MAX_QUOTED_PROMPT_LENGTH } from '../../utils/reply-quote';
import { ArtifactPanel } from './ArtifactPanel';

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
  const { AssistantMessage } = await import('../messages/AssistantMessage');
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
        <AssistantMessage
          messageId="first"
          content={'First\r\n/review'}
          showFooterActions
        />
        <AssistantMessage
          messageId="second"
          content="Second"
          showFooterActions
        />
        <AssistantMessage
          messageId="streaming"
          content="Streaming"
          isStreaming
          showFooterActions
        />
        <AssistantMessage
          messageId="blank"
          content={' \u200b'}
          showFooterActions
        />
        <AssistantMessage messageId="intermediate" content="Intermediate" />
      </>
    ),
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  cleanupReact();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

beforeEach(() => {
  connection.sessionId = 'child';
  connection.workspaceCwd = '/work';
  connection.status = 'connected';
});

function setup() {
  const editor = {
    getText: vi.fn(() => 'draft'),
    insertText: vi.fn(),
    focus: vi.fn(),
    addTags: vi.fn(),
    isShellMode: vi.fn(() => false),
  };
  const isCurrent = vi.fn(() => true);
  const target = {
    scope: 'parent',
    editor: { current: editor as typeof editor | null },
    isCurrent,
    enabled: true,
    reveal: vi.fn(),
  };
  const panel = (
    parent = 'parent',
    cwd = '/work',
    split = false,
    child = 'child',
    tabId = 'task',
  ) => (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            kind: 'side_task',
            id: tabId,
            sessionId: child,
            parentSessionId: 'parent',
            workspaceCwd: '/work',
            title: 'Old title',
          },
        ]}
        currentSessionId={parent}
        workspaceCwd={cwd}
        activeTabId="task"
        tableComposer={split ? undefined : target}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenFilePreview={vi.fn()}
        onClose={vi.fn()}
      />
    </I18nProvider>
  );
  const container = mountReact(panel());
  const buttons = () =>
    container.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-message-footer] button[aria-label="Quote to main chat"]',
    );
  expect(buttons()).toHaveLength(2);
  return { editor, isCurrent, target, panel, container, buttons };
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
      "Quoting isn't available right now. Clear command or shell drafts in the main chat and try again.",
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
  const { editor, target, buttons, container, panel } = setup();
  target.editor.current = null;
  act(() => buttons()[0]!.click());
  expect(container.querySelector('[role="status"]')).toBeNull();
  target.editor.current = editor;
  editor.isShellMode.mockReturnValueOnce(true);
  act(() => buttons()[0]!.click());
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "Quoting isn't available right now. Clear command or shell drafts in the main chat and try again.",
  );
  target.enabled = false;
  act(() => buttons()[0]!.click());
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(target.reveal).not.toHaveBeenCalled();
  rerenderReact(container, panel());
  expect(buttons()).toHaveLength(0);
});

it('hides quotes when the parent owner guard or editor becomes unavailable', () => {
  const { editor, target, container, panel, buttons, isCurrent } = setup();
  isCurrent.mockReturnValue(false);
  rerenderReact(container, panel());
  expect(buttons()).toHaveLength(0);
  isCurrent.mockReturnValue(true);
  target.editor.current = null;
  rerenderReact(container, panel());
  expect(buttons()).toHaveLength(0);
  target.editor.current = editor;
});

it('only appends the clicked completed answer to its current parent', () => {
  const { editor, target, buttons, container, panel, isCurrent } = setup();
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
    panel('other'),
    panel('parent', '/elsewhere'),
    panel('parent', '/work', true),
  ]) {
    rerenderReact(container, view);
    expect(buttons()).toHaveLength(0);
  }
});

it.each([
  { sessionId: 'different' },
  { status: 'connecting' },
  { workspaceCwd: '/elsewhere' },
  { loadingTranscript: true },
  { catchingUp: true },
])('hides quotes when the child is not ready: %o', (change) => {
  const { container, panel, buttons } = setup();
  const original = { ...connection };
  try {
    Object.assign(connection, change);
    rerenderReact(container, panel());
    expect(buttons()).toHaveLength(0);
  } finally {
    Object.assign(connection, original);
  }
});

it('selects answers in interaction order and appends them once', () => {
  const editor = {
    getText: () => 'draft',
    insertText: vi.fn(),
    focus: vi.fn(),
    addTags: vi.fn(),
    isShellMode: () => false,
  };
  const target = {
    scope: 'parent',
    editor: { current: editor },
    isCurrent: vi.fn(() => true),
    enabled: true,
    reveal: vi.fn(),
  };
  const container = mountReact(
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            kind: 'side_task',
            id: 'task',
            sessionId: 'child',
            parentSessionId: 'parent',
            workspaceCwd: '/work',
            title: 'Old title',
          },
        ]}
        currentSessionId="parent"
        workspaceCwd="/work"
        activeTabId="task"
        tableComposer={target}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenFilePreview={vi.fn()}
        onClose={vi.fn()}
      />
    </I18nProvider>,
  );
  const selectButtons = () =>
    container.querySelectorAll<HTMLButtonElement>(
      'button[data-side-task-quote-select]',
    );
  const append = () =>
    container.querySelector<HTMLButtonElement>(
      'button[data-side-task-quote-append]',
    );

  expect(selectButtons()).toHaveLength(2);
  act(() => selectButtons()[1]!.click());
  act(() => selectButtons()[0]!.click());
  expect(
    container.querySelector('[data-side-task-quote-order]')?.textContent,
  ).toContain('1. Second');
  expect(
    container.querySelector('[data-side-task-quote-order]')?.textContent,
  ).toContain('2. First');
  expect(editor.insertText).not.toHaveBeenCalled();

  act(() => append()?.click());
  expect(editor.insertText).toHaveBeenCalledOnce();
  expect(editor.insertText).toHaveBeenCalledWith(
    '\n\n> Side task: Build\n> Second\n\n> Side task: Build\n> First\n> /review\n\n',
    { position: 'end', suppressSessionSuggestion: true },
  );
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).toBeNull();
});

it('toggles a selected answer off and clears the selection', () => {
  const { container } = setup();
  const select = () =>
    container.querySelectorAll<HTMLButtonElement>(
      'button[data-side-task-quote-select]',
    );
  act(() => select()[0]!.click());
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).not.toBeNull();
  act(() => select()[0]!.click());
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).toBeNull();

  act(() => {
    select()[0]!.click();
    select()[1]!.click();
  });
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Clear selection"]')
      ?.click(),
  );
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).toBeNull();
});

it('keeps a batch selection when the expanded prompt is oversized', () => {
  const { editor, container } = setup();
  editor.getText.mockReturnValue('x'.repeat(MAX_QUOTED_PROMPT_LENGTH));
  const selectButtons = container.querySelectorAll<HTMLButtonElement>(
    'button[data-side-task-quote-select]',
  );
  act(() => selectButtons[0]!.click());
  act(() => selectButtons[1]!.click());
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[data-side-task-quote-append]')
      ?.click(),
  );
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).not.toBeNull();
});

it('removes a selected answer and clears selections when the task changes', () => {
  const editor = {
    getText: () => 'draft',
    insertText: vi.fn(),
    focus: vi.fn(),
    addTags: vi.fn(),
    isShellMode: () => false,
  };
  const target = {
    scope: 'parent',
    editor: { current: editor },
    isCurrent: vi.fn(() => true),
    enabled: true,
    reveal: vi.fn(),
  };
  const container = mountReact(
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            kind: 'side_task',
            id: 'task',
            sessionId: 'child',
            parentSessionId: 'parent',
            workspaceCwd: '/work',
            title: 'Old title',
          },
        ]}
        currentSessionId="parent"
        workspaceCwd="/work"
        activeTabId="task"
        tableComposer={target}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenFilePreview={vi.fn()}
        onClose={vi.fn()}
      />
    </I18nProvider>,
  );
  const selectButtons = () =>
    container.querySelectorAll<HTMLButtonElement>(
      'button[data-side-task-quote-select]',
    );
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
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            kind: 'side_task',
            id: 'other-task',
            sessionId: 'child',
            parentSessionId: 'parent',
            workspaceCwd: '/work',
            title: 'Other title',
          },
        ]}
        currentSessionId="parent"
        workspaceCwd="/work"
        activeTabId="other-task"
        tableComposer={target}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenFilePreview={vi.fn()}
        onClose={vi.fn()}
      />
    </I18nProvider>,
  );
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).toBeNull();
});

it('clears a batch selection when the parent session changes', () => {
  const { container, panel } = setup();
  const select = container.querySelectorAll<HTMLButtonElement>(
    'button[data-side-task-quote-select]',
  );
  act(() => {
    select[0]!.click();
    select[1]!.click();
  });
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).not.toBeNull();
  rerenderReact(container, panel('other'));
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).toBeNull();
});

it('focuses the parent editor after appending a batch', () => {
  vi.useFakeTimers();
  const { editor, container } = setup();
  const select = container.querySelectorAll<HTMLButtonElement>(
    'button[data-side-task-quote-select]',
  );
  act(() => {
    select[1]!.click();
    select[0]!.click();
  });
  act(() =>
    container
      .querySelector<HTMLButtonElement>('button[data-side-task-quote-append]')
      ?.click(),
  );
  act(() => {
    vi.advanceTimersToNextFrame();
  });
  expect(editor.focus).toHaveBeenCalledTimes(1);
});

it('keeps a batch selection when the parent owner or editor becomes invalid', () => {
  let shellMode = false;
  const editor = {
    getText: () => 'draft',
    insertText: vi.fn(),
    focus: vi.fn(),
    addTags: vi.fn(),
    isShellMode: () => shellMode,
  };
  const isCurrent = vi.fn(() => true);
  const target = {
    scope: 'parent',
    editor: { current: editor },
    isCurrent,
    enabled: true,
    reveal: vi.fn(),
  };
  const container = mountReact(
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            kind: 'side_task',
            id: 'task',
            sessionId: 'child',
            parentSessionId: 'parent',
            workspaceCwd: '/work',
            title: 'Old title',
          },
        ]}
        currentSessionId="parent"
        workspaceCwd="/work"
        activeTabId="task"
        tableComposer={target}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenFilePreview={vi.fn()}
        onClose={vi.fn()}
      />
    </I18nProvider>,
  );
  const selectButtons = container.querySelectorAll<HTMLButtonElement>(
    'button[data-side-task-quote-select]',
  );
  act(() => selectButtons[0]!.click());
  act(() => selectButtons[1]!.click());
  const append = () =>
    container.querySelector<HTMLButtonElement>(
      'button[data-side-task-quote-append]',
    );

  isCurrent.mockReturnValue(false);
  act(() => append()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).not.toBeNull();

  isCurrent.mockReturnValue(true);
  shellMode = true;
  act(() => append()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).not.toBeNull();

  shellMode = false;
  target.enabled = false;
  act(() => append()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).not.toBeNull();

  target.enabled = true;
  target.editor.current = null;
  act(() => append()?.click());
  expect(editor.insertText).not.toHaveBeenCalled();
  expect(
    container.querySelector('[data-side-task-quote-selection]'),
  ).not.toBeNull();
});

it.each(['/review', '!ls', '！ls'])(
  'rejects a batch when the parent draft starts with %s',
  (draft) => {
    const editor = {
      getText: () => draft,
      insertText: vi.fn(),
      focus: vi.fn(),
      addTags: vi.fn(),
      isShellMode: () => false,
    };
    const target = {
      scope: 'parent',
      editor: { current: editor },
      isCurrent: vi.fn(() => true),
      enabled: true,
      reveal: vi.fn(),
    };
    const container = mountReact(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
            {
              kind: 'side_task',
              id: 'task',
              sessionId: 'child',
              parentSessionId: 'parent',
              workspaceCwd: '/work',
              title: 'Old title',
            },
          ]}
          currentSessionId="parent"
          workspaceCwd="/work"
          activeTabId="task"
          tableComposer={target}
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
    const selectButtons = container.querySelectorAll<HTMLButtonElement>(
      'button[data-side-task-quote-select]',
    );
    act(() => selectButtons[0]!.click());
    act(() => selectButtons[1]!.click());
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[data-side-task-quote-append]')
        ?.click(),
    );
    expect(editor.insertText).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-side-task-quote-selection]'),
    ).not.toBeNull();
  },
);
