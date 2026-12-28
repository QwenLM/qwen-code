// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { WebShellComposerTag } from '../customization';
import {
  useAtMentionMenu,
  type AtMentionEditor,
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
  shellMode,
  shellKind,
  actions,
  view,
  getTouchEditor,
  onUploadRequest,
}: {
  shellMode: boolean;
  shellKind?: 'bash' | 'powershell' | 'cmd';
  actions: AtMentionWorkspaceActions;
  view?: EditorView | null;
  getTouchEditor?: () => AtMentionEditor | null;
  onUploadRequest?: () => void;
}) {
  const shellModeRef = useRef(shellMode);
  shellModeRef.current = shellMode;
  latest = useAtMentionMenu({
    viewRef: { current: view ?? null },
    getTouchEditor,
    disabledRef: { current: false },
    shellModeRef,
    shellKind,
    workspaceActionsRef: { current: actions },
    onUploadRequest,
  });
  return null;
}

function mount(
  props: Omit<React.ComponentProps<typeof Harness>, 'actions'> & {
    actions: AtMentionWorkspaceActions;
  },
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<Harness shellKind="bash" {...props} />));
}

async function runDebounce() {
  await act(async () => {
    vi.advanceTimersByTime(150);
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  container?.remove();
  latest = null;
});

const listDirectory = vi.fn();

afterEach(() => {
  listDirectory.mockReset();
});

function directoryListing() {
  listDirectory.mockResolvedValue({
    kind: 'list',
    path: '.',
    entries: [
      { name: 'docs', kind: 'directory', ignored: false },
      { name: 'my file.txt', kind: 'file', ignored: false },
    ],
    truncated: false,
  });
}

describe('useAtMentionMenu shell mode path completion', () => {
  it('hides non-path providers and the upload item in shell mode', async () => {
    vi.useFakeTimers();
    directoryListing();
    const onUploadRequest = vi.fn();
    const view = makeView('@');
    mount({
      shellMode: true,
      actions: {
        listDirectory,
        listSessionReferences: async () => [],
        currentSessionId: 'session-1',
      },
      view,
      onUploadRequest,
    });
    act(() => latest!.refreshForView(view));
    expect(latest!.state?.providers.map((provider) => provider.id)).toEqual([
      'files',
    ]);

    act(() => latest!.enterCategory(0));
    await runDebounce();

    expect(latest!.state?.items.map((item) => item.id)).toEqual([
      'current:.',
      'dir:docs',
      'file:my file.txt',
    ]);
    expect(onUploadRequest).not.toHaveBeenCalled();

    const fileIndex = latest!.state!.items.findIndex(
      (item) => item.id === 'file:my file.txt',
    );
    act(() => expect(latest!.accept(fileIndex)).toBe(true));
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: "'my file.txt' " },
      selection: { anchor: 14 },
      scrollIntoView: true,
    });
  });

  it('inserts a bare relative path with no AI tag for safe workspace files', async () => {
    vi.useFakeTimers();
    const view = makeView('@App');
    const searchWorkspaceFiles = vi
      .fn()
      .mockResolvedValue(['packages/web-shell/client/App.tsx']);
    const prepareFileReference = vi.fn();
    mount({
      shellMode: true,
      actions: {
        searchWorkspaceFiles,
        prepareFileReference,
        listDirectory,
      },
      view,
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    expect(latest!.state?.selectedProviderId).toBe('files');
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: {
        from: 0,
        to: 4,
        insert: 'packages/web-shell/client/App.tsx ',
      },
      selection: { anchor: 34 },
      scrollIntoView: true,
    });
    expect(view.focus).toHaveBeenCalled();
    expect(prepareFileReference).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
  });

  it('single-quotes shell-unsafe paths, including glob results without targetPath', async () => {
    vi.useFakeTimers();
    const view = makeView('@my');
    const globWorkspace = vi.fn().mockResolvedValue({
      matches: ['notes/my file.txt'],
    });
    mount({
      shellMode: true,
      actions: { globWorkspace },
      view,
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    expect(latest!.state?.items.map((item) => item.label)).toEqual([
      'notes/my file.txt',
    ]);
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 3, insert: "'notes/my file.txt' " },
      selection: { anchor: 20 },
      scrollIntoView: true,
    });
  });

  it('inserts directory paths instead of descending into them', async () => {
    vi.useFakeTimers();
    directoryListing();
    const view = makeView('@');
    mount({
      shellMode: true,
      actions: { listDirectory },
      view,
    });

    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    const directoryIndex = latest!.state?.items.findIndex(
      (item) => item.id === 'dir:docs',
    );
    expect(directoryIndex).toBeGreaterThanOrEqual(0);
    act(() => expect(latest!.accept(directoryIndex)).toBe(true));

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: 'docs/' },
      selection: { anchor: 5 },
      scrollIntoView: true,
    });
    expect(latest!.state).toBeNull();
  });

  it('preserves leading and trailing spaces from targetPath and glob insert text', async () => {
    vi.useFakeTimers();
    listDirectory.mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [{ name: ' lead.ts', kind: 'file', ignored: false }],
      truncated: false,
    });
    const view = makeView('@');
    mount({
      shellMode: true,
      actions: { listDirectory },
      view,
    });
    act(() => latest!.refreshForView(view));
    act(() => latest!.enterCategory(0));
    await runDebounce();
    const leadIndex = latest!.state!.items.findIndex(
      (item) => item.id === 'file: lead.ts',
    );
    act(() => expect(latest!.accept(leadIndex)).toBe(true));
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 1, insert: "' lead.ts' " },
      selection: { anchor: 11 },
      scrollIntoView: true,
    });

    act(() => root?.unmount());
    container?.remove();
    vi.useFakeTimers();
    const trailView = makeView('@trail');
    mount({
      shellMode: true,
      actions: {
        globWorkspace: vi.fn().mockResolvedValue({ matches: ['trail.ts '] }),
      },
      view: trailView,
    });
    act(() => latest!.refreshForView(trailView));
    await runDebounce();
    act(() => expect(latest!.accept(0)).toBe(true));
    expect(trailView.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 6, insert: "'trail.ts ' " },
      selection: { anchor: 12 },
      scrollIntoView: true,
    });
  });

  it('quotes paths for the daemon shell kind passed by the composer', async () => {
    vi.useFakeTimers();
    const view = makeView('@it');
    mount({
      shellMode: true,
      shellKind: 'cmd',
      actions: {
        globWorkspace: vi.fn().mockResolvedValue({
          matches: ["src/it's a note.md"],
        }),
      },
      view,
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 0, to: 3, insert: `"src/it's a note.md" ` },
      selection: { anchor: 21 },
      scrollIntoView: true,
    });
  });

  it('closes without inserting cmd paths with paired %VAR% expansion', async () => {
    vi.useFakeTimers();
    const view = makeView('@100');
    mount({
      shellMode: true,
      shellKind: 'cmd',
      actions: {
        globWorkspace: vi.fn().mockResolvedValue({
          matches: ['reports/100%TEMP%.txt'],
        }),
      },
      view,
    });

    act(() => latest!.refreshForView(view));
    await runDebounce();
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
  });

  it('discards a prepared file reference that resolves after shell mode turns on', async () => {
    vi.useFakeTimers();
    listDirectory.mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [{ name: 'notes.ts', kind: 'file', ignored: false }],
      truncated: false,
    });
    const deferred = Promise.withResolvers<WebShellComposerTag>();
    const prepareFileReference = vi.fn(() => deferred.promise);
    const onFileReferenceDiscarded = vi.fn();
    const replace = vi.fn();
    const actions: AtMentionWorkspaceActions = {
      listDirectory,
      prepareFileReference,
      onFileReferenceDiscarded,
    };
    const touchEditor: AtMentionEditor = {
      getText: () => '@',
      getRevision: () => 1,
      isCurrent: () => true,
      replace,
    };
    mount({
      shellMode: false,
      actions,
      getTouchEditor: () => touchEditor,
    });
    act(() => {
      expect(latest!.refreshForTextarea('@', 1, 1, true)).toBe(true);
    });
    const filesIndex =
      latest!.state?.providers.findIndex(
        (provider) => provider.id === 'files',
      ) ?? -1;
    expect(filesIndex).toBeGreaterThanOrEqual(0);
    act(() => expect(latest!.enterCategory(filesIndex)).toBe(true));
    await runDebounce();
    const itemIndex =
      latest!.state?.items.findIndex((item) => item.label === 'notes.ts') ?? -1;
    expect(itemIndex).toBeGreaterThanOrEqual(0);
    act(() => expect(latest!.accept(itemIndex)).toBe(true));
    expect(prepareFileReference).toHaveBeenCalledTimes(1);
    expect(latest!.state).toBeNull();

    act(() => {
      root!.render(
        <Harness
          shellMode
          shellKind="bash"
          actions={actions}
          getTouchEditor={() => touchEditor}
        />,
      );
    });
    await act(async () => {
      deferred.resolve({
        id: 'snapshot',
        kind: 'file',
        value: 'notes.ts',
        metadata: { contents: 'selected bytes' },
      });
      await deferred.promise;
    });

    expect(replace).not.toHaveBeenCalled();
    expect(onFileReferenceDiscarded).toHaveBeenCalledTimes(1);
    expect(touchEditor.getText()).toBe('@');
  });

  it('does not restore upload query text after shell mode turns on', async () => {
    vi.useFakeTimers();
    listDirectory.mockResolvedValue({
      kind: 'list',
      path: '.',
      entries: [{ name: 'notes.ts', kind: 'file', ignored: false }],
      truncated: false,
    });
    let text = '@';
    const replace = vi.fn(
      ({
        from,
        to = from,
        insert,
      }: {
        from: number;
        to?: number;
        insert: string;
      }) => {
        text = text.slice(0, from) + insert + text.slice(to);
      },
    );
    const touchEditor: AtMentionEditor = {
      getText: () => text,
      getRevision: () => 1,
      isCurrent: () => true,
      replace,
    };
    let restore: (() => void) | undefined;
    const onUploadRequest = vi.fn((_dir: string, cb?: () => void) => {
      restore = cb;
    });
    const actions: AtMentionWorkspaceActions = { listDirectory };
    mount({
      shellMode: false,
      actions,
      getTouchEditor: () => touchEditor,
      onUploadRequest,
    });
    act(() => {
      expect(latest!.refreshForTextarea('@', 1, 1, true)).toBe(true);
    });
    const filesIndex =
      latest!.state?.providers.findIndex(
        (provider) => provider.id === 'files',
      ) ?? -1;
    expect(filesIndex).toBeGreaterThanOrEqual(0);
    act(() => expect(latest!.enterCategory(filesIndex)).toBe(true));
    await runDebounce();
    const uploadIndex =
      latest!.state?.items.findIndex((item) => item.kind === 'upload') ?? -1;
    expect(uploadIndex).toBeGreaterThanOrEqual(0);
    act(() => expect(latest!.accept(uploadIndex)).toBe(true));
    expect(onUploadRequest).toHaveBeenCalledTimes(1);
    expect(restore).toBeTypeOf('function');
    expect(replace).toHaveBeenCalledTimes(1);
    expect(text).toBe('');

    act(() => {
      root!.render(
        <Harness
          shellMode
          shellKind="bash"
          actions={actions}
          getTouchEditor={() => touchEditor}
          onUploadRequest={onUploadRequest}
        />,
      );
    });
    act(() => restore!());

    expect(replace).toHaveBeenCalledTimes(1);
    expect(text).toBe('');
  });

  it('uses the same plain path insertion for the touch textarea editor', async () => {
    vi.useFakeTimers();
    const getText = vi.fn(() => '@App');
    const onReplace = vi.fn();
    const touchEditor: AtMentionEditor = {
      getText,
      getRevision: () => 1,
      isCurrent: () => true,
      replace: onReplace,
    };
    mount({
      shellMode: true,
      actions: {
        searchWorkspaceFiles: vi
          .fn()
          .mockResolvedValue(['packages/web-shell/client/App.tsx']),
        listDirectory,
      },
      getTouchEditor: () => touchEditor,
    });

    act(() => {
      expect(latest!.refreshForTextarea('@', 1, 1, true)).toBe(true);
      expect(latest!.refreshForTextarea('@App', 4, 4)).toBe(true);
    });
    await runDebounce();
    expect(latest!.state?.items).toHaveLength(1);
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(onReplace).toHaveBeenCalledWith({
      from: 0,
      to: 4,
      insert: 'packages/web-shell/client/App.tsx ',
      focus: true,
    });
    expect(latest!.state).toBeNull();
  });

  it('closes without inserting when the recorded range is stale', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = makeView('@App');
    mount({
      shellMode: true,
      actions: {
        searchWorkspaceFiles: vi.fn().mockResolvedValue(['src/App.tsx']),
      },
      view,
    });
    act(() => latest!.refreshForView(view));
    await runDebounce();
    expect(latest!.state?.items).toHaveLength(1);

    (view as unknown as { state: EditorState }).state = EditorState.create({
      doc: '@A',
      selection: { anchor: 2 },
    });
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      '[@mention] stale insertion range',
      expect.objectContaining({ from: 0, to: 4, docLength: 2 }),
    );
    warn.mockRestore();
    expect(vi.isMockFunction(console.warn)).toBe(false);
  });

  it('closes without inserting when the recorded range no longer starts with @', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = makeView('@App');
    mount({
      shellMode: true,
      actions: {
        searchWorkspaceFiles: vi.fn().mockResolvedValue(['src/App.tsx']),
      },
      view,
    });
    act(() => latest!.refreshForView(view));
    await runDebounce();

    (view as unknown as { state: EditorState }).state = EditorState.create({
      doc: 'xApp',
      selection: { anchor: 4 },
    });
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
    expect(warn).toHaveBeenCalledWith('[@mention] stale insertion text', {
      from: 0,
      to: 4,
    });
    warn.mockRestore();
    expect(vi.isMockFunction(console.warn)).toBe(false);
  });

  it('closes without inserting when a stale non-path item is accepted in shell mode', async () => {
    vi.useFakeTimers();
    directoryListing();
    const onUploadRequest = vi.fn();
    const actions = {
      listDirectory,
      listSessionReferences: async () => [],
      currentSessionId: 'session-1',
    };
    const view = makeView('@');
    mount({ shellMode: false, actions, view, onUploadRequest });
    act(() => latest!.refreshForView(view));
    const filesIndex = latest!.state!.providers.findIndex(
      (provider) => provider.id === 'files',
    );
    act(() => expect(latest!.enterCategory(filesIndex)).toBe(true));
    await runDebounce();
    expect(latest!.state?.items[0]?.kind).toBe('upload');

    act(() =>
      root!.render(
        <Harness
          shellMode
          shellKind="bash"
          actions={actions}
          view={view}
          onUploadRequest={onUploadRequest}
        />,
      ),
    );
    act(() => expect(latest!.accept(0)).toBe(true));

    expect(view.dispatch).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
  });

  it('does not swallow Enter while shell-mode scoped-package loading has no items', () => {
    vi.useFakeTimers();
    const view = makeView('npm install @scope/pkg');
    mount({
      shellMode: true,
      actions: {
        searchWorkspaceFiles: vi.fn(() => new Promise<string[]>(() => {})),
      },
      view,
    });
    act(() => expect(latest!.refreshForView(view)).toBe(true));
    expect(latest!.state?.loading).toBe(true);
    expect(latest!.state?.items).toEqual([]);
    act(() => expect(latest!.accept()).toBe(false));
  });

  it('does not swallow Enter while shell-mode loading retains previous-query items', async () => {
    vi.useFakeTimers();
    const searchWorkspaceFiles = vi
      .fn()
      .mockResolvedValueOnce(['src/App.tsx'])
      .mockImplementationOnce(() => new Promise<string[]>(() => {}));
    const view = makeView('@App');
    mount({
      shellMode: true,
      actions: { searchWorkspaceFiles, listDirectory },
      view,
    });
    act(() => latest!.refreshForView(view));
    await runDebounce();
    expect(latest!.state?.items).toHaveLength(1);

    (view as unknown as { state: EditorState }).state = EditorState.create({
      doc: '@Appx',
      selection: { anchor: 5 },
    });
    act(() => latest!.refreshForView(view));
    await runDebounce();
    expect(latest!.state?.loading).toBe(true);
    expect(latest!.state?.items).toHaveLength(1);
    act(() => expect(latest!.accept()).toBe(false));
  });

  it('keeps shell-mode @ completion closed when no shell capability is advertised', () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const searchWorkspaceFiles = vi.fn().mockResolvedValue(['x&calc&y.txt']);
    mount({
      shellMode: true,
      shellKind: undefined,
      actions: { searchWorkspaceFiles, listDirectory },
      view,
    });
    act(() => expect(latest!.refreshForView(view)).toBe(false));
    expect(latest!.state).toBeNull();
    expect(searchWorkspaceFiles).not.toHaveBeenCalled();
  });

  it('closes a stale shell-mode menu without inserting when the shell capability is missing', async () => {
    vi.useFakeTimers();
    const view = makeView('@App');
    const actions = {
      searchWorkspaceFiles: vi.fn().mockResolvedValue(['src/App.tsx']),
    };
    mount({ shellMode: true, actions, view });
    act(() => latest!.refreshForView(view));
    await runDebounce();
    expect(latest!.state?.items).toHaveLength(1);

    act(() =>
      root!.render(
        <Harness
          shellMode
          shellKind={undefined}
          actions={actions}
          view={view}
        />,
      ),
    );
    act(() => expect(latest!.accept(0)).toBe(true));
    expect(view.dispatch).not.toHaveBeenCalled();
    expect(latest!.state).toBeNull();
  });

  it('reads the latest shell capability from a refresh closure captured before it arrived', () => {
    vi.useFakeTimers();
    const view = makeView('@');
    const actions = { listDirectory };
    mount({ shellMode: true, shellKind: undefined, actions, view });
    const staleRefresh = latest!.refreshForView;
    act(() =>
      root!.render(
        <Harness shellMode shellKind="bash" actions={actions} view={view} />,
      ),
    );
    act(() => expect(staleRefresh(view)).toBe(true));
    expect(latest!.state?.providers.map((provider) => provider.id)).toEqual([
      'files',
    ]);
  });

  it('resets the shared listDirectory mock between tests', () => {
    expect(listDirectory).not.toHaveBeenCalled();
    expect(listDirectory.getMockImplementation()).toBeUndefined();
  });
});
