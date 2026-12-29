/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { EditorView } from '@codemirror/view';
import {
  act,
  createRef,
  forwardRef,
  useImperativeHandle,
  type ComponentProps,
} from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatEditor } from '../components/ChatEditor';
import type { ComposerIntegrations } from '../components/composer/composer-integrations';
import { I18nProvider } from '../i18n';
import { createReplyQuote } from '../utils/reply-quote';
import {
  createComposerMount,
  mockComposerPointerDevice,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../test/composerHarness';
import type { VoiceButtonHandle } from '../voice/VoiceButton';
import type { EditorHandle } from './useComposerCore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  unmountComposerMount();
  restoreComposerPointerDevice();
  localStorage.clear();
});

async function startSend(...args: Parameters<typeof mountDictation>) {
  const mounted = await mountDictation(...args);
  mounted.begin();
  return mounted;
}

it.each([
  { planMode: true },
  { currentMode: 'yolo' },
  { workflowMode: { requested: true, available: true, effective: true } },
  { workflowMode: { requested: true, available: false, effective: false } },
])('requires review for collapsed dictation in %j', async (props) => {
  const { directSend, insertVoice, onSubmit, onTranscriptInserted, ref } =
    await mountDictation(true, false, '', true, undefined, props);
  expect(directSend).toBeUndefined();
  act(() => insertVoice('transcript', { focus: false }));
  expect(ref.current!.getText()).toBe('transcript ');
  expect(onSubmit).not.toHaveBeenCalled();
  expect(onTranscriptInserted).toHaveBeenCalledOnce();
});

async function mountDictation(
  touch = false,
  enter = false,
  initial = 'draft',
  collapsed = false,
  seed?: (handle: EditorHandle) => void,
  initialProps?: Partial<ComponentProps<typeof ChatEditor>>,
) {
  mockComposerPointerDevice(touch);
  const { root, container } = createComposerMount();
  const ref = createRef<EditorHandle>();
  const onSubmit = vi.fn<ComponentProps<typeof ChatEditor>['onSubmit']>(
    () => true,
  );
  const onInputTextChange = vi.fn();
  const onTranscriptInserted = vi.fn();
  let resolve!: (text: string) => void;
  const result = new Promise<string>((done) => {
    resolve = done;
  });
  const flush = vi.fn(() => result);
  let active!: (recording: boolean) => void;
  let directSend: (() => void) | undefined;
  let insertVoice!: (text: string, options?: { focus?: boolean }) => void;
  const slot = document.createElement('div');
  const VoiceButton = forwardRef<
    VoiceButtonHandle,
    ComponentProps<NonNullable<ComposerIntegrations['VoiceButton']>>
  >(function VoiceButton({ onActiveChange, onSend, onInsert }, voiceRef) {
    active = onActiveChange!;
    directSend = onSend;
    insertVoice = onInsert;
    useImperativeHandle(voiceRef, () => ({
      flush,
      startHold: () => undefined,
    }));
    return null;
  });
  const render = async (
    props: Partial<ComponentProps<typeof ChatEditor>> = {},
  ) => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChatEditor
            ref={ref}
            commands={[]}
            onSubmit={onSubmit}
            onInputTextChange={onInputTextChange}
            visibleToolbarActions={['voice']}
            collapsedVoice={
              collapsed
                ? { voicePortalContainer: slot, onTranscriptInserted }
                : undefined
            }
            composerIntegrations={{ VoiceButton }}
            sessionId="one"
            atWorkspaceCwd="/first"
            {...props}
          />
        </I18nProvider>,
      );
    });
  };
  await render(initialProps);
  const send = container.querySelector<HTMLButtonElement>(
    '[data-web-shell-composer-submit]',
  )!;
  const editor = container.querySelector<HTMLElement>(
    '.cm-content, textarea[data-web-shell-composer-editor]',
  )!;
  act(() => {
    seed?.(ref.current!);
    ref.current!.setText(initial);
    active(true);
  });
  return {
    ref,
    send,
    editor,
    onSubmit,
    onInputTextChange,
    onTranscriptInserted,
    insertVoice,
    render,
    directSend,
    begin: () => {
      act(() => {
        if (collapsed) {
          directSend!();
        } else if (enter) {
          editor.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              bubbles: true,
              cancelable: true,
            }),
          );
        } else {
          send.click();
        }
        expect(flush).toHaveBeenCalledOnce();
        send.click();
      });
      expect(flush).toHaveBeenCalledOnce();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(send.disabled).toBe(true);
    },
    finish: async (text = ' transcript ') => {
      await act(async () => {
        active(false);
        resolve(text);
      });
      expect(flush).toHaveBeenCalledOnce();
    },
  };
}

