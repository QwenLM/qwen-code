// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  useComposerCore,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from './useComposerCore';
import type { WebShellComposerInput } from '../customization';
import type { CommandInfo } from '../adapters/types';
import type { SkillInfo } from '../completions/slashCompletion';
import { TOUCH_COMPOSER_QUERY } from './useIsTouchComposer';
import { ArrowKeyHistoryContext } from '../WebShellContexts';
import { createFakeIndexedDB } from '../test/fake-indexeddb';
import { getComposerDraftSession } from './composer-draft-session';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);
let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

function mockTouchDevice() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === TOUCH_COMPOSER_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: 5,
    configurable: true,
  });
}

function Harness({
  composerInput,
  composerInputVersion,
  onSubmit,
  prepareSubmit,
  onInputTextChange,
  commands = [],
  skills = [],
  allowEmptySlashMenu,
  disabled,
  dialogOpen,
  sessionId,
  atWorkspaceCwd,
  expanded = false,
  shellModeEnabled,
  persistFileReferences,
  attachmentsEnabled,
  followupState,
  onAcceptFollowup,
}: {
  composerInput?: WebShellComposerInput;
  composerInputVersion?: number;
  onSubmit: ReturnType<typeof vi.fn>;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  onInputTextChange?: (text: string) => void;
  commands?: CommandInfo[];
  skills?: SkillInfo[];
  allowEmptySlashMenu?: boolean;
  disabled?: boolean;
  dialogOpen?: boolean;
  sessionId?: string;
  atWorkspaceCwd?: string;
  expanded?: boolean;
  shellModeEnabled?: boolean;
  persistFileReferences?: boolean;
  attachmentsEnabled?: boolean;
  followupState?: UseComposerCoreOptions['followupState'];
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
}) {
  const composer = useComposerCore({
    onSubmit,
    prepareSubmit,
    onInputTextChange,
    commands,
    skills,
    allowEmptySlashMenu,
    disabled,
    dialogOpen,
    editorTheme: {},
    composerInput,
    composerInputVersion,
    sessionId,
    atWorkspaceCwd,
    shellModeEnabled,
    persistFileReferences,
    attachmentsEnabled,
    followupState,
    onAcceptFollowup,
  });
  latest = composer;

  // Mirrors the ChatEditor render seam: the mobile backend renders a plain
  // controlled textarea at the single mount point, desktop keeps the
  // CodeMirror container div.
  return (
    <div {...composer.imageTransferHandlers} data-web-shell-composer-surface>
      {composer.mobileComposer ? (
        <textarea
          ref={composer.mobileComposer.textareaRef}
          value={composer.mobileComposer.value}
          onChange={composer.mobileComposer.onChange}
          onBlur={composer.mobileComposer.onBlur}
          onSelect={(event) => {
            composer.resetVerticalColumn();
            composer.mobileComposer?.onSelect?.(event);
          }}
          onKeyDown={composer.mobileComposer.onKeyDown}
          placeholder={composer.mobileComposer.placeholder}
          data-web-shell-composer-editor
        />
      ) : (
        <div ref={composer.containerRef} data-web-shell-composer-editor />
      )}
      {expanded && composer.mobileComposer && (
        <textarea
          ref={composer.mobileComposer.expandedTextareaRef}
          value={composer.mobileComposer.value}
          onChange={composer.mobileComposer.onChange}
          onBlur={composer.mobileComposer.onBlur}
          onSelect={() => composer.resetVerticalColumn()}
          onPasteCapture={composer.imageTransferHandlers.onPasteCapture}
          data-expanded
        />
      )}
      {composer.searchState.searchMode && (
        <input ref={composer.searchState.searchInputRef} data-history-search />
      )}
    </div>
  );
}

