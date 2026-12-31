// @vitest-environment jsdom

import { EditorView } from '@codemirror/view';
import { act, createRef, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getComposerDraftStorageKey,
  type EditorHandle,
} from '../hooks/useComposerCore';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { ChatEditor } from './ChatEditor';
import { encodeManagedInput } from './managed/managed-input';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const text =
  'id\tname\tnote\r\n001\t 蓝色 \t"first\r\nsecond"\r\n002\t=2+2\t\r\n';
const ref = createRef<EditorHandle>();
const onSubmit =
  vi.fn<NonNullable<ComponentProps<typeof ChatEditor>['onSubmit']>>();
let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;

function draw(props: Partial<ComponentProps<typeof ChatEditor>> = {}) {
  act(() =>
    root.render(
      <WebShellPortalRootContext.Provider value={portal}>
        <I18nProvider language="en">
          <ChatEditor
            ref={ref}
            commands={[]}
            onSubmit={onSubmit}
            currentModel="qwen"
            currentMode="default"
            showChatWidthToggle={false}
            {...props}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
}
function mount(
  touch = false,
  props: Partial<ComponentProps<typeof ChatEditor>> = {},
) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: touch && query === TOUCH_COMPOSER_QUERY,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  container = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(container, portal);
  root = createRoot(container);
  draw(props);
}
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  portal.remove();
  onSubmit.mockClear();
  vi.unstubAllGlobals();
});
function editor() {
  return container.querySelector<HTMLElement>(
    '.cm-content,textarea[data-web-shell-composer-editor]',
  )!;
}
function select(start: number, end = start) {
  const el = editor();
  act(() => {
    el.focus();
    if (el instanceof HTMLTextAreaElement) el.setSelectionRange(start, end);
    else
      EditorView.findFromDOM(el)!.dispatch({
        selection: { anchor: start, head: end },
      });
  });
}
function paste(value = text, files: File[] = []) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      types: ['text/plain'],
      items: [],
      files,
      getData: (type: string) => (type === 'text/plain' ? value : ''),
    },
  });
  act(() => {
    (
      portal.querySelector('[data-web-shell-expanded-editor] textarea') ??
      editor()
    ).dispatchEvent(event);
  });
  return event;
}
function dialog() {
  return portal.querySelector('[data-web-shell-table-paste]');
}
function choose(action: 'text' | 'table') {
  act(() =>
    dialog()!
      .querySelector<HTMLButtonElement>(`[data-paste-action="${action}"]`)!
      .click(),
  );
}

