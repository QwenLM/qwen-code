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
  editorInsertText,
  flush,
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
    let accepted: boolean | undefined;
    act(() => {
      accepted = add!([previewTag], 'Make it green');
    });
    expect(accepted).toBe(false);
    expect(editorAddTags).not.toHaveBeenCalled();
    expect(editorInsertText).not.toHaveBeenCalled();

    testState.prompt = 'Plain draft';
    testState.chatEditorShellMode = true;
    act(() => {
      accepted = add!([previewTag], 'Make it green');
    });
    expect(accepted).toBe(false);
    expect(editorAddTags).not.toHaveBeenCalled();
    expect(editorInsertText).not.toHaveBeenCalled();

    testState.chatEditorShellMode = false;
    testState.prompt = '';
    act(() => {
      accepted = add!([previewTag], '/api/users');
    });
    expect(accepted).toBe(false);
    expect(editorAddTags).not.toHaveBeenCalled();
    expect(editorInsertText).not.toHaveBeenCalled();
  });
});
