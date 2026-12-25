// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';
import { getPromptHistoryStorageKey } from './useInputHistory';
import {
  createReplyQuote,
  expandPromptWithReplyQuotes,
} from '../utils/reply-quote';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

const noopSubmit = vi.fn();

function Harness({
  atWorkspaceCwd,
  sessionId,
  onSubmit = noopSubmit,
  onDraftReplaced,
}: {
  atWorkspaceCwd: string;
  sessionId: string;
  onSubmit?: ReturnType<typeof vi.fn>;
  onDraftReplaced?: () => void;
}) {
  latest = useComposerCore({
    onSubmit,
    commands: [],
    editorTheme: {},
    atWorkspaceCwd,
    sessionId,
    onDraftReplaced,
  });
  return <div ref={latest.containerRef} />;
}

function makeAltKeyEvent(key: string, code: string, shiftKey = false) {
  return {
    key,
    code,
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey,
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
}

async function mount(
  workspaceCwd: string,
  onSubmit?: ReturnType<typeof vi.fn>,
  onDraftReplaced?: () => void,
) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <WebShellPortalRootContext.Provider value={null}>
        <I18nProvider language="en">
          <Harness
            atWorkspaceCwd={workspaceCwd}
            sessionId="session-search-controls"
            onSubmit={onSubmit}
            onDraftReplaced={onDraftReplaced}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  container?.remove();
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (
      key?.startsWith('qwen-web-shell-history') ||
      key?.startsWith('qwen-web-shell-session-draft:')
    ) {
      localStorage.removeItem(key);
    }
  }
  root = null;
  container = null;
  latest = null;
});

it('submits the active match on desktop Enter', async () => {
  const workspaceCwd = '/workspace/desktop-enter';
  localStorage.setItem(
    getPromptHistoryStorageKey(workspaceCwd),
    JSON.stringify(['desktop previous prompt']),
  );
  const onSubmit = vi.fn();
  await mount(workspaceCwd, onSubmit);
  act(() => latest!.searchState.openHistorySearch());
  const enter = {
    key: 'Enter',
    ctrlKey: false,
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
  act(() => latest!.searchState.handleSearchKeyDown(enter));
  expect(enter.preventDefault).toHaveBeenCalled();
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0][0]).toBe('desktop previous prompt');
});

it('notifies onDraftReplaced when a history match replaces the draft but not on Esc cancel', async () => {
  const workspaceCwd = '/workspace/history-draft-replace';
  localStorage.setItem(
    getPromptHistoryStorageKey(workspaceCwd),
    JSON.stringify(['other history prompt', 'older history prompt']),
  );
  const onSubmit = vi.fn();
  const onDraftReplaced = vi.fn();
  await mount(workspaceCwd, onSubmit, onDraftReplaced);
  const makeKey = (key: string) =>
    ({
      key,
      ctrlKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: vi.fn(),
    }) as unknown as React.KeyboardEvent<HTMLInputElement>;

  act(() => latest!.setText('tracked link draft'));
  act(() => latest!.searchState.openHistorySearch());
  const escape = makeKey('Escape');
  act(() => latest!.searchState.handleSearchKeyDown(escape));
  expect(escape.preventDefault).toHaveBeenCalled();
  expect(onDraftReplaced).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(latest!.getText()).toBe('tracked link draft');

  act(() => latest!.searchState.openHistorySearch());
  const selectedMatch = latest!.searchState.searchMatches[0]!;
  const enter = makeKey('Enter');
  act(() => latest!.searchState.handleSearchKeyDown(enter));
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0][0]).toBe(selectedMatch);
  expect(onDraftReplaced).toHaveBeenCalledTimes(1);

  act(() => latest!.setText('tracked link draft 2'));
  act(() => latest!.searchState.openHistorySearch());
  const tab = makeKey('Tab');
  act(() => latest!.searchState.handleSearchKeyDown(tab));
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onDraftReplaced).toHaveBeenCalledTimes(2);
  expect(latest!.getText()).toBe(selectedMatch);
});

