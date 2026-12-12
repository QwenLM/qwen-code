/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptStore } from '@qwen-code/sdk/daemon';
import {
  appendLocalPromptMessage,
  syncOptimisticPromptFiles,
} from './prompt-optimistic';

describe('prompt-optimistic', () => {
  it('keeps the local Blob when nothing was uploaded so the draft stays retryable', () => {
    const updateLocalUserMessage = vi.fn();
    const store = {
      updateLocalUserMessage,
    } as unknown as DaemonTranscriptStore;
    const files = [
      {
        name: 'notes.txt',
        data: new Blob(['hello']),
        text: 'hello',
        mimeType: 'text/plain',
      },
    ];

    syncOptimisticPromptFiles(store, 'local:1', files, [undefined]);
    expect(updateLocalUserMessage).not.toHaveBeenCalled();

    syncOptimisticPromptFiles(store, 'local:1', files, []);
    expect(updateLocalUserMessage).not.toHaveBeenCalled();

    syncOptimisticPromptFiles(store, undefined, files, [
      {
        type: 'resource',
        attachmentId: 'att-notes.txt',
        mimeType: 'text/plain',
        size: 5,
      },
    ]);
    expect(updateLocalUserMessage).not.toHaveBeenCalled();
  });

  it('releases the local Blob and patches attachmentId once references exist', () => {
    const updateLocalUserMessage = vi.fn();
    const store = {
      updateLocalUserMessage,
    } as unknown as DaemonTranscriptStore;
    const files = [
      {
        name: 'notes.txt',
        data: new Blob(['hello']),
        text: 'hello',
        mimeType: 'text/plain',
      },
    ];

    syncOptimisticPromptFiles(store, 'local:1', files, [
      {
        type: 'resource',
        attachmentId: 'att-notes.txt',
        mimeType: 'text/plain',
        size: 5,
      },
    ]);
    expect(updateLocalUserMessage).toHaveBeenCalledWith('local:1', {
      files: [
        {
          name: 'att-notes.txt',
          mimeType: 'text/plain',
          text: 'hello',
          attachmentId: 'att-notes.txt',
        },
      ],
    });
  });

  it('only returns appended block id when the tail block actually changed', () => {
    let blocks: Array<{ id: string }> = [{ id: 'existing' }];
    const store = {
      getSnapshot: () => ({ blocks }),
      appendLocalUserMessage: vi.fn(),
    } as unknown as DaemonTranscriptStore;

    expect(
      appendLocalPromptMessage(store, 'hi', [], [], [], false),
    ).toBeUndefined();

    (
      store.appendLocalUserMessage as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      blocks = [...blocks, { id: 'local:2' }];
    });
    expect(appendLocalPromptMessage(store, 'hi', [], [], [], false)).toBe(
      'local:2',
    );
  });
});