describe.each([
  { name: 'CodeMirror', touch: false },
  { name: 'textarea', touch: true },
])('$name', ({ touch }) => {
  it('sends an unchanged draft exactly once', async () => {
    const { finish, onSubmit, ref } = await startSend(touch);
    await finish();
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('draft transcript');
    expect(ref.current!.getText()).toBe('');
  });

  it('appends after new edits without replacing a new selection or queueing', async () => {
    const { render, ref, editor, onSubmit, finish, send } = await startSend(
      touch,
      !touch,
    );
    await render({ isRunning: true });
    act(() => ref.current!.insertText(' next', { position: 'end' }));
    act(() => {
      if (editor instanceof HTMLTextAreaElement)
        editor.setSelectionRange(6, 10);
      else
        EditorView.findFromDOM(editor)!.dispatch({
          selection: { anchor: 6, head: 10 },
        });
    });
    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft next transcript ');
    act(() => {
      send.click();
      expect(onSubmit).toHaveBeenCalledOnce();
    });
    expect(onSubmit.mock.calls[0][0]).toBe('draft next transcript');
  });

  it('does not replace a selection made while waiting, even without a text edit', async () => {
    const { ref, editor, onSubmit, finish } = await startSend(touch);
    act(() => {
      if (editor instanceof HTMLTextAreaElement) editor.select();
      else
        EditorView.findFromDOM(editor)!.dispatch({
          selection: { anchor: 0, head: 5 },
        });
    });
    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft transcript ');
  });

  it('still asks for confirmation after editing back to the original text', async () => {
    const { ref, onSubmit, finish } = await startSend(touch);
    act(() => {
      ref.current!.setText('changed');
      ref.current!.setText('draft');
    });
    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft transcript ');
  });

  it('does not submit when adding a quote while waiting', async () => {
    const { ref, onSubmit, finish } = await startSend(touch);
    const quote = createReplyQuote({
      messageId: 'assistant-dictation-add',
      text: 'Added quote during dictation',
    })!;

    act(() => {
      ref.current!.addReplyQuote?.(quote);
    });
    expect(ref.current!.getReplyQuotes?.()).toEqual([quote]);

    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft transcript ');
    expect(ref.current!.getReplyQuotes?.()).toEqual([quote]);

    const removeButton = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-quotes] [data-reply-quote-chip] button:last-child',
    );
    expect(removeButton).not.toBeNull();
    act(() => removeButton!.click());
    expect(ref.current!.getReplyQuotes?.()).toEqual([]);
  });

  it('does not submit after adding then removing the only quote while waiting', async () => {
    const { ref, onSubmit, finish } = await startSend(touch);
    const quote = createReplyQuote({
      messageId: 'assistant-dictation-toggle',
      text: 'Toggled quote during dictation',
    })!;
    act(() => {
      ref.current!.addReplyQuote?.(quote);
    });
    const removeButton = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-quotes] [data-reply-quote-chip] button:last-child',
    );
    expect(removeButton).not.toBeNull();
    act(() => removeButton!.click());
    expect(ref.current!.getReplyQuotes?.()).toEqual([]);

    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft transcript ');
    expect(ref.current!.getReplyQuotes?.()).toEqual([]);
  });

  it('does not submit when removing a quote while waiting', async () => {
    const quote = createReplyQuote({
      messageId: 'assistant-dictation-remove',
      text: 'Removed quote during dictation',
    })!;
    const { ref, onSubmit, finish } = await startSend(
      touch,
      false,
      'draft',
      false,
      (handle) => handle.addReplyQuote?.(quote),
    );
    expect(ref.current!.getReplyQuotes?.()).toEqual([quote]);

    const removeButton = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-quotes] [data-reply-quote-chip] button:last-child',
    );
    expect(removeButton).not.toBeNull();
    act(() => removeButton!.click());
    expect(ref.current!.getReplyQuotes?.()).toEqual([]);

    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft transcript ');
    expect(ref.current!.getReplyQuotes?.()).toEqual([]);
  });
});

it.each([
  [
    'tag',
    (handle: EditorHandle) => handle.addTags([{ id: 'tag', value: 'ref' }]),
  ],
  [
    'image',
    (handle: EditorHandle) =>
      handle.restoreImages([{ data: 'YQ==', media_type: 'image/png' }]),
  ],
  [
    'file',
    (handle: EditorHandle) =>
      handle.restoreFiles([
        { name: 'a.txt', media_type: 'text/plain', text: 'a' },
      ]),
  ],
] as const)('retains a new %s and does not submit', async (_, change) => {
  const { ref, onSubmit, finish } = await startSend();
  act(() => change(ref.current!));
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('draft transcript ');
  expect(ref.current!.hasAttachments()).toBe(true);
});

it('does not execute a transcript when the user switches to shell input', async () => {
  const { editor, ref, onSubmit, finish } = await startSend(false, false, '');
  const view = EditorView.findFromDOM(editor)!;
  act(() => {
    view.state
      .facet(EditorView.inputHandler)
      .some((handler) =>
        handler(view, 0, 0, '!', () =>
          view.state.update({ changes: { from: 0, insert: '!' } }),
        ),
      );
  });
  expect(ref.current!.isShellMode()).toBe(true);
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('transcript ');
});

it.each([
  { currentMode: 'yolo' },
  { planMode: true },
  { workflowMode: { requested: true, available: true, effective: true } },
])('does not send after changing mode to %j', async (props) => {
  const { render, onSubmit, ref, finish } = await startSend();
  await render(props);
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('draft transcript ');
});