it('navigates history search with ArrowDown/ArrowUp, supports multi-token queries, and updates on pin/delete', async () => {
  const workspaceCwd = '/workspace/search-controls';
  localStorage.setItem(
    getPromptHistoryStorageKey(workspaceCwd),
    JSON.stringify([
      '处理 CI 报错和评论',
      'check build output',
      'summarize changes',
    ]),
  );
  await mount(workspaceCwd);

  act(() => latest!.searchState.openHistorySearch());
  expect(latest!.searchState.searchMatches).toEqual([
    'summarize changes',
    'check build output',
    '处理 CI 报错和评论',
  ]);
  expect(latest!.searchState.searchActiveIndex).toBe(0);

  const makeKeyEvent = (key: string) =>
    ({
      key,
      ctrlKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: vi.fn(),
    }) as unknown as React.KeyboardEvent<HTMLInputElement>;

  act(() => latest!.searchState.handleSearchKeyDown(makeKeyEvent('ArrowDown')));
  expect(latest!.searchState.searchActiveIndex).toBe(1);
  act(() => latest!.searchState.handleSearchKeyDown(makeKeyEvent('ArrowUp')));
  expect(latest!.searchState.searchActiveIndex).toBe(0);
  act(() => latest!.searchState.handleSearchKeyDown(makeKeyEvent('ArrowUp')));
  expect(latest!.searchState.searchActiveIndex).toBe(2);

  // Multi-token search matches across non-contiguous tokens.
  act(() =>
    latest!.searchState.handleSearchInput({
      target: { value: 'ci 评论' },
      nativeEvent: { isComposing: false },
    } as unknown as React.ChangeEvent<HTMLInputElement>),
  );
  expect(latest!.searchState.searchMatches).toEqual(['处理 CI 报错和评论']);

  // Clear query, pin an older item -> moves into pinned section at top.
  act(() =>
    latest!.searchState.handleSearchInput({
      target: { value: '' },
      nativeEvent: { isComposing: false },
    } as unknown as React.ChangeEvent<HTMLInputElement>),
  );
  act(() => latest!.searchState.toggleHistoryPin!('处理 CI 报错和评论', true));
  expect(latest!.searchState.searchMatches[0]).toBe('处理 CI 报错和评论');
  expect(latest!.searchState.searchItems?.[0]?.section).toBe('pinned');

  // Delete removes the entry immediately.
  act(() => latest!.searchState.deleteHistoryEntry!('check build output'));
  // Keyboard Alt+P pins the active row and Alt+Delete removes it.
  // Unpinning the active pinned row demotes it below `summarize changes`, so
  // the second Alt+P pins `summarize changes` and Alt+Delete removes it.
  act(() =>
    latest!.searchState.handleSearchKeyDown(makeAltKeyEvent('p', 'KeyP')),
  );
  expect(latest!.searchState.searchMatches).toEqual([
    'summarize changes',
    '处理 CI 报错和评论',
  ]);
  expect(Boolean(latest!.searchState.searchItems?.[0]?.item.pinned)).toBe(
    false,
  );
  // macOS Option+P reports `key === 'π'`; the shortcut keys off `code`.
  act(() =>
    latest!.searchState.handleSearchKeyDown(makeAltKeyEvent('π', 'KeyP')),
  );
  expect(latest!.searchState.searchItems?.[0]).toMatchObject({
    section: 'pinned',
    item: expect.objectContaining({
      text: 'summarize changes',
      pinned: true,
    }),
  });
  // Dvorak reports the key that types `p` as KeyR; the character fallback
  // keeps Alt+P working there, in both directions of the toggle.
  act(() =>
    latest!.searchState.handleSearchKeyDown(makeAltKeyEvent('p', 'KeyR')),
  );
  expect(Boolean(latest!.searchState.searchItems?.[0]?.item.pinned)).toBe(
    false,
  );
  act(() =>
    latest!.searchState.handleSearchKeyDown(makeAltKeyEvent('p', 'KeyR')),
  );
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBe(true);

  // Without native layout data, an unrelated QWERTY-P character must not pin.
  const unrelatedChord = makeAltKeyEvent('¬', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(unrelatedChord));
  expect(unrelatedChord.preventDefault).not.toHaveBeenCalled();
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBe(true);

  // While a query is being typed, Alt+Backspace is the delete-word gesture
  // (Apple keyboards report their "delete" key as Backspace).
  act(() =>
    latest!.searchState.handleSearchInput({
      target: { value: 'ci' },
      nativeEvent: { isComposing: false },
    } as unknown as React.ChangeEvent<HTMLInputElement>),
  );
  expect(latest!.searchState.searchMatches).toEqual(['处理 CI 报错和评论']);
  const typingBackspace = makeAltKeyEvent('Backspace', 'Backspace');
  act(() => latest!.searchState.handleSearchKeyDown(typingBackspace));
  expect(typingBackspace.preventDefault).not.toHaveBeenCalled();
  expect(latest!.searchState.searchMatches).toEqual(['处理 CI 报错和评论']);

  // With an empty query the same key deletes the active row, keeping the
  // documented shortcut reachable on Apple keyboards.
  act(() =>
    latest!.searchState.handleSearchInput({
      target: { value: '' },
      nativeEvent: { isComposing: false },
    } as unknown as React.ChangeEvent<HTMLInputElement>),
  );
  expect(latest!.searchState.searchItems?.[0]?.item.text).toBe(
    'summarize changes',
  );
  const emptyBackspace = makeAltKeyEvent('Backspace', 'Backspace');
  act(() => latest!.searchState.handleSearchKeyDown(emptyBackspace));
  expect(emptyBackspace.preventDefault).toHaveBeenCalled();
  expect(latest!.searchState.searchMatches).toEqual(['处理 CI 报错和评论']);

  act(() =>
    latest!.searchState.handleSearchKeyDown(
      makeAltKeyEvent('Delete', 'Delete'),
    ),
  );
  expect(latest!.searchState.searchMatches).toEqual([]);
});

