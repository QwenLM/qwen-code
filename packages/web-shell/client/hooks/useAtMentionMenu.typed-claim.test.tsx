// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { WebShellAtProvider } from '../customization';
import {
  useAtMentionMenu,
  type AtMentionWorkspaceActions,
} from './useAtMentionMenu';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type HookResult = ReturnType<typeof useAtMentionMenu>;

let latest: HookResult | null = null;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function makeView(doc: string): EditorView {
  return {
    state: EditorState.create({ doc, selection: { anchor: doc.length } }),
    dispatch: vi.fn(),
    focus: vi.fn(),
  } as unknown as EditorView;
}

function Harness({
  actions,
  providers,
}: {
  actions?: AtMentionWorkspaceActions;
  providers?: readonly WebShellAtProvider[];
}) {
  latest = useAtMentionMenu({
    viewRef: { current: null },
    disabledRef: { current: false },
    shellModeRef: { current: false },
    workspaceActionsRef: { current: actions },
    providers,
  });
  return null;
}

function mount({
  actions,
  providers,
}: {
  actions?: AtMentionWorkspaceActions;
  providers?: readonly WebShellAtProvider[];
}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness actions={actions} providers={providers} />);
  });
}

async function runDebounce() {
  await act(async () => {
    vi.advanceTimersByTime(150);
    await Promise.resolve();
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  latest = null;
  vi.useRealTimers();
});

describe('useAtMentionMenu typed query claims', () => {
  it('releases a custom typed-claim provider when the query stops matching', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [],
      truncated: false,
    });
    const search = vi
      .fn()
      .mockResolvedValue([
        { id: 'reviewer-1', label: 'reviewer', insertText: '@reviewer ' },
      ]);
    mount({
      actions: { listDirectory },
      providers: [
        {
          id: 'people',
          label: 'People',
          search,
          claimsTypedQuery: (query) => 'reviewer'.startsWith(query),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@rev')));
    await runDebounce();
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'people',
    });

    act(() => latest!.refreshForView(makeView('@src/')));
    await runDebounce();
    expect(latest!.state).toMatchObject({ selectedProviderId: 'files' });
  });

  it('keeps the custom provider while the extended query still matches', async () => {
    vi.useFakeTimers();
    const listDirectory = vi.fn().mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [],
      truncated: false,
    });
    const search = vi
      .fn()
      .mockResolvedValue([
        { id: 'reviewer-1', label: 'reviewer', insertText: '@reviewer ' },
      ]);
    mount({
      actions: { listDirectory },
      providers: [
        {
          id: 'people',
          label: 'People',
          search,
          claimsTypedQuery: (query) => 'reviewer'.startsWith(query),
        },
      ],
    });

    act(() => latest!.refreshForView(makeView('@rev')));
    await runDebounce();
    act(() => latest!.refreshForView(makeView('@review')));
    await runDebounce();
    expect(latest!.state).toMatchObject({
      level: 'items',
      selectedProviderId: 'people',
    });
    expect(listDirectory).not.toHaveBeenCalled();
  });
});
