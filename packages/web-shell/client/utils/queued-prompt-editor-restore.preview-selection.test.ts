/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { EditorHandle } from '../hooks/useComposerCore';
import type { WebShellComposerTag } from '../customization';
import {
  buildComposerPrompt,
  createInputAnnotationsFromComposerTags,
} from './composerTag';
import { restoreQueuedPromptsIntoEditor } from './queued-prompt-editor-restore';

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

it('restores queued preview selections as removable tags instead of raw markup', () => {
  let currentText = '';
  const editor = {
    getText: () => currentText,
    setText: vi.fn((text: string) => {
      currentText = text;
    }),
    insertText: vi.fn(),
    addTags: vi.fn(),
    getTags: vi.fn(() => []),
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

  const promptText = buildComposerPrompt('Check @report.md', [previewTag]);
  const previewAnnotations = createInputAnnotationsFromComposerTags(
    promptText,
    [previewTag],
  );
  const fileText = '@report.md';
  const fileStart = promptText.indexOf(fileText);
  const inputAnnotations = [
    ...previewAnnotations,
    {
      type: 'reference',
      start: fileStart,
      end: fileStart + fileText.length,
      text: fileText,
      reference: {
        id: 'file:report.md',
        kind: 'file',
        value: 'report.md',
      },
    } as never,
  ];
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
  expect(currentText).toBe('Check @report.md');
  expect(currentText).not.toContain('[Web Preview Element]');
  expect(editor.restoreInputAnnotations).toHaveBeenCalledWith([
    expect.objectContaining({
      start: 6,
      end: fileText.length + 6,
      text: fileText,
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