describe.each([false, true])('table paste (touch=%s)', (touch) => {
  it('defers the decision, preserves the caret and sends real TSV via the Managed encoder', async () => {
    const onAttachmentPreview = vi.fn();
    mount(touch, { onAttachmentPreview });
    act(() => ref.current!.setText('abc'));
    select(1);
    expect(paste().defaultPrevented).toBe(true);
    expect(dialog()?.textContent).toContain('3 rows × 3 columns');
    expect(dialog()?.querySelectorAll('td')).toHaveLength(9);
    expect(dialog()?.textContent).toContain('001');
    expect(ref.current!.hasAttachments()).toBe(false);
    act(() => ref.current!.submit());
    expect(onSubmit).not.toHaveBeenCalled();
    if (!touch) document.getSelection()?.collapse(dialog()!, 0);
    choose('table');
    if (!touch) {
      const selection = document.getSelection()!;
      expect(
        EditorView.findFromDOM(editor())!.posAtDOM(
          selection.focusNode!,
          selection.focusOffset,
        ),
      ).toBe(1);
    }
    expect(ref.current!.getText()).toBe('abc');
    expect(ref.current!.getTextBeforeCaret?.()).toBe('a');
    const title = container.querySelector<HTMLButtonElement>(
      'button[title="pasted-table.tsv"]',
    )!;
    act(() => title.click());
    expect(onAttachmentPreview).toHaveBeenCalledWith({
      name: 'pasted-table.tsv',
      mimeType: 'text/tab-separated-values',
      text,
    });
    paste();
    choose('table');
    expect(onSubmit).not.toHaveBeenCalled();
    act(() => ref.current!.submit());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const [draft, images, files] = onSubmit.mock.calls[0]!;
    const names = ['pasted-table.tsv', 'pasted-table (1).tsv'];
    expect(files).toEqual(
      names.map((name) => ({
        name,
        text,
        media_type: 'text/tab-separated-values',
        size: new TextEncoder().encode(text).length,
      })),
    );
    expect(await encodeManagedInput(draft, images, files)).toEqual([
      { type: 'input_text', text: 'abc' },
      ...names.map((name) => ({
        type: 'input_file',
        name,
        text,
        mime_type: 'text/tab-separated-values',
      })),
    ]);
  });
  it('escapes control and bidi characters in the preview only', () => {
    mount(touch);
    const spoofed = 'Name\tFile\nAlice\t\u202etxt.exe';
    expect(paste(spoofed).defaultPrevented).toBe(true);
    expect(dialog()?.textContent).toContain('\\u202etxt.exe');
    expect(dialog()?.textContent).not.toContain('\u202e');
    choose('table');
    act(() => ref.current!.submit());
    expect(onSubmit.mock.calls[0]![2]![0]!.text).toBe(spoofed);
  });
  it('cancels on Escape and can paste inline with editor newlines at the original caret', async () => {
    mount(touch);
    act(() => ref.current!.setText('abc'));
    select(1);
    paste();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(dialog()).toBeNull();
    expect(ref.current!.getTextBeforeCaret?.()).toBe('a');
    expect(ref.current!.getText()).toBe('abc');
    paste();
    choose('text');
    expect(ref.current!.getText()).toBe(
      'a' + text.replaceAll('\r\n', '\n') + 'bc',
    );
    expect(ref.current!.hasAttachments()).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it('preserves plain folding and never replaces a selection with a table', () => {
    mount(touch);
    const big = 'a\tb\n'.repeat(200);
    paste(big);
    choose('text');
    act(() => ref.current!.submit());
    expect(onSubmit.mock.calls[0]![2]).toEqual([
      expect.objectContaining({
        name: 'a b a b a b a b a b a b….txt',
        media_type: 'text/plain',
        text: big,
      }),
    ]);
    act(() => ref.current!.setText('old'));
    select(0, 2);
    paste();
    expect(dialog()).toBeNull();
    expect(ref.current!.hasAttachments()).toBe(false);
  });
});

it('closes the typing undo step before native touch insertion', () => {
  mount(true);
  act(() => ref.current!.setText('abc'));
  const textarea = editor() as HTMLTextAreaElement;
  act(() => textarea.focus());
  textarea.setSelectionRange(2, 2);
  const plain = text.replace(/\r\n?/g, '\n');
  const calls: unknown[][] = [];
  const exec = vi.fn((command: string, ...args: unknown[]) => {
    calls.push([
      command,
      ...args,
      textarea.selectionStart,
      textarea.selectionEnd,
    ]);
    if (command === 'selectAll') {
      textarea.setSelectionRange(0, textarea.value.length);
    } else if (command === 'insertText') {
      textarea.setRangeText(
        plain,
        textarea.selectionStart,
        textarea.selectionEnd,
        'end',
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  });
  const descriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');
  Object.defineProperty(document, 'execCommand', {
    value: exec,
    configurable: true,
  });
  try {
    paste();
    choose('text');
  } finally {
    if (descriptor) Object.defineProperty(document, 'execCommand', descriptor);
    else Reflect.deleteProperty(document, 'execCommand');
  }
  expect(calls).toEqual([
    ['selectAll', 2, 2],
    ['insertText', false, plain, 2, 2],
  ]);
});

it.each(['text', 'table', 'cancel'] as const)(
  'restores the expanded textarea on %s',
  async (choice) => {
    mount(true);
    act(() => ref.current!.setText('abc'));
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Expand editor"]')!
        .click(),
    );
    const expanded = portal.querySelector<HTMLTextAreaElement>(
      '[data-web-shell-expanded-editor] textarea',
    )!;
    expanded.setSelectionRange(1, 1);
    expect(paste().defaultPrevented).toBe(true);
    expect(dialog()).not.toBeNull();
    expanded.setSelectionRange(0, 0);
    if (choice === 'cancel') {
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    } else choose(choice);
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    const inserted = choice === 'text' ? text.replaceAll('\r\n', '\n') : '';
    expect(document.activeElement).toBe(expanded);
    expect(expanded.value).toBe(`a${inserted}bc`);
    expect(expanded.selectionStart).toBe(1 + inserted.length);
    expect(ref.current!.hasAttachments()).toBe(choice === 'table');
  },
);

it.each(['text', 'table'] as const)(
  'persists a confirmed %s paste after history recall',
  (choice) => {
    const sessionId = `s3-recall-${choice}`;
    mount(false, { sessionId });
    act(() => ref.current!.setText('recall'));
    act(() => ref.current!.submit());
    act(() => ref.current!.setText('parked'));
    act(() => {
      editor().dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          code: 'ArrowUp',
          bubbles: true,
        }),
      );
    });
    expect(ref.current!.getText()).toBe('recall');
    paste('a\tb\n1\t2');
    choose(choice);
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(
      localStorage.getItem(getComposerDraftStorageKey(sessionId, undefined)!),
    ).toBe(choice === 'text' ? 'recalla\tb\n1\t2' : 'recall');
  },
);

