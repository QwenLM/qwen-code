/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  parseReplyQuotesFromMessage,
  type ReplyQuote,
} from '../../utils/reply-quote';
import { getBlockedSideTaskCloseMessage } from './side-task-draft-recovery';
import {
  useSideTaskFirstSubmit,
  type SideTaskDraftState,
} from './side-task-first-submit';

vi.mock('../../i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

type TestImage = { media_type: string; data: string };
type TestFile = { media_type: string; name: string; text: string };
const images: TestImage[] = [{ media_type: 'image/png', data: 'abc' }];
const files: TestFile[] = [
  { media_type: 'text/plain', name: 'a.txt', text: 'notes' },
];

function handoff() {
  const draft: SideTaskDraftState = {
    pending: {
      sessionId: 'child',
      text: 'question',
      images,
      files,
      choices: { model: 'model', mode: 'auto' },
      metadata: { inputAnnotations: [] },
    },
  };
  let renderedText = '';
  let renderedQuotes: ReplyQuote[] = [];
  let currentImages: TestImage[] = [];
  let currentFiles: TestFile[] = [];
  const editor = {
    getText: () => renderedText,
    getReplyQuotes: vi.fn(() => renderedQuotes),
    getImages: () => currentImages,
    getFiles: () => currentFiles,
    getTags: vi.fn(() => []),
    getInlineTags: vi.fn(() => []),
    getInputAnnotations: vi.fn(() => []),
    isShellMode: vi.fn(() => false),
    hasAttachments: vi.fn(
      () => currentImages.length > 0 || currentFiles.length > 0,
    ),
    editShellCommand: vi.fn((command: string) => {
      renderedText = command;
      renderedQuotes = [];
      currentImages = [];
      currentFiles = [];
    }),
    clearText: vi.fn(),
    clearAttachments: vi.fn(() => {
      currentImages = [];
      currentFiles = [];
    }),
    setText: vi.fn((text: string) => {
      const parsed = parseReplyQuotesFromMessage(text);
      renderedText = parsed.body;
      renderedQuotes = parsed.quotes;
    }),
    restoreImages: vi.fn((next: readonly TestImage[]) => {
      currentImages = [...currentImages, ...next];
    }),
    restoreFiles: vi.fn((next: readonly TestFile[]) => {
      currentFiles = [...currentFiles, ...next];
    }),
    restoreInputAnnotations: vi.fn(),
  };
  const actions = {
    setModel: vi.fn().mockResolvedValue(undefined),
    setReasoningEffort: vi.fn(),
    setWorkflowMode: vi.fn(),
  };
  const options = {
    draft,
    sessionId: 'child',
    blocked: false,
    actions,
    editorRef: { current: editor },
    submit: vi.fn(),
    allowedModes: ['auto'],
    setMode: vi.fn().mockResolvedValue(true),
    executionMode: 'default',
    planMode: false,
    reportError: vi.fn(),
  };
  const run = () =>
    renderHook(
      () =>
        useSideTaskFirstSubmit({ ...options } as unknown as Parameters<
          typeof useSideTaskFirstSubmit
        >[0]),
      { wrapper: StrictMode },
    );
  return { options, run, editor };
}

it('keeps text changed while admission is pending', async () => {
  const { options, run, editor } = handoff();
  options.submit.mockImplementation(
    (_text: string, _images: unknown, _files: unknown, commit?: () => void) => {
      editor.setText('typed while waiting');
      commit?.();
      return false;
    },
  );
  await act(async () => {
    run();
  });
  expect(options.submit).toHaveBeenCalledOnce();
  expect(editor.clearText).not.toHaveBeenCalled();
  expect(editor.clearAttachments).not.toHaveBeenCalled();
});

it('keeps files added while admission is pending', async () => {
  const { options, run, editor } = handoff();
  const added = { media_type: 'text/plain', name: 'b.txt', text: 'more' };
  options.submit.mockImplementation(
    (_text: string, _images: unknown, _files: unknown, commit?: () => void) => {
      editor.restoreFiles([...files, added]);
      commit?.();
      return false;
    },
  );
  await act(async () => {
    run();
  });
  expect(options.submit).toHaveBeenCalledOnce();
  expect(editor.clearText).not.toHaveBeenCalled();
  expect(editor.clearAttachments).not.toHaveBeenCalled();
});

it('keeps reply quotes added while admission is pending', async () => {
  const { options, run, editor } = handoff();
  const quote: ReplyQuote = { messageId: 'q1', text: 'quoted' };
  options.submit.mockImplementation(
    (_text: string, _images: unknown, _files: unknown, commit?: () => void) => {
      editor.getReplyQuotes.mockReturnValue([quote]);
      commit?.();
      return false;
    },
  );
  await act(async () => {
    run();
  });
  expect(options.submit).toHaveBeenCalledOnce();
  expect(editor.clearText).not.toHaveBeenCalled();
  expect(editor.clearAttachments).not.toHaveBeenCalled();
});

it.each([
  ['shell mode', 'isShellMode', [true]],
  [
    'composer tags',
    'getTags',
    [{ id: 'file:@a', kind: 'file', value: 'a', serialized: '@a' }],
  ],
  [
    'inline tags',
    'getInlineTags',
    [{ id: 'file:@a', kind: 'file', value: 'a', serialized: '@a' }],
  ],
  [
    'input annotations',
    'getInputAnnotations',
    [
      {
        start: 0,
        end: 4,
        text: 'note',
        reference: { id: 'r1' },
      },
    ],
  ],
] as const)(
  'keeps %s changed while admission is pending',
  async (_label, method, next) => {
    const { options, run, editor } = handoff();
    options.submit.mockImplementation(
      (
        _text: string,
        _images: unknown,
        _files: unknown,
        commit?: () => void,
      ) => {
        editor[method].mockReturnValue(next as never);
        commit?.();
        return false;
      },
    );
    await act(async () => {
      run();
    });
    expect(options.submit).toHaveBeenCalledOnce();
    expect(editor.clearText).not.toHaveBeenCalled();
    expect(editor.clearAttachments).not.toHaveBeenCalled();
  },
);

it('restores an unmounted preparation handoff without resending', async () => {
  const { options, run, editor } = handoff();
  const setting = Promise.withResolvers<void>();
  options.actions.setModel.mockReturnValue(setting.promise);
  options.draft.pending!.text = 'echo first';
  options.draft.pending!.images = undefined;
  options.draft.pending!.files = undefined;
  options.draft.pending!.metadata = {
    shellMode: true,
    inputAnnotations: [],
  };
  let view: ReturnType<typeof run>;
  await act(async () => {
    view = run();
  });
  expect(editor.editShellCommand).toHaveBeenCalledWith('echo first', {
    focus: false,
    suppressHistory: true,
  });
  expect(options.draft.preparing).toBe(true);
  view!.unmount();
  expect(options.draft.restore).toMatchObject({
    text: 'echo first',
    metadata: { shellMode: true, inputAnnotations: [] },
  });
  expect(options.draft.pending).toBeUndefined();
  expect(getBlockedSideTaskCloseMessage(options.draft, false)).toBeUndefined();
  let second: ReturnType<typeof run>;
  await act(async () => {
    second = run();
  });
  expect(editor.editShellCommand).toHaveBeenNthCalledWith(2, 'echo first', {
    focus: false,
    suppressHistory: true,
  });
  expect(editor.restoreInputAnnotations).toHaveBeenCalledWith([]);
  expect(options.draft.restore).toBeUndefined();
  expect(options.draft.pending).toBeUndefined();
  expect(options.draft.preparing).toBe(false);
  expect(getBlockedSideTaskCloseMessage(options.draft, false)).toBeUndefined();
  second!.unmount();
  await act(async () => {
    run();
  });
  expect(editor.editShellCommand).toHaveBeenCalledTimes(2);
  expect(options.submit).not.toHaveBeenCalled();
  expect(options.actions.setModel).toHaveBeenCalledOnce();
  await act(async () => {
    setting.resolve();
    await Promise.resolve();
  });
  expect(options.draft.preparing).toBe(false);
});

it('does not overwrite or duplicate restored content on remount', async () => {
  const { options, run, editor } = handoff();
  const setting = Promise.withResolvers<void>();
  options.actions.setModel.mockReturnValue(setting.promise);
  let first: ReturnType<typeof run>;
  await act(async () => {
    first = run();
  });
  expect(editor.getText()).toBe('question');
  expect(editor.getImages?.()).toEqual(images);
  expect(editor.getFiles?.()).toEqual(files);
  const setTextCalls = editor.setText.mock.calls.length;
  const restoreImageCalls = editor.restoreImages.mock.calls.length;
  const restoreFileCalls = editor.restoreFiles.mock.calls.length;
  first!.unmount();
  await act(async () => {
    run();
  });
  expect(editor.setText).toHaveBeenCalledTimes(setTextCalls);
  expect(editor.restoreImages).toHaveBeenCalledTimes(restoreImageCalls);
  expect(editor.restoreFiles).toHaveBeenCalledTimes(restoreFileCalls);
  expect(editor.getImages?.()).toEqual(images);
  expect(editor.getFiles?.()).toEqual(files);
  await act(async () => {
    setting.resolve();
    await Promise.resolve();
  });
});

it('restores missing attachments without overwriting restored text', async () => {
  const { options, run, editor } = handoff();
  const setting = Promise.withResolvers<void>();
  options.actions.setModel.mockReturnValue(setting.promise);
  let first: ReturnType<typeof run>;
  await act(async () => {
    first = run();
  });
  const setTextCalls = editor.setText.mock.calls.length;
  first!.unmount();
  editor.clearAttachments();
  await act(async () => {
    run();
  });
  expect(editor.setText).toHaveBeenCalledTimes(setTextCalls);
  expect(editor.restoreImages).toHaveBeenLastCalledWith(images);
  expect(editor.restoreFiles).toHaveBeenLastCalledWith(files);
  expect(editor.getImages?.()).toEqual(images);
  expect(editor.getFiles?.()).toEqual(files);
  await act(async () => {
    setting.resolve();
    await Promise.resolve();
  });
});

it('preserves input typed while a restored draft waits to reconnect', async () => {
  const { options, run, editor } = handoff();
  const setting = Promise.withResolvers<void>();
  options.actions.setModel.mockReturnValue(setting.promise);
  let first: ReturnType<typeof run>;
  await act(async () => {
    first = run();
  });
  first!.unmount();
  editor.setText('typed while disconnected');
  const setTextCalls = editor.setText.mock.calls.length;
  await act(async () => {
    run();
  });
  expect(editor.getText()).toBe('typed while disconnected');
  expect(editor.setText).toHaveBeenCalledTimes(setTextCalls);
  expect(options.draft.restore).toBeUndefined();
  expect(options.submit).not.toHaveBeenCalled();
  await act(async () => {
    setting.resolve();
    await Promise.resolve();
  });
});

it('adjusts restored annotations for a reply-quote body', async () => {
  const { options, run, editor } = handoff();
  const setting = Promise.withResolvers<void>();
  options.actions.setModel.mockReturnValue(setting.promise);
  const quoted =
    '> [Quoted reply](qwen-quote://v1/abc)\n> quoted body\n\nquestion';
  const offset = parseReplyQuotesFromMessage(quoted).bodyStartOffset;
  options.draft.pending!.text = quoted;
  options.draft.pending!.images = undefined;
  options.draft.pending!.files = undefined;
  options.draft.pending!.metadata = {
    inputAnnotations: [
      {
        start: offset,
        end: offset + 8,
        text: 'question',
        reference: { id: 'r1' },
      },
    ] as never,
  };
  let first: ReturnType<typeof run>;
  await act(async () => {
    first = run();
  });
  expect(editor.getText()).toBe('question');
  expect(editor.setText).toHaveBeenCalledTimes(1);
  first!.unmount();
  const annotationCalls = editor.restoreInputAnnotations.mock.calls.length;
  await act(async () => {
    run();
  });
  expect(editor.setText).toHaveBeenCalledTimes(1);
  expect(editor.restoreInputAnnotations).toHaveBeenCalledTimes(
    annotationCalls + 1,
  );
  expect(editor.restoreInputAnnotations).toHaveBeenLastCalledWith([
    expect.objectContaining({ start: 0, end: 8, text: 'question' }),
  ]);
  await act(async () => {
    setting.resolve();
    await Promise.resolve();
  });
});

it('notifies listeners and clears preparing when the restore stays unconsumed', async () => {
  const { options, run } = handoff();
  const setting = Promise.withResolvers<void>();
  options.actions.setModel.mockReturnValue(setting.promise);
  const listener = vi.fn();
  options.draft.listeners = new Set([listener]);
  let view: ReturnType<typeof run>;
  await act(async () => {
    view = run();
  });
  view!.unmount();
  expect(options.draft.restore).toBeDefined();
  await act(async () => {
    await Promise.resolve();
  });
  expect(listener).toHaveBeenCalledOnce();
  expect(options.draft.preparing).toBe(false);
  expect(getBlockedSideTaskCloseMessage(options.draft, false)).toBeUndefined();
  setting.resolve();
  await act(async () => {
    await Promise.resolve();
  });
});

it('does not clear the detached editor when commit fires after unmount', async () => {
  const { options, run, editor } = handoff();
  let capturedCommit: (() => void) | undefined;
  options.submit.mockImplementation(
    (_text: string, _images: unknown, _files: unknown, commit?: () => void) => {
      capturedCommit = commit;
      return false;
    },
  );
  const view = run();
  await act(async () => {});
  expect(capturedCommit).toBeDefined();
  view.unmount();
  act(() => capturedCommit?.());
  expect(editor.clearText).not.toHaveBeenCalled();
  expect(editor.clearAttachments).not.toHaveBeenCalled();
});
