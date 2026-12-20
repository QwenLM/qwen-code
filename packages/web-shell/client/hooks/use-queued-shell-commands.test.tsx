// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  useEditQueuedShellCommand,
  useQueuedShellCommands,
  type QueuedShellCommandEditor,
  type UseQueuedShellCommandsReturn,
} from './use-queued-shell-commands';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let latest: UseQueuedShellCommandsReturn | null = null;
let latestEdit: ((id: number) => void) | null = null;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function Harness({
  editorRef,
  onBeforeEdit,
}: {
  editorRef?: { current: QueuedShellCommandEditor | null };
  onBeforeEdit?: () => void;
}) {
  latest = useQueuedShellCommands();
  latestEdit = useEditQueuedShellCommand({
    remove: latest.remove,
    editorRef: editorRef ?? { current: null },
    onBeforeEdit: onBeforeEdit ?? (() => {}),
  });
  return null;
}

function mount(props: React.ComponentProps<typeof Harness> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<Harness {...props} />));
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  latest = null;
  latestEdit = null;
});

describe('useQueuedShellCommands', () => {
  it('publishes queued commands and keeps synchronous counts', () => {
    mount();
    expect(latest!.queuedCommands).toEqual([]);
    expect(latest!.getCount()).toBe(0);

    act(() => {
      latest!.enqueue('ls -la');
      latest!.enqueue('git status');
    });

    expect(latest!.getCount()).toBe(2);
    expect(latest!.queuedCommands.map((item) => item.command)).toEqual([
      'ls -la',
      'git status',
    ]);
    expect(latest!.queuedCommands.map((item) => item.id)).toEqual([1, 2]);
  });

  it('removes a single command without disturbing the rest', () => {
    mount();
    act(() => {
      latest!.enqueue('first');
      latest!.enqueue('second');
      latest!.enqueue('third');
    });
    const secondId = latest!.queuedCommands[1]!.id;

    act(() => {
      expect(latest!.remove(secondId)?.command).toBe('second');
    });

    expect(latest!.queuedCommands.map((item) => item.command)).toEqual([
      'first',
      'third',
    ]);
    expect(latest!.getCount()).toBe(2);
  });

  it('takes the batch in FIFO order and clears the visible queue', () => {
    mount();
    act(() => {
      latest!.enqueue('one');
      latest!.enqueue('two');
    });

    let taken: string[] = [];
    act(() => {
      taken = latest!.takeAll().map((item) => item.command);
    });

    expect(taken).toEqual(['one', 'two']);
    expect(latest!.queuedCommands).toEqual([]);
    expect(latest!.getCount()).toBe(0);
  });

  it('drops all commands and reports the dropped count', () => {
    mount();
    act(() => {
      latest!.enqueue('one');
      latest!.enqueue('two');
    });

    let dropped = 0;
    act(() => {
      dropped = latest!.dropAll();
    });

    expect(dropped).toBe(2);
    expect(latest!.queuedCommands).toEqual([]);
    expect(latest!.dropAll()).toBe(0);
  });

  it('fills an edited shell command back into the editor without executing', () => {
    const editor: QueuedShellCommandEditor = {
      isShellMode: vi.fn(() => true),
      saveCurrentDraftToHistory: vi.fn(),
      clear: vi.fn(),
      setText: vi.fn(),
      focus: vi.fn(),
    };
    const onBeforeEdit = vi.fn();
    const editorRef = { current: editor };
    mount({ editorRef, onBeforeEdit });
    act(() => {
      latest!.enqueue('git status');
    });
    const id = latest!.queuedCommands[0]!.id;

    act(() => latestEdit!(id));

    expect(onBeforeEdit).toHaveBeenCalledTimes(1);
    expect(editor.saveCurrentDraftToHistory).toHaveBeenCalledTimes(1);
    expect(editor.clear).toHaveBeenCalledTimes(1);
    const saveOrder = (
      editor.saveCurrentDraftToHistory as ReturnType<typeof vi.fn>
    ).mock.invocationCallOrder[0]!;
    const clearOrder = (editor.clear as ReturnType<typeof vi.fn>).mock
      .invocationCallOrder[0]!;
    const setTextOrder = (editor.setText as ReturnType<typeof vi.fn>).mock
      .invocationCallOrder[0]!;
    expect(saveOrder).toBeLessThan(clearOrder);
    expect(clearOrder).toBeLessThan(setTextOrder);
    expect(editor.setText).toHaveBeenCalledWith('git status');
    expect(editor.focus).toHaveBeenCalledTimes(1);
    expect(latest!.queuedCommands).toEqual([]);
  });

  it('keeps the queue intact when no editor is mounted', () => {
    const onBeforeEdit = vi.fn();
    mount({ editorRef: { current: null }, onBeforeEdit });
    act(() => {
      latest!.enqueue('git status');
    });
    const id = latest!.queuedCommands[0]!.id;

    act(() => latestEdit!(id));

    expect(onBeforeEdit).not.toHaveBeenCalled();
    expect(latest!.queuedCommands.map((item) => item.command)).toEqual([
      'git status',
    ]);
  });

  it('prefixes ! when editing while not in shell mode', () => {
    const editor: QueuedShellCommandEditor = {
      isShellMode: vi.fn(() => false),
      saveCurrentDraftToHistory: vi.fn(),
      clear: vi.fn(),
      setText: vi.fn(),
      focus: vi.fn(),
    };
    mount({ editorRef: { current: editor }, onBeforeEdit: vi.fn() });
    act(() => latest!.enqueue('ls -la'));
    const id = latest!.queuedCommands[0]!.id;

    act(() => latestEdit!(id));

    expect(editor.saveCurrentDraftToHistory).toHaveBeenCalledTimes(1);
    expect(editor.clear).toHaveBeenCalledTimes(1);
    expect(editor.setText).toHaveBeenCalledWith('!ls -la');
  });
});