it('leaves auto-inserted mention triggers to the ordinary paste handler', () => {
  mount();
  act(() => ref.current!.setText('data'));
  act(() => ref.current!.insertText('@'));
  expect(ref.current!.getText()).toBe('data @');
  paste('a\tb\n1\t2');
  expect(dialog()).toBeNull();
  expect(ref.current!.getText()).toBe('data @a\tb\n1\t2');
});

it('keeps restored text TSVs expandable even without preview support', () => {
  mount();
  act(() =>
    ref.current!.restoreFiles([
      {
        name: 'budget.tsv',
        media_type: 'text/tab-separated-values',
        text: 'a\tb\n1\t2',
      },
    ]),
  );
  const button = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent === 'Show inline',
  );
  act(() => button!.click());
  expect(ref.current!.getText()).toBe('a\tb\n1\t2');
  expect(ref.current!.hasAttachments()).toBe(false);
});

it('does not intercept attachments-off, mixed clipboard, commands or shell mode', () => {
  mount(false, { attachmentsEnabled: false });
  paste();
  expect(dialog()).toBeNull();
  draw();
  act(() => ref.current!.setText(''));
  paste(text, [new File(['bitmap'], 'a.png', { type: 'image/png' })]);
  expect(dialog()).toBeNull();
  act(() => ref.current!.setText('/help '));
  paste();
  expect(dialog()).toBeNull();
  act(() => ref.current!.editShellCommand('pwd'));
  expect(ref.current!.isShellMode()).toBe(true);
  paste();
  expect(dialog()).toBeNull();
  expect(ref.current!.hasAttachments()).toBe(false);
});
it('discards pending choices on session, scope, capability or draft changes', () => {
  mount();
  for (const next of [
    { sessionId: 'B' },
    { sessionId: 'B', composerScopeKey: 'other' },
    { sessionId: 'B', composerScopeKey: 'other', attachmentsEnabled: false },
  ]) {
    paste();
    expect(dialog()).not.toBeNull();
    draw(next);
    expect(dialog()).toBeNull();
    expect(ref.current!.hasAttachments()).toBe(false);
  }
  draw();
  paste();
  act(() => ref.current!.setText('updated'));
  choose('table');
  expect(ref.current!.hasAttachments()).toBe(false);
  expect(ref.current!.getText()).toBe('updated');
});

it.each([
  [false, 50],
  [true, 8],
] as const)(
  'limits drops with managedFileMenu=%s to %i MiB',
  async (managedFileMenu, mib) => {
    const onImageIngestionNotice = vi.fn();
    mount(false, { managedFileMenu, onImageIngestionNotice });
    const file = (name: string, size: number) =>
      Object.defineProperty(new File(['x'], name), 'size', { value: size });
    const size = mib * 1024 * 1024;
    const files = [
      file('at.csv', size),
      file('over.csv', size + 1),
      file('large.png', 8 * 1024 * 1024 + 1),
    ];
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: { types: ['Files'], files },
    });
    await act(async () => {
      editor().dispatchEvent(drop);
    });
    act(() => ref.current!.submit());
    expect(onSubmit.mock.calls[0]?.[2]).toMatchObject([
      { name: 'at.csv', size },
    ]);
    expect(onImageIngestionNotice).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('2'),
    );
  },
);

it.each([
  [4096, '4096 B', 'Split'],
  [12 * 1024 * 1024, '12 MiB', 'too large to attach'],
] as const)(
  'explains the file routes at %i bytes without performing an upload',
  (maxBytes, limit, advice) => {
    const client = { uploadWorkspaceFile: vi.fn() };
    mount(false, {
      managedFileMenu: true,
      fileUploadTarget: { targetKey: 'scoped', client, maxBytes },
    });
    const file = new File(['PK\0'], 'sample.xlsx');
    Object.defineProperty(file, 'size', { value: 10 * 1024 * 1024 });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { types: ['Files'], files: [file] },
    });
    act(() => {
      editor().dispatchEvent(event);
    });
    const info = portal.querySelector(
      '[data-web-shell-drop-choice-dialog]',
    )?.textContent;
    expect(info).toContain(limit);
    expect(info).toContain('Managed: UTF-8');
    expect(info).toContain('8 MiB per file');
    expect(info).toContain('8 MiB per encoded message');
    expect(info).toContain('Excel');
    expect(info).toContain(advice);
    expect(client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(ref.current!.hasAttachments()).toBe(false);
  },
);