it.each([
  {
    field: 'requested',
    before: { requested: false, available: true, effective: false },
    after: { requested: true, available: true, effective: false },
  },
  {
    field: 'available',
    before: { requested: true, available: true, effective: false },
    after: { requested: true, available: false, effective: false },
  },
  {
    field: 'effective',
    before: { requested: true, available: true, effective: false },
    after: { requested: true, available: true, effective: true },
  },
])(
  'does not send when only workflow $field flips while waiting',
  async ({ before, after }) => {
    const { render, onSubmit, ref, finish } = await startSend(
      false,
      false,
      'draft',
      false,
      undefined,
      { workflowMode: before },
    );
    await render({ workflowMode: after });
    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft transcript ');
  },
);

it.each([
  { modeControlsDisabled: true, planControlsDisabled: false },
  { planControlsDisabled: true },
  { workflowModePending: true },
])(
  'withholds a final transcript while a mode change is pending (%j)',
  async (busy) => {
    const { render, send, onSubmit, ref, finish } = await startSend();
    await render(busy);
    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft transcript ');
    await render({
      modeControlsDisabled: false,
      planControlsDisabled: false,
      workflowModePending: false,
    });
    act(() => send.click());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0][0]).toBe('draft transcript');
  },
);

it.each([{ touch: false }, { touch: true }])(
  'clears the prepared insert boundary after a send that needed review ($touch)',
  async ({ touch }) => {
    const { render, editor, ref, onSubmit, finish, insertVoice } =
      await startSend(touch);
    await render({ isRunning: true });
    act(() => ref.current!.insertText(' next', { position: 'end' }));
    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('draft next transcript ');
    act(() => {
      if (editor instanceof HTMLTextAreaElement) {
        editor.setSelectionRange(0, 0);
      } else {
        EditorView.findFromDOM(editor)!.dispatch({ selection: { anchor: 0 } });
      }
    });
    await act(async () => {
      insertVoice('again');
    });
    expect(ref.current!.getText()).toBe('again draft next transcript ');
  },
);

const switches = [
  { sessionId: 'two' },
  { atWorkspaceCwd: '/other' },
  { composerScopeKey: 'other' },
];

it.each(switches)('isolates a replacement draft %j', async (props) => {
  const { render, ref, onSubmit, finish } = await startSend();
  await render(props);
  act(() => ref.current!.setText('other draft'));
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('other draft');
});

it.each(switches)(
  'does not send or insert when switching to %j and back',
  async (props) => {
    const { render, ref, onSubmit, finish } = await startSend();
    await render(props);
    await render();
    act(() => ref.current!.setText('returned'));
    await finish();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe('returned');
  },
);

it('does not deliver collapsed direct send to another scope in the same session', async () => {
  const { render, ref, onSubmit, finish } = await startSend(
    true,
    false,
    '',
    true,
  );
  await render({ composerScopeKey: 'other' });
  act(() => ref.current!.setText('other draft'));
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('other draft');
});

it('holds a collapsed direct send when a hidden draft arrives while waiting', async () => {
  const { ref, onSubmit, finish, onTranscriptInserted } = await startSend(
    true,
    false,
    '',
    true,
  );
  act(() => ref.current!.setText('hidden'));
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('hidden transcript ');
  expect(onTranscriptInserted).toHaveBeenCalledOnce();
});

it('holds a collapsed direct send when a whitespace-only draft arrives while waiting', async () => {
  const { ref, onSubmit, finish, onTranscriptInserted } = await startSend(
    true,
    false,
    '',
    true,
  );
  act(() => ref.current!.setText('   '));
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('   transcript ');
  expect(onTranscriptInserted).toHaveBeenCalledOnce();
});

it('reveals a collapsed transcript when submit becomes blocked while waiting', async () => {
  const { render, ref, onSubmit, finish, onTranscriptInserted } =
    await startSend(true, false, '', true);
  await render({ submitDisabled: true });
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('transcript ');
  expect(onTranscriptInserted).toHaveBeenCalledOnce();
});

it('holds a collapsed direct send when an attachment arrives while waiting', async () => {
  const { ref, onSubmit, finish, onTranscriptInserted } = await startSend(
    true,
    false,
    '',
    true,
  );
  act(() =>
    ref.current!.restoreImages([{ data: 'sent', media_type: 'image/png' }]),
  );
  await finish();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(ref.current!.getText()).toBe('transcript ');
  expect(onTranscriptInserted).toHaveBeenCalledOnce();
});

it.each(['!pwd', '！pwd', '/clear'])(
  'does not auto-submit a collapsed command transcript %s',
  async (command) => {
    const { ref, onSubmit, finish, onTranscriptInserted } = await startSend(
      true,
      false,
      '',
      true,
    );
    await finish(command);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(ref.current!.getText()).toBe(`${command} `);
    expect(onTranscriptInserted).toHaveBeenCalledOnce();
  },
);

it('ignores a mobile final arriving after unmount', async () => {
  const { onInputTextChange, onSubmit, finish } = await startSend(true);
  unmountComposerMount();
  onInputTextChange.mockClear();
  await finish();
  expect(onInputTextChange).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
});
