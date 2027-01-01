/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import type { WebShellComposerTag } from './customization';
import {
  editorAddTags,
  editorGetTags,
  editorInsertText,
  flush,
  mockConnection,
  mockWorkspace,
  rawEnqueuePrompt,
  renderApp,
  testState,
} from './test/app-fixture';

const previewTag: WebShellComposerTag = {
  id: 'preview:cta',
  kind: 'preview-selection',
  label: '<button> Submit',
  value: '#cta-btn',
  metadata: { previewUrl: 'http://localhost:4000/' },
  serialized: '[Web Preview Element]\n#cta-btn',
  removable: true,
};

function seedWorkspace() {
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
}

async function openPreviewPanel(): Promise<void> {
  const { container } = renderApp({
    rightPanel: { items: ['webPreview'] },
  });
  await flush();
  act(() => {
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle right panel"]',
      )
      ?.click();
  });
  await flush();
  await flush();
}

describe('App web preview selection handoff', () => {
  it('adds removable top tags and appends the request without submitting', async () => {
    seedWorkspace();
    editorAddTags.mockClear();
    editorInsertText.mockClear();
    rawEnqueuePrompt.mockClear();
    testState.prompt = 'Existing draft';
    await openPreviewPanel();
    const add = testState.latestArtifactPanelProps?.onAddPreviewSelection;
    expect(add).toBeTypeOf('function');
    let accepted: boolean | undefined;
    act(() => {
      accepted = add!([previewTag], 'Make it green');
    });
    expect(accepted).toBe(true);
    expect(editorAddTags).toHaveBeenCalledWith([previewTag], {
      placement: 'top',
    });
    expect(editorInsertText).toHaveBeenCalledWith('\nMake it green', {
      position: 'end',
    });
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });

  it('rejects preview picks while a slash command or shell mode is active', async () => {
    seedWorkspace();
    editorAddTags.mockClear();
    editorInsertText.mockClear();
    rawEnqueuePrompt.mockClear();
    testState.prompt = '/model';
    await openPreviewPanel();
    const add = testState.latestArtifactPanelProps?.onAddPreviewSelection;
    expect(add).toBeTypeOf('function');
    let accepted: boolean | string | undefined;
    act(() => {
      accepted = add!([previewTag], 'Make it green');
    });
    expect(accepted).toBe('command');
    expect(editorAddTags).not.toHaveBeenCalled();
    expect(editorInsertText).not.toHaveBeenCalled();

    testState.prompt = 'Plain draft';
    testState.chatEditorShellMode = true;
    act(() => {
      accepted = add!([previewTag], 'Make it green');
    });
    expect(accepted).toBe('unavailable');
    expect(editorAddTags).not.toHaveBeenCalled();
    expect(editorInsertText).not.toHaveBeenCalled();

    testState.chatEditorShellMode = false;
    testState.prompt = '';
    editorGetTags.mockReturnValue([]);
    act(() => {
      accepted = add!([previewTag], '/model');
    });
    expect(accepted).toBe('command');
    expect(editorAddTags).not.toHaveBeenCalled();
    expect(editorInsertText).not.toHaveBeenCalled();

    act(() => {
      accepted = add!([previewTag], '/api/login returns 401');
    });
    expect(accepted).toBe(true);
    expect(editorAddTags).toHaveBeenCalledWith([previewTag], {
      placement: 'top',
    });
    expect(editorInsertText).toHaveBeenCalledWith('/api/login returns 401', {
      position: 'end',
    });
  });

  it('deduplicates preview tags in the draft and enforces the ten-tag bound', async () => {
    seedWorkspace();
    editorAddTags.mockClear();
    editorInsertText.mockClear();
    rawEnqueuePrompt.mockClear();
    editorGetTags.mockReturnValue([]);
    testState.prompt = 'Existing draft';
    await openPreviewPanel();
    const add = testState.latestArtifactPanelProps?.onAddPreviewSelection;
    expect(add).toBeTypeOf('function');
    let accepted: boolean | string | undefined;
    act(() => {
      accepted = add!([previewTag], 'Make it green');
    });
    expect(accepted).toBe(true);
    expect(editorAddTags).toHaveBeenCalledWith([previewTag], {
      placement: 'top',
    });

    const refreshedTag = {
      ...previewTag,
      id: 'preview:cta-refreshed',
      serialized: '[Web Preview Element]\n#cta-btn\nbounds=9,9 80x32',
    };
    editorGetTags.mockReturnValue([previewTag]);
    editorAddTags.mockClear();
    act(() => {
      accepted = add!([refreshedTag], '');
    });
    expect(accepted).toBe(true);
    expect(editorAddTags).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: previewTag.id,
          serialized: expect.stringContaining('bounds=9,9 80x32'),
        }),
      ],
      { placement: 'top' },
    );

    editorAddTags.mockClear();
    act(() => {
      accepted = add!([{ ...previewTag, id: 'preview:cta-again' }], '');
    });
    expect(accepted).toBe(true);
    expect(editorAddTags).not.toHaveBeenCalled();

    editorGetTags.mockReturnValue(
      Array.from({ length: 10 }, (_, index) => ({
        ...previewTag,
        id: `preview:${index}`,
        value: `#element-${index}`,
        serialized: `[Web Preview Element]\n#element-${index}`,
      })),
    );
    editorAddTags.mockClear();
    act(() => {
      accepted = add!(
        [{ ...previewTag, id: 'preview:new', value: '#new' }],
        '',
      );
    });
    expect(accepted).toBe('draft-full');
    expect(editorAddTags).not.toHaveBeenCalled();

    const nineExisting = Array.from({ length: 9 }, (_, index) => ({
      ...previewTag,
      id: `preview:${index}`,
      value: `#element-${index}`,
      serialized: `[Web Preview Element]\n#element-${index}`,
    }));
    editorGetTags.mockReturnValue(nineExisting);
    editorAddTags.mockClear();
    act(() => {
      accepted = add!(
        [
          {
            ...previewTag,
            id: 'preview:refreshed',
            value: '#element-0',
            serialized: '[Web Preview Element]\n#element-0\nbounds=9,9 80x32',
          },
          { ...previewTag, id: 'preview:new', value: '#new' },
        ],
        '',
      );
    });
    expect(accepted).toBe(true);
    expect(editorAddTags).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: 'preview:0',
          value: '#element-0',
          serialized: expect.stringContaining('bounds=9,9 80x32'),
        }),
        expect.objectContaining({ id: 'preview:new', value: '#new' }),
      ],
      { placement: 'top' },
    );
    editorGetTags.mockReturnValue([]);
  });

  it('disables preview picks while shell mode is active before opening the panel', async () => {
    seedWorkspace();
    const { container } = renderApp({
      rightPanel: { items: ['webPreview'] },
    });
    await flush();
    act(() => testState.latestChatEditorProps?.onShellModeChange?.(true));
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    await flush();
    expect(
      testState.latestArtifactPanelProps?.onAddPreviewSelection,
    ).toBeUndefined();
    act(() => testState.latestChatEditorProps?.onShellModeChange?.(false));
    await flush();
    expect(
      testState.latestArtifactPanelProps?.onAddPreviewSelection,
    ).toBeTypeOf('function');
  });

  it('withdraws preview pick and sibling handlers while a session restore is pending', async () => {
    seedWorkspace();
    const { container, rerender } = renderApp({
      rightPanel: { items: ['webPreview'] },
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    await flush();
    expect(
      testState.latestArtifactPanelProps?.onAddPreviewSelection,
    ).toBeTypeOf('function');
    expect(testState.latestArtifactPanelProps?.previewSources).toBeDefined();
    expect(testState.latestArtifactPanelProps?.tableComposer).toBeDefined();

    act(() => {
      mockConnection.sessionId = 'session-2';
      mockConnection.loadingTranscript = true;
    });
    rerender();
    await flush();
    await flush();
    expect(
      testState.latestArtifactPanelProps?.onAddPreviewSelection,
    ).toBeUndefined();
    expect(testState.latestArtifactPanelProps?.previewSources).toBeUndefined();
    expect(testState.latestArtifactPanelProps?.tableComposer).toBeUndefined();
  });
});