async function mount({
  composerInput,
  onSubmit = vi.fn(),
  prepareSubmit,
  onInputTextChange,
  commands = [],
  skills = [],
  allowEmptySlashMenu,
  disabled,
  dialogOpen,
  sessionId,
  atWorkspaceCwd,
  expanded = false,
  shellModeEnabled,
  arrowKeyHistoryEnabled,
  persistFileReferences,
  attachmentsEnabled,
  followupState,
  onAcceptFollowup,
}: {
  composerInput?: WebShellComposerInput;
  onSubmit?: ReturnType<typeof vi.fn>;
  prepareSubmit?: UseComposerCoreOptions['prepareSubmit'];
  onInputTextChange?: (text: string) => void;
  commands?: CommandInfo[];
  skills?: SkillInfo[];
  allowEmptySlashMenu?: boolean;
  disabled?: boolean;
  dialogOpen?: boolean;
  sessionId?: string;
  atWorkspaceCwd?: string;
  expanded?: boolean;
  shellModeEnabled?: boolean;
  arrowKeyHistoryEnabled?: boolean;
  persistFileReferences?: boolean;
  attachmentsEnabled?: boolean;
  followupState?: UseComposerCoreOptions['followupState'];
  onAcceptFollowup?: UseComposerCoreOptions['onAcceptFollowup'];
} = {}) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  let currentSessionId = sessionId;
  let currentWorkspaceCwd = atWorkspaceCwd;
  let currentAttachmentsEnabled = attachmentsEnabled;
  let currentCommands = commands;
  let currentSkills = skills;
  let currentAllowEmptySlashMenu = allowEmptySlashMenu;
  let currentDisabled = disabled;
  let currentDialogOpen = dialogOpen;
  let currentComposerInput = composerInput;
  let currentComposerInputVersion = composerInput ? 1 : 0;
  let currentExpanded = expanded;
  let currentArrowKeyHistoryEnabled = arrowKeyHistoryEnabled;
  let currentFollowupState = followupState;
  const render = () => {
    const content = (
      <WebShellPortalRootContext.Provider value={null}>
        <I18nProvider language="en">
          <Harness
            composerInput={currentComposerInput}
            composerInputVersion={
              currentComposerInput ? currentComposerInputVersion : undefined
            }
            onSubmit={onSubmit}
            prepareSubmit={prepareSubmit}
            onInputTextChange={onInputTextChange}
            commands={currentCommands}
            skills={currentSkills}
            allowEmptySlashMenu={currentAllowEmptySlashMenu}
            disabled={currentDisabled}
            dialogOpen={currentDialogOpen}
            sessionId={currentSessionId}
            atWorkspaceCwd={currentWorkspaceCwd}
            expanded={currentExpanded}
            shellModeEnabled={shellModeEnabled}
            persistFileReferences={persistFileReferences}
            attachmentsEnabled={currentAttachmentsEnabled}
            followupState={currentFollowupState}
            onAcceptFollowup={onAcceptFollowup}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>
    );
    root!.render(
      currentArrowKeyHistoryEnabled === undefined ? (
        content
      ) : (
        <ArrowKeyHistoryContext.Provider
          value={{ enabled: currentArrowKeyHistoryEnabled }}
        >
          {content}
        </ArrowKeyHistoryContext.Provider>
      ),
    );
  };
  await act(async () => {
    render();
  });
  return {
    onSubmit,
    setArrowKeyHistoryEnabled(next: boolean | undefined) {
      currentArrowKeyHistoryEnabled = next;
      act(() => render());
    },
    setComposerInput(next: WebShellComposerInput) {
      currentComposerInput = next;
      currentComposerInputVersion += 1;
      act(() => render());
    },
    updateProps(next: {
      commands?: CommandInfo[];
      skills?: SkillInfo[];
      allowEmptySlashMenu?: boolean;
      disabled?: boolean;
      dialogOpen?: boolean;
    }) {
      if (next.commands !== undefined) currentCommands = next.commands;
      if (next.skills !== undefined) currentSkills = next.skills;
      if (next.allowEmptySlashMenu !== undefined) {
        currentAllowEmptySlashMenu = next.allowEmptySlashMenu;
      }
      if (next.disabled !== undefined) currentDisabled = next.disabled;
      if (next.dialogOpen !== undefined) currentDialogOpen = next.dialogOpen;
      act(() => render());
    },
    setExpanded(next: boolean) {
      currentExpanded = next;
      act(() => render());
    },
    switchSession(
      nextSessionId: string | undefined,
      nextWorkspaceCwd: string | undefined,
      nextAttachmentsEnabled = currentAttachmentsEnabled,
    ) {
      if (nextSessionId !== currentSessionId) {
        currentFollowupState = undefined;
      }
      currentSessionId = nextSessionId;
      currentWorkspaceCwd = nextWorkspaceCwd;
      currentAttachmentsEnabled = nextAttachmentsEnabled;
      act(() => render());
    },
  };
}

