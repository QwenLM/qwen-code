/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { EditorHandle } from '../hooks/useComposerCore';
import type { WebShellComposerTag } from '../customization';
import { replyQuote } from '../test/replyQuoteHelper';
import {
  buildComposerPrompt,
  createInputAnnotationsFromComposerTags,
} from './composerTag';
import { restoreQueuedPromptsIntoEditor } from './queued-prompt-editor-restore';
import { expandPromptWithReplyQuotes } from './reply-quote';

const previewTag: WebShellComposerTag = {
  id: 'preview:cta',
  kind: 'preview-selection',
  label: '<button> Save changes',
  value: '#save',
  metadata: { previewUrl: 'http://localhost:4000/' },
  serialized:
    '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save`\n',
  removable: true,
};

function createEditor(
  initialText = '',
  existingTags: WebShellComposerTag[] = [],
) {
  let currentText = initialText;
  const editor = {
    getText: () => currentText,
    setText: vi.fn((text: string) => {
      currentText = text;
    }),
    insertText: vi.fn(),
    addTags: vi.fn(),
    getTags: vi.fn(() => existingTags),
    removeTag: vi.fn(),
    clear: vi.fn(),
    submit: vi.fn(),
    focus: vi.fn(),
    restoreInputAnnotations: vi.fn(),
    restoreReplyQuotes: vi.fn(),
    restoreImages: vi.fn(),
    restoreFiles: vi.fn(),
    saveCurrentDraftToHistory: vi.fn(),
    hasAttachments: vi.fn(() => false),
    hasInput: vi.fn(() => Boolean(currentText.trim())),
    isShellMode: vi.fn(() => false),
    editShellCommand: vi.fn(),
    retryLast: vi.fn(),
    selectFollowupChip: vi.fn(() => false),
    retainDraftDuringSessionCreation: vi.fn(),
  } as unknown as EditorHandle;
  return { editor, getText: () => currentText };
}

function fileAnnotation(promptText: string, shift = 0) {
  const fileText = '@report.md';
  const fileStart = promptText.indexOf(fileText) + shift;
  return {
    type: 'reference',
    start: fileStart,
    end: fileStart + fileText.length,
    text: fileText,
    reference: {
      id: 'file:report.md',
      kind: 'file',
      value: 'report.md',
    },
  } as never;
}

it('restores queued preview selections as removable tags instead of raw markup', () => {
  const { editor, getText } = createEditor();
  const promptText = buildComposerPrompt('Check @report.md', [previewTag]);
  const previewAnnotations = createInputAnnotationsFromComposerTags(
    promptText,
    [previewTag],
  );
  const inputAnnotations = [...previewAnnotations, fileAnnotation(promptText)];
  const restored = restoreQueuedPromptsIntoEditor({
    editor,
    prompts: [
      {
        id: 1,
        text: promptText,
        inputAnnotations,
        payloadCompleteness: 'complete',
      },
    ],
    restoredPromptIds: new Set(),
  });

  expect(restored).toBe(true);
  expect(getText()).toBe('Check @report.md');
  expect(getText()).not.toContain('[Web Preview Element]');
  expect(editor.restoreInputAnnotations).toHaveBeenCalledWith([
    expect.objectContaining({
      start: 6,
      end: 16,
      text: '@report.md',
      reference: expect.objectContaining({ id: 'file:report.md' }),
    }),
  ]);
  expect(editor.addTags).toHaveBeenCalledWith(
    [
      expect.objectContaining({
        id: 'preview:cta',
        kind: 'preview-selection',
        label: '<button> Save changes',
        value: '#save',
        metadata: { previewUrl: 'http://localhost:4000/' },
        removable: true,
      }),
    ],
    { placement: 'top' },
  );
  expect(editor.restoreInputAnnotations).not.toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.objectContaining({
        reference: expect.objectContaining({ kind: 'preview-selection' }),
      }),
    ]),
  );
});

it('keeps preview markup when the composer already holds the maximum preview tags', () => {
  const existingTags = Array.from({ length: 10 }, (_, index) => ({
    ...previewTag,
    id: `preview:${index}`,
    value: `#element-${index}`,
    serialized: `[Web Preview Element]\n#element-${index}`,
  }));
  const { editor, getText } = createEditor('', existingTags);
  const promptText = buildComposerPrompt('Check this', [previewTag]);
  const inputAnnotations = createInputAnnotationsFromComposerTags(promptText, [
    previewTag,
  ]);
  restoreQueuedPromptsIntoEditor({
    editor,
    prompts: [
      {
        id: 1,
        text: promptText,
        inputAnnotations,
        payloadCompleteness: 'complete',
      },
    ],
    restoredPromptIds: new Set(),
  });

  expect(getText()).toContain('[Web Preview Element]');
  expect(editor.addTags).not.toHaveBeenCalled();
  expect(editor.restoreInputAnnotations).toHaveBeenCalledWith([
    expect.objectContaining({
      reference: expect.objectContaining({ kind: 'preview-selection' }),
    }),
  ]);
});

