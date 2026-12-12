// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';
import { getPromptHistoryStorageKey } from './useInputHistory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

function Harness({
  atWorkspaceCwd,
  sessionId,
}: {
  atWorkspaceCwd: string;
  sessionId: string;
}) {
  latest = useComposerCore({
    onSubmit: vi.fn(),
    commands: [],
    editorTheme: {},
    atWorkspaceCwd,
    sessionId,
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

async function mount(workspaceCwd: string) {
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
