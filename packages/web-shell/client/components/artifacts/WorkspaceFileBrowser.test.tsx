// @vitest-environment jsdom
import { FileTree } from '@pierre/trees';
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import {
  WorkspaceFileBrowser,
  type WorkspaceFileBrowserActions,
} from './WorkspaceFileBrowser';
import { WorkspaceFileReadError } from './workspace-file-edit';
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => {
  throw new Error('The shared browser must not import the daemon runtime');
});
vi.mock('react-resizable-panels', () => ({
  usePanelRef: () => ({ current: null }),
}));
vi.mock('../ui/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ResizablePanel: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ResizableHandle: () => null,
}));
type BrowserProps = ComponentProps<typeof WorkspaceFileBrowser>;
type ListDirectory = WorkspaceFileBrowserActions['listDirectory'];
const file = (name: string) => ({
  name,
  kind: 'file' as const,
  ignored: false,
});
const empty = { entries: [], truncated: false };
function pendingListing() {
  type Listing = Awaited<ReturnType<ListDirectory>>;
  let resolve!: (listing: Listing) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Listing>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
let root: Root | undefined;
let container: HTMLDivElement;
function tree(): FileTree {
  return vi.mocked(FileTree.prototype.render).mock.contexts.at(-1) as FileTree;
}
const upload = vi.fn();
async function mount(
  props: Partial<BrowserProps> = {},
  fileUploadEnabled = true,
) {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(FileTree.prototype, 'render');
  }
  await act(async () =>
    root!.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={{ fileUploadEnabled }}>
          <WorkspaceFileBrowser
            workspaceCwd="/workspace"
            actions={{
              listDirectory: async () => empty,
              uploadWorkspaceFile: upload,
            }}
            renderPreview={() => null}
            {...props}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    ),
  );
}
function button(text: string, parent: ParentNode = container) {
  return Array.from(parent.querySelectorAll('button')).find(
    (item) =>
      item.textContent === text || item.getAttribute('aria-label') === text,
  );
}
async function click(text: string, parent: ParentNode = container) {
  await act(async () => button(text, parent)!.click());
}
async function fileMenu(path: string) {
  const menu = tree().getComposition()!.contextMenu!;
  await act(async () =>
    menu.onOpen!(
      { path, kind: 'file', name: path },
      {
        anchorElement: container,
        anchorRect: new DOMRect(),
        close: () => menu.onClose?.(),
        restoreFocus: vi.fn(),
      },
    ),
  );
  return Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
}
function dispatch(type: string, files: File[]) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files },
  });
  act(() =>
    container
      .querySelector('[data-testid="workspace-file-sidebar"]')!
      .dispatchEvent(event),
  );
  return event.defaultPrevented;
}
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  vi.restoreAllMocks();
  upload.mockReset();
});
it('host disable overrides the available upload action', async () => {
  await mount({}, false);
  expect(dispatch('dragover', [new File(['x'], 'disabled.bin')])).toBe(true);
  expect(container.textContent).not.toContain('Drop files');
  expect(dispatch('drop', [new File(['x'], 'disabled.bin')])).toBe(true);
  expect(upload).not.toHaveBeenCalled();
  expect(container.querySelector('[role="progressbar"]')).toBeNull();
});
it('reports the advertised size limit through one polite status and allows dismissal', async () => {
  await mount({ maxUploadBytes: 2 * 1024 * 1024 });
  dispatch('drop', [
    new File([new Uint8Array(3 * 1024 * 1024)], 'large.bin'),
    new File([new Uint8Array(3 * 1024 * 1024)], 'other.bin'),
  ]);
  expect(upload).not.toHaveBeenCalled();
  expect(container.textContent).toContain('2 MiB');
  expect(container.textContent).toContain('large.bin');
  expect(container.textContent).toContain('other.bin');
  expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    'large.bin',
  );
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[role="progressbar"]')).toBeNull();
  act(() =>
    (
      container.querySelector('[aria-label="Dismiss"]') as HTMLButtonElement
    ).click(),
  );
  expect(container.textContent).not.toContain('large.bin');
});
it('reports overflow once with the skipped filename and count', async () => {
  await mount({ maxUploadBytes: 0 });
  dispatch(
    'drop',
    Array.from(
      { length: 102 },
      (_, index) => new File(['x'], `file-${index}.bin`),
    ),
  );
  expect(upload).not.toHaveBeenCalled();
  expect(container.textContent).toContain('file-100.bin');
  expect(container.textContent).toContain('2 more files');
  expect(container.textContent).not.toContain('file-101.bin');
  expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
it('keeps repeated spaces in the workspace name shown in the header', async () => {
  await mount({
    workspaceCwd: '/workspace/notes  draft',
    actions: {
      listDirectory: async () => empty,
      stat: vi.fn(),
      readFileBytes: vi.fn(),
    },
  });
  expect(container.querySelector('header span')!.textContent).toBe(
    'notes  draft',
  );
});
it('keeps repeated spaces in the selected file shown in the header', async () => {
  await mount({
    actions: {
      listDirectory: async () => ({
        entries: [file('notes  draft.md')],
        truncated: false,
      }),
    },
  });
  act(() => tree().getItem('notes  draft.md')!.select());
  const header = container.querySelector('header span')!;
  expect(header.textContent).toContain('notes  draft.md');
  expect(header.getAttribute('title')).toContain('notes  draft.md');
});
it('previews with only a listing and a display label, without host-only commands', async () => {
  const renderPreview = vi.fn((path: string) => <p>{path}</p>);
  await mount({
    workspaceCwd: '/Team/Project',
    actions: {
      listDirectory: async () => ({
        entries: [file('notes.md')],
        truncated: false,
      }),
    },
    renderPreview,
  });
  act(() => tree().getItem('notes.md')!.select());
  expect(renderPreview).toHaveBeenCalledWith('notes.md', false, 0);
  expect(container.querySelector('header span')!.textContent).toBe(
    '/Team/Project / notes.md',
  );
  expect(container.querySelector<HTMLElement>('header span')!.title).toBe(
    'notes.md',
  );
  for (const name of ['Source', 'New file', 'New folder', 'Edit file'])
    expect(button(name)).toBeUndefined();
  dispatch('dragover', [new File(['x'], 'disabled.bin')]);
  expect(container.textContent).not.toContain('Drop files');
  expect((await fileMenu('notes.md')).map((item) => item.textContent)).toEqual([
    'Copy relative path',
  ]);
});
it('keeps source, refresh, preview, reference, download and management actions for capable hosts', async () => {
  const onOpenPreview = vi.fn();
  const onReferenceFile = vi.fn();
  const renderPreview = vi.fn(() => null);
  const stat = vi.fn().mockRejectedValue(new Error('Download failed'));
  await mount({
    workspaceCwd: 'C:\\project',
    actions: {
      listDirectory: async () => ({
        entries: [
          file('notes.md'),
          { name: 'link', kind: 'symlink', ignored: false },
        ],
        truncated: false,
      }),
      stat,
      readFileBytes: vi.fn(),
      createFile: vi.fn(),
      createDirectory: vi.fn(),
      deleteWorkspaceFile: vi.fn(),
      deleteDirectory: vi.fn(),
    },
    onOpenPreview,
    onReferenceFile,
    renderPreview,
    edit: { read: vi.fn(), save: vi.fn() },
  });
  expect(button('Edit file')).toBeUndefined();
  act(() => tree().getItem('link')!.select());
  expect(button('Edit file')).toBeUndefined();
  expect(button('New file')).toBeDefined();
  expect(button('New folder')).toBeDefined();
  act(() => tree().getItem('notes.md')!.select());
  expect(button('Edit file')).toBeDefined();
  await click('Source');
  await click('Refresh');
  expect(renderPreview).toHaveBeenLastCalledWith('notes.md', true, 1);
  expect(container.querySelector<HTMLElement>('header span')!.title).toBe(
    'C:\\project\\notes.md',
  );
  for (const [name, handler] of [
    ['Preview', onOpenPreview],
    ['Reference', onReferenceFile],
    ['Download', stat],
  ] as const) {
    const items = await fileMenu('notes.md');
    expect(items.map((item) => item.textContent)).toContain(
      'Copy absolute path',
    );
    expect(items.map((item) => item.textContent)).toContain('Delete');
    await act(async () =>
      items.find((item) => item.textContent === name)!.click(),
    );
    expect(handler).toHaveBeenCalledWith('notes.md');
  }
  expect(container.querySelector('[role="alert"]')!.textContent).toBe(
    'Download failed',
  );
  const linkMenu = await fileMenu('link');
  expect(linkMenu.map((item) => item.textContent)).not.toContain('Delete');
});
it('appends only requested pages per expanded directory, retrying the failed cursor', async () => {
  const listDirectory = vi
    .fn<ListDirectory>()
    .mockResolvedValueOnce({
      entries: [{ name: 'src', kind: 'directory', ignored: false }],
      truncated: true,
      nextCursor: 'root-2',
    })
    .mockResolvedValueOnce({
      entries: [file('a')],
      truncated: true,
      nextCursor: 'src-2',
    })
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({
      entries: [file('a'), file('b')],
      truncated: true,
      nextCursor: 'src-3',
    })
    .mockResolvedValueOnce(empty)
    .mockResolvedValueOnce({ entries: [file('readme')], truncated: false });
  await mount({ actions: { listDirectory } });
  expect(listDirectory).toHaveBeenCalledTimes(1);
  const src = tree().getItem('src/');
  if (!src || !('expand' in src)) throw new Error('Expected a directory');
  await act(async () => src.expand());
  expect(listDirectory).toHaveBeenCalledTimes(2);
  const group = container.querySelector('[role="group"][aria-label="src"]')!;
  await click('Load more', group);
  expect(group.querySelector('[role="alert"]')!.textContent).toBe(
    'Unavailable',
  );
  expect(tree().getItem('src/a')).not.toBeNull();
  await click('Try again', group);
  expect(tree().getVisibleCount()).toBe(3);
  expect(tree().getItem('src/b')).not.toBeNull();
  await click('Load more', group);
  expect(container.textContent).not.toContain('Empty folder');
  await click('Load more');
  expect(
    listDirectory.mock.calls.map(([path, options]) => [path, options?.cursor]),
  ).toEqual([
    ['.', undefined],
    ['src', undefined],
    ['src', 'src-2'],
    ['src', 'src-2'],
    ['src', 'src-3'],
    ['.', 'root-2'],
  ]);
  expect(tree().getItem('readme')).not.toBeNull();
  expect(tree().getItem('src/a')).not.toBeNull();
  expect(container.querySelector('[role="group"]')).toBeNull();
});
it('keeps uploads and deletions made while the next page is loading', async () => {
  const page = pendingListing();
  const listDirectory = vi
    .fn<ListDirectory>()
    .mockResolvedValueOnce({
      entries: [file('old')],
      truncated: true,
      nextCursor: 'two',
    })
    .mockReturnValueOnce(page.promise);
  const deleteWorkspaceFile = vi.fn().mockResolvedValue(undefined);
  upload.mockResolvedValue({ path: 'new' });
  await mount({
    actions: {
      listDirectory,
      uploadWorkspaceFile: upload,
      deleteWorkspaceFile,
    },
  });
  await click('Load more');
  const items = await fileMenu('old');
  await act(async () =>
    items.find((item) => item.textContent === 'Delete')!.click(),
  );
  await click('Delete file', document.querySelector('[role="alertdialog"]')!);
  expect(deleteWorkspaceFile).toHaveBeenCalledWith('old');
  expect(tree().getItem('old')).toBeNull();
  await act(async () => {
    dispatch('drop', [new File(['x'], 'new')]);
  });
  expect(tree().getItem('new')).not.toBeNull();
  await act(async () =>
    page.resolve({ entries: [file('old'), file('extra')], truncated: false }),
  );
  expect(tree().getItem('new')).not.toBeNull();
  expect(tree().getItem('old')).toBeNull();
  expect(tree().getItem('extra')).not.toBeNull();
  expect(listDirectory).toHaveBeenCalledTimes(2);
});
it('keeps pagination available when filtering finds no matches on the first page', async () => {
  const listDirectory = vi
    .fn<ListDirectory>()
    .mockResolvedValueOnce({
      entries: [file('a')],
      truncated: true,
      nextCursor: 'two',
    })
    .mockResolvedValueOnce({ entries: [file('b')], truncated: false });
  await mount({ actions: { listDirectory } });
  act(() => tree().setSearch('b'));
  expect(container.textContent).toContain('No matches in loaded paths');
  await click('Load more');
  expect(tree().getSearchMatchingPaths()).toEqual(['b']);
  expect(container.textContent).not.toContain('No matches in loaded paths');
});
it('does not report a count or an empty folder for an incomplete listing without a cursor', async () => {
  await mount({
    actions: { listDirectory: async () => ({ entries: [], truncated: true }) },
  });
  const notice = container.querySelector('[role="group"]')!;
  expect(notice.textContent).toBe('Files: Folder listing is incomplete');
  expect(notice.querySelector('button')).toBeNull();
});
it('cancels a page, ignores its late success and retries without restarting the listing', async () => {
  const late = pendingListing();
  const listDirectory = vi
    .fn<ListDirectory>()
    .mockResolvedValueOnce({
      entries: [file('first')],
      truncated: true,
      nextCursor: 'two',
    })
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ entries: [file('second')], truncated: false });
  await mount({ actions: { listDirectory } });
  await click('Load more');
  expect(button('Load more')).toBeUndefined();
  await click('cancel');
  expect(container.textContent).toContain('Request cancelled.');
  expect(listDirectory.mock.calls[1]![1]?.signal?.aborted).toBe(true);
  await click('Try again');
  expect(listDirectory.mock.calls[2]![1]?.cursor).toBe('two');
  await act(async () =>
    late.resolve({ entries: [file('late')], truncated: true }),
  );
  expect(tree().getItem('late')).toBeNull();
  expect(tree().getItem('first')).not.toBeNull();
  expect(tree().getItem('second')).not.toBeNull();
  expect(container.querySelector('[role="group"]')).toBeNull();
});
it('invalidates old pages on refresh and old previews even when replacement providers share a label', async () => {
  const stale = pendingListing();
  const pending = pendingListing();
  const listDirectory = vi
    .fn<ListDirectory>()
    .mockResolvedValueOnce({
      entries: [file('old')],
      truncated: true,
      nextCursor: 'two',
    })
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(pending.promise);
  await mount({ actions: { listDirectory } });
  act(() => tree().getItem('old')!.select());
  await click('Load more');
  await click('Refresh');
  expect(listDirectory.mock.calls[1]![1]?.signal?.aborted).toBe(true);
  expect(listDirectory.mock.calls[2]![1]?.cursor).toBeUndefined();
  expect(tree().getItem('old')).toBeNull();
  await act(async () => stale.reject(new Error('late page')));
  expect(button('cancel')).toBeDefined();
  const renderPreview = vi.fn(() => null);
  await mount({ actions: { listDirectory: async () => empty }, renderPreview });
  expect(listDirectory.mock.calls[2]![1]?.signal?.aborted).toBe(true);
  await act(async () => pending.reject(new Error('late root')));
  expect(renderPreview).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain('Empty folder');
});
it('keeps the tree mounted across localized display-label changes and clears stale editing state when edit disappears', async () => {
  const listDirectory = vi.fn<ListDirectory>(async () => ({
    entries: [file('notes.txt')],
    truncated: false,
  }));
  const actions = { listDirectory };
  const edit = {
    read: vi.fn(async () => ({ text: 'hello', hash: 'h1' })),
    save: vi.fn(async () => ({ hash: 'h2' })),
  };
  await mount({ workspaceCwd: 'Workspace', actions, edit });
  act(() => tree().getItem('notes.txt')!.select());
  await click('Edit file');
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')).not.toBeNull(),
  );
  await mount({ workspaceCwd: '工作区', actions, edit });
  expect(listDirectory).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await mount({ workspaceCwd: '工作区', actions, edit: undefined });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await mount({ workspaceCwd: '工作区', actions, edit });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it('hides edit for known oversized files and clears it after a terminal invalid read', async () => {
  const listDirectory = vi.fn<ListDirectory>(async () => ({
    entries: [file('big.txt'), file('bin.dat')],
    truncated: false,
  }));
  const stat = vi.fn(async (path: string) => ({
    kind: 'file' as const,
    sizeBytes: path === 'big.txt' ? 262145 : 2,
    modifiedMs: 0,
  }));
  const edit = {
    draftKey: 'browser-readonly-paths',
    read: vi.fn(async (path: string) => {
      if (path === 'bin.dat') throw new WorkspaceFileReadError('invalid');
      return { text: 'ok', hash: 'h1' };
    }),
    save: vi.fn(async () => ({ hash: 'h2' })),
  };
  await mount({
    workspaceCwd: '/workspace',
    actions: { listDirectory, stat },
    edit,
  });
  act(() => tree().getItem('big.txt')!.select());
  await vi.waitFor(() => expect(button('Edit file')).toBeUndefined());
  act(() => tree().getItem('bin.dat')!.select());
  await vi.waitFor(() => expect(button('Edit file')).toBeDefined());
  await click('Edit file');
  await vi.waitFor(() =>
    expect(
      document.querySelector('[role="dialog"] [role="alert"]')?.textContent,
    ).toContain('Only valid UTF-8 text files can be edited.'),
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(button('Try again', dialog)).toBeUndefined();
  await click('Close', dialog);
  await vi.waitFor(() => expect(button('Edit file')).toBeUndefined());
  await click('Refresh');
  await vi.waitFor(() => expect(button('Edit file')).toBeDefined());
});
it('leaves whitespace-only Escape to the drawer and clears non-empty filters', async () => {
  await mount({
    actions: {
      listDirectory: async () => ({
        entries: [file('notes.txt')],
        truncated: false,
      }),
    },
  });
  const input = container.querySelector<HTMLInputElement>(
    'input[data-workspace-file-filter]',
  );
  expect(input).not.toBeNull();
  const setValue = (value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const dispatchEscape = () => {
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input!.dispatchEvent(event);
    });
    return event;
  };

  setValue('   ');
  expect(dispatchEscape().defaultPrevented).toBe(false);
  expect(input!.value).toBe('   ');
  setValue('notes');
  expect(dispatchEscape().defaultPrevented).toBe(true);
  expect(input!.value).toBe('');
});