function getSessionDraftKey(sessionId: string): string {
  return `qwen-web-shell-session-draft:${encodeURIComponent(sessionId)}`;
}

function typeText(text: string) {
  act(() => {
    latest!.mobileComposer!.onChange({
      target: { value: text },
    } as React.ChangeEvent<HTMLTextAreaElement>);
  });
}

it('hoists live desktop references when a touch composer joins the draft', async () => {
  mockTouchDevice();
  const tag = {
    id: 'file:notes',
    kind: 'file' as const,
    value: 'notes',
    serialized: '@notes',
  };
  const shared = getComposerDraftSession(
    getSessionDraftKey('desktop'),
    {
      text: 'read @notes',
      inlineTags: [{ start: 5, end: 11, tag }],
      tags: [],
      inputAnnotations: [],
    },
    null,
  );
  const leave = shared.subscribe(() => {});
  try {
    await mount({ sessionId: 'desktop', persistFileReferences: true });
    expect(latest!.getText()).toBe('read ');
    expect(latest!.composerTags).toEqual([tag]);
    act(() => shared.setContent({ ...shared.content, text: 'edit @notes' }));
    expect(latest!.getText()).toBe('edit ');
    expect(latest!.composerTags).toEqual([tag]);
  } finally {
    leave();
  }
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  localStorage.removeItem('qwen-web-shell-history');
  localStorage.removeItem('qwen-web-shell-command-history');
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (
      key?.startsWith('qwen-web-shell-history:') ||
      key?.startsWith('qwen-web-shell-command-history:') ||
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
  window.matchMedia = originalMatchMedia;
  if (originalMaxTouchPoints) {
    Object.defineProperty(
      Navigator.prototype,
      'maxTouchPoints',
      originalMaxTouchPoints,
    );
  } else {
    delete (navigator as unknown as Record<string, unknown>)['maxTouchPoints'];
  }
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('mobile pending draft handoff across workspace switches', () => {
  const pendingKey = (scope: string) =>
    `qwen-web-shell-pending-task-draft:${encodeURIComponent(scope)}`;

  it('carries an unsent mobile draft to an empty target workspace and clears the old slot', async () => {
    mockTouchDevice();
    const mounted = await mount({ atWorkspaceCwd: '/work/a' });
    typeText('investigate flaky test');
    // Still inside the 2s debounce window — not flushed to localStorage yet.
    expect(localStorage.getItem(pendingKey('/work/a'))).toBeNull();

    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/b');
    });
    mounted.switchSession(undefined, '/work/b');

    expect(latest!.getText()).toBe('investigate flaky test');
    expect(localStorage.getItem(pendingKey('/work/b'))).toBe(
      'investigate flaky test',
    );
    expect(localStorage.getItem(pendingKey('/work/a'))).toBeNull();
  });

  it('does not overwrite an existing draft in the target workspace', async () => {
    mockTouchDevice();
    localStorage.setItem(pendingKey('/work/b'), 'existing b draft');
    const mounted = await mount({ atWorkspaceCwd: '/work/a' });
    typeText('unsent a draft');

    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/b');
    });
    mounted.switchSession(undefined, '/work/b');

    expect(latest!.getText()).toBe('existing b draft');
    expect(localStorage.getItem(pendingKey('/work/b'))).toBe(
      'existing b draft',
    );
    expect(localStorage.getItem(pendingKey('/work/a'))).toBe('unsent a draft');
  });

  it('does not carry into a target whose only saved draft is a persisted attachment', async () => {
    mockTouchDevice();
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const file = {
      name: 'b-notes.txt',
      media_type: 'text/plain',
      text: 'target attachment',
    };
    // Never mounted in this page: the attachment lives only in IndexedDB, so
    // the in-memory draft session map cannot see it.
    fake.db.seed('attachments', pendingKey('/work/b'), {
      images: [],
      files: [file],
    });
    const mounted = await mount({ atWorkspaceCwd: '/work/a' });
    typeText('unsent a draft');

    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/b');
    });
    mounted.switchSession(undefined, '/work/b');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(latest!.pastedFiles).toEqual([file]);
    expect(latest!.getText()).toBe('');
    expect(localStorage.getItem(pendingKey('/work/b'))).toBeNull();
    expect(localStorage.getItem(pendingKey('/work/a'))).toBe('unsent a draft');
  });

  it('still carries into a target whose persisted attachment record is empty', async () => {
    mockTouchDevice();
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    fake.db.seed('attachments', pendingKey('/work/b'), {
      images: [],
      files: [],
    });
    const mounted = await mount({ atWorkspaceCwd: '/work/a' });
    typeText('carry past an empty record');

    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/b');
    });
    mounted.switchSession(undefined, '/work/b');

    expect(latest!.getText()).toBe('carry past an empty record');
    expect(localStorage.getItem(pendingKey('/work/b'))).toBe(
      'carry past an empty record',
    );
    expect(localStorage.getItem(pendingKey('/work/a'))).toBeNull();
  });

  it('flushes an unsent mobile textarea draft immediately on pagehide', async () => {
    mockTouchDevice();
    await mount({ atWorkspaceCwd: '/work/a' });
    typeText('typed right before backgrounding');
    expect(localStorage.getItem(pendingKey('/work/a'))).toBeNull();

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(localStorage.getItem(pendingKey('/work/a'))).toBe(
      'typed right before backgrounding',
    );
  });

  it('keeps an armed draft transfer across an intervening rerender on the same workspace', async () => {
    mockTouchDevice();
    const mounted = await mount({ atWorkspaceCwd: '/work/a' });
    typeText('survive same-scope rerender');

    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/b');
    });
    // Arming for the draft's OWN scope must be refused, or it would replace
    // the pending target and the later switch would carry nothing.
    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/a');
    });
    // Same storage scope rerender must not consume the armed transfer target.
    mounted.switchSession(undefined, '/work/a');
    mounted.switchSession(undefined, '/work/b');

    expect(latest!.getText()).toBe('survive same-scope rerender');
    expect(localStorage.getItem(pendingKey('/work/b'))).toBe(
      'survive same-scope rerender',
    );
    expect(localStorage.getItem(pendingKey('/work/a'))).toBeNull();
  });

  it('carries an attachment-only draft to the target workspace', async () => {
    mockTouchDevice();
    const mounted = await mount({ atWorkspaceCwd: '/work/a' });
    // An oversized paste folds into a file, leaving the editor text empty —
    // the carry then has to move the attachment, not just text.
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
      container!.querySelector('textarea')!.dispatchEvent(event);
    });
    expect(latest!.getText()).toBe('');
    expect(latest!.pastedFiles).toHaveLength(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await act(async () => {
      await latest!.handle.carryDraftToWorkspace?.('/work/b');
    });
    mounted.switchSession(undefined, '/work/b');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(latest!.pastedFiles).toHaveLength(1);
    expect(latest!.pastedFiles[0].text).toBe(text);
    expect(localStorage.getItem(pendingKey('/work/a'))).toBeNull();
  });
});