it('resolves Dvorak Option+P and refreshes a changed native layout', async () => {
  let onLayoutChange = () => {};
  const addEventListener = vi.fn((_type: string, listener: () => void) => {
    onLayoutChange = listener;
  });
  const removeEventListener = vi.fn();
  const getLayoutMap = vi
    .fn()
    .mockResolvedValueOnce(
      new Map([
        ['KeyP', 'l'],
        ['KeyR', 'p'],
      ]),
    )
    .mockResolvedValueOnce(
      new Map([
        ['KeyP', 'p'],
        ['KeyR', 'l'],
      ]),
    );
  vi.stubGlobal('navigator', {
    keyboard: { getLayoutMap, addEventListener, removeEventListener },
  });
  const workspaceCwd = '/workspace/dvorak-layout';
  localStorage.setItem(
    getPromptHistoryStorageKey(workspaceCwd),
    JSON.stringify(['recent']),
  );
  await mount(workspaceCwd);
  expect(getLayoutMap).toHaveBeenCalledTimes(1);
  act(() => latest!.searchState.openHistorySearch());

  const otherCharacter = makeAltKeyEvent('l', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(otherCharacter));
  expect(otherCharacter.preventDefault).not.toHaveBeenCalled();
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBeFalsy();

  const mapWinsOverCharacter = makeAltKeyEvent('p', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(mapWinsOverCharacter));
  expect(mapWinsOverCharacter.preventDefault).not.toHaveBeenCalled();
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBeFalsy();

  const splitViewChord = makeAltKeyEvent('p', 'KeyR', true);
  act(() => latest!.searchState.handleSearchKeyDown(splitViewChord));
  expect(splitViewChord.preventDefault).not.toHaveBeenCalled();
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBeFalsy();

  const mappedP = makeAltKeyEvent('p', 'KeyR');
  act(() => latest!.searchState.handleSearchKeyDown(mappedP));
  expect(mappedP.preventDefault).toHaveBeenCalled();
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBe(true);

  await act(async () => {
    onLayoutChange();
    await Promise.resolve();
  });
  expect(getLayoutMap).toHaveBeenCalledTimes(2);
  const newPPosition = makeAltKeyEvent('p', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(newPPosition));
  expect(newPPosition.preventDefault).toHaveBeenCalled();
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBeFalsy();
  const oldPPosition = makeAltKeyEvent('p', 'KeyR');
  act(() => latest!.searchState.handleSearchKeyDown(oldPPosition));
  expect(oldPPosition.preventDefault).not.toHaveBeenCalled();

  let resolveOlder!: (map: ReadonlyMap<string, string>) => void;
  let resolveNewer!: (map: ReadonlyMap<string, string>) => void;
  const older = new Promise<ReadonlyMap<string, string>>((resolve) => {
    resolveOlder = resolve;
  });
  const newer = new Promise<ReadonlyMap<string, string>>((resolve) => {
    resolveNewer = resolve;
  });
  getLayoutMap
    .mockImplementationOnce(() => older)
    .mockImplementationOnce(() => newer);
  act(() => {
    onLayoutChange();
    onLayoutChange();
  });
  expect(getLayoutMap).toHaveBeenCalledTimes(4);
  await act(async () => {
    resolveNewer(new Map([['KeyR', 'p']]));
    await newer;
  });
  await act(async () => {
    resolveOlder(new Map([['KeyP', 'p']]));
    await older;
  });
  const staleLayout = makeAltKeyEvent('not-p', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(staleLayout));
  expect(staleLayout.preventDefault).not.toHaveBeenCalled();
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBeFalsy();

  act(() => {
    root?.unmount();
    root = null;
  });
  expect(removeEventListener).toHaveBeenCalledWith(
    'layoutchange',
    onLayoutChange,
  );
});