it('rebases restored annotations after a reply quote plus preview block', () => {
  const { editor, getText } = createEditor();
  const promptText = buildComposerPrompt('Check @report.md', [previewTag]);
  const quotedPrompt = expandPromptWithReplyQuotes(
    [replyQuote('q-report', 'Quoted excerpt')],
    promptText,
  );
  const shift = quotedPrompt.length - promptText.length;
  const previewAnnotations = createInputAnnotationsFromComposerTags(
    promptText,
    [previewTag],
  );
  const inputAnnotations = [
    ...previewAnnotations.map((annotation) => ({
      ...annotation,
      start: annotation.start + shift,
      end: annotation.end + shift,
    })),
    fileAnnotation(promptText, shift),
  ];
  restoreQueuedPromptsIntoEditor({
    editor,
    prompts: [
      {
        id: 1,
        text: quotedPrompt,
        inputAnnotations,
        payloadCompleteness: 'complete',
      },
    ],
    restoredPromptIds: new Set(),
  });

  expect(getText()).toBe('Check @report.md');
  expect(editor.restoreInputAnnotations).toHaveBeenCalledWith([
    expect.objectContaining({
      start: 6,
      end: 16,
      text: '@report.md',
    }),
  ]);
});

it('normalizes the separator when a preview block follows another tag', () => {
  const { editor, getText } = createEditor();
  const fileTag: WebShellComposerTag = {
    id: 'file:report.md',
    kind: 'file',
    label: 'report.md',
    value: '@report.md',
    serialized: '@report.md',
    removable: true,
  };
  const promptText = buildComposerPrompt('Check this', [fileTag, previewTag]);
  const inputAnnotations = createInputAnnotationsFromComposerTags(promptText, [
    fileTag,
    previewTag,
  ]);
  restoreQueuedPromptsIntoEditor({
    editor,
    prompts: [
      {
        id: 1,
        text: promptText,
        inputAnnotations,
        payloadCompleteness: 'complete',
      },
    ],
    restoredPromptIds: new Set(),
  });

  expect(getText()).toBe('@report.md\nCheck this');
  expect(editor.restoreInputAnnotations).toHaveBeenCalledWith([
    expect.objectContaining({
      start: 0,
      end: 10,
      text: '@report.md',
    }),
  ]);
});

it('accepts the queued prompt that fits while keeping an overflowing prompt as markup', () => {
  const existingTags = Array.from({ length: 9 }, (_, index) => ({
    ...previewTag,
    id: `existing:${index}`,
    value: `#existing-${index}`,
    serialized: `[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: \`#existing-${index}\`\n- Element: <div> · bounds=1,2 80x32\n`,
  }));
  const secondTag: WebShellComposerTag = {
    ...previewTag,
    id: 'preview:second',
    value: '#save-two',
    serialized:
      '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#save-two`\n- Element: <button> · bounds=1,2 80x32\n',
  };
  const firstPromptText = buildComposerPrompt('First prompt', [previewTag]);
  const secondPromptText = buildComposerPrompt('Second prompt', [secondTag]);
  const { editor, getText } = createEditor('', existingTags);
  restoreQueuedPromptsIntoEditor({
    editor,
    prompts: [
      {
        id: 1,
        text: firstPromptText,
        inputAnnotations: createInputAnnotationsFromComposerTags(
          firstPromptText,
          [previewTag],
        ),
        payloadCompleteness: 'complete',
      },
      {
        id: 2,
        text: secondPromptText,
        inputAnnotations: createInputAnnotationsFromComposerTags(
          secondPromptText,
          [secondTag],
        ),
        payloadCompleteness: 'complete',
      },
    ],
    restoredPromptIds: new Set(),
  });

  const restoredText = getText();
  expect(restoredText).toContain('First prompt');
  expect(restoredText).not.toContain('#save`'); // first block was stripped
  expect(restoredText.match(/\[Web Preview Element\]/g)).toHaveLength(1);
  expect(restoredText).toContain('Second prompt');
  expect(editor.addTags).toHaveBeenCalledWith(
    [expect.objectContaining({ id: 'preview:cta', value: '#save' })],
    { placement: 'top' },
  );
});
