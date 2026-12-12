import { describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptStore } from '@qwen-code/sdk/daemon';
import {
  appendLocalPromptMessage,
  buildCreateSessionOverrides,
  syncOptimisticPromptFiles,
} from './prompt-optimistic';

describe('prompt-optimistic', () => {
  it('strips local Blob data on success even when no attachment references exist (inline fallback)', () => {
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

    // Uncertain error path without uploaded references keeps local Blob for retry.
    syncOptimisticPromptFiles(store, 'local:1', files, [undefined], false);
    expect(updateLocalUserMessage).not.toHaveBeenCalled();

    // Accepted submit path always strips local Blob data.
    syncOptimisticPromptFiles(store, 'local:1', files, [undefined], true);
    expect(updateLocalUserMessage).toHaveBeenCalledWith('local:1', {
      files: [{ name: 'notes.txt', mimeType: 'text/plain', text: 'hello' }],
    });
  });

  it('patches attachmentId references when uploaded references exist', () => {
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

  it('forwards modelServiceId and planMode in buildCreateSessionOverrides', () => {
    expect(
      buildCreateSessionOverrides({
        modelServiceId: 'qwen4-max',
        approvalMode: 'yolo',
        planMode: true,
        sourceType: 'default',
      }),
    ).toEqual({
      modelServiceId: 'qwen4-max',
      approvalMode: 'yolo',
      planMode: true,
      sourceType: 'default',
    });
  });
});