it('uses character fallback when Chromium returns an empty layout map', async () => {
  const getLayoutMap = vi.fn(async () => new Map());
  vi.stubGlobal('navigator', { keyboard: { getLayoutMap } });
  const workspaceCwd = '/workspace/empty-layout';
  localStorage.setItem(
    getPromptHistoryStorageKey(workspaceCwd),
    JSON.stringify(['recent']),
  );
  await mount(workspaceCwd);
  expect(getLayoutMap).toHaveBeenCalledTimes(1);
  act(() => latest!.searchState.openHistorySearch());

  const unmappedKey = makeAltKeyEvent('¬', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(unmappedKey));
  expect(unmappedKey.preventDefault).not.toHaveBeenCalled();
  expect(latest!.searchState.searchItems?.[0]?.item.pinned).toBeFalsy();

  for (const key of ['p', 'π']) {
    const chord = makeAltKeyEvent(key, 'KeyP');
    const wasPinned = latest!.searchState.searchItems?.[0]?.item.pinned;
    act(() => latest!.searchState.handleSearchKeyDown(chord));
    expect(chord.preventDefault).toHaveBeenCalled();
    expect(Boolean(latest!.searchState.searchItems?.[0]?.item.pinned)).toBe(
      !wasPinned,
    );
  }
});

it('guards history shortcuts for modifiers, IME, shell mode, and empty matches', async () => {
  const workspaceCwd = '/workspace/history-shortcut-guards';
  localStorage.setItem(
    getPromptHistoryStorageKey(workspaceCwd),
    JSON.stringify(['recent']),
  );
  await mount(workspaceCwd);
  act(() => latest!.searchState.openHistorySearch());
  const pinned = () => latest!.searchState.searchItems?.[0]?.item.pinned;
  const normal = makeAltKeyEvent('p', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(normal));
  expect(normal.preventDefault).toHaveBeenCalled();
  expect(pinned()).toBe(true);

  for (const guard of [
    { ctrlKey: true },
    { metaKey: true },
    { nativeEvent: { isComposing: true } },
  ]) {
    const event = Object.assign(makeAltKeyEvent('p', 'KeyP'), guard);
    act(() => latest!.searchState.handleSearchKeyDown(event));
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(pinned()).toBe(true);
  }

  act(() => latest!.setShellMode(true));
  expect(latest!.searchState.canManageHistory).toBe(false);
  const shell = makeAltKeyEvent('p', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(shell));
  expect(shell.preventDefault).not.toHaveBeenCalled();
  expect(pinned()).toBe(true);
  act(() => latest!.setShellMode(false));

  act(() =>
    latest!.searchState.handleSearchInput({
      target: { value: 'no-such-entry' },
      nativeEvent: { isComposing: false },
    } as React.ChangeEvent<HTMLInputElement>),
  );
  expect(latest!.searchState.searchMatches).toEqual([]);
  const empty = makeAltKeyEvent('p', 'KeyP');
  act(() => latest!.searchState.handleSearchKeyDown(empty));
  expect(empty.preventDefault).not.toHaveBeenCalled();
});

it('restores history quotes into chips and sends commands with only their own context', async () => {
  const workspaceCwd = '/workspace/history-quote-restore';
  const historyQuote = createReplyQuote({
    messageId: 'assistant-history',
    text: 'History excerpt',
  })!;
  const expanded = expandPromptWithReplyQuotes([historyQuote], 'Why?');
  localStorage.setItem(
    getPromptHistoryStorageKey(workspaceCwd),
    JSON.stringify([expanded, '/context detail']),
  );
  const onSubmit = vi.fn();
  await mount(workspaceCwd, onSubmit);
  const draftQuote = createReplyQuote({
    messageId: 'assistant-draft-other',
    text: 'Unrelated draft quote',
  })!;
  act(() => {
    latest!.handle.addReplyQuote?.(draftQuote);
    latest!.setText('draft');
  });
  act(() => latest!.searchState.openHistorySearch());
  act(() =>
    latest!.searchState.handleSearchInput({
      target: { value: 'Why?' },
      nativeEvent: { isComposing: false },
    } as unknown as React.ChangeEvent<HTMLInputElement>),
  );
  const tab = {
    key: 'Tab',
    ctrlKey: false,
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
  act(() => latest!.searchState.handleSearchKeyDown(tab));
  expect(latest!.getText()).toBe('Why?');
  expect(latest!.handle.getReplyQuotes?.()).toEqual([historyQuote]);

  act(() => latest!.searchState.openHistorySearch());
  act(() =>
    latest!.searchState.handleSearchInput({
      target: { value: 'context detail' },
      nativeEvent: { isComposing: false },
    } as unknown as React.ChangeEvent<HTMLInputElement>),
  );
  const enter = {
    key: 'Enter',
    ctrlKey: false,
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
  act(() => latest!.searchState.handleSearchKeyDown(enter));
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0]![0]).toBe('/context detail');
  expect(onSubmit.mock.calls[0]![0]).not.toContain('qwen-quote://');
});
