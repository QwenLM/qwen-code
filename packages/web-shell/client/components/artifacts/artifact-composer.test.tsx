/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getTranslator } from '../../i18n';
import type { EditorHandle } from '../../hooks/useComposerCore';
import * as artifactEditMessages from './artifact-edit-messages';
import * as artifactEditTranscriptStub from './artifact-edit-messages.transcript-stub';
import type { DaemonFileScope } from './daemon-workspace-files';
import {
  resolveArtifactEditHandler,
  useArtifactComposerReveal,
  useArtifactFileReference,
} from './artifact-composer';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

function mountHook<T>(useHook: () => T) {
  let latest!: T;
  function Harness() {
    latest = useHook();
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness />);
  });
  return () => latest;
}

describe('artifact-composer', () => {
  it('defers composer focus to drawer close when revealing from a floating panel', () => {
    const focus = vi.fn();
    const addTags = vi.fn();
    const editor = {
      addTags,
      focus,
      getInlineTags: () => [],
    } as unknown as EditorHandle;
    const editorRef = { current: editor };
    const artifactPanelOpenRef = { current: true };
    const panelComposerFocusRef = { current: null as (() => void) | null };
    const closeArtifactPanel = vi.fn();
    const expandMobileComposerIfCollapsed = vi.fn();
    const setArtifactPanelFullscreen = vi.fn();
    const raf = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        callback(0);
        return 1;
      });

    const getApi = mountHook(() => {
      const revealPanelComposer = useArtifactComposerReveal({
        artifactPanelOpenRef,
        closeArtifactPanel,
        editorRef,
        expandMobileComposerIfCollapsed,
        panelComposerFocusRef,
        setArtifactPanelFullscreen,
        useFloatingArtifactPanel: true,
      });
      return useArtifactFileReference({
        editorRef,
        revealPanelComposer,
        sessionAttachmentsOwner: { isCurrent: () => true },
      });
    });

    act(() => {
      getApi().editArtifact('docs/plan.md');
    });

    expect(closeArtifactPanel).toHaveBeenCalledTimes(1);
    expect(expandMobileComposerIfCollapsed).toHaveBeenCalledTimes(1);
    expect(setArtifactPanelFullscreen).not.toHaveBeenCalled();
    expect(addTags).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: 'file:@docs/plan.md',
          kind: 'file',
          value: 'docs/plan.md',
          serialized: '@docs/plan.md',
          metadata: { fileKind: 'file', filePath: 'docs/plan.md' },
        }),
      ],
      { placement: 'top', position: 'end' },
    );
    expect(raf).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(panelComposerFocusRef.current).toBeTypeOf('function');

    panelComposerFocusRef.current!();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('deduplicates against existing inline file tags, drops stale owner calls, and exits fullscreen on docked reveal', () => {
    const focus = vi.fn();
    const addTags = vi.fn();
    let inlineIds: string[] = ['file:@docs/plan.md'];
    let isCurrent = true;
    const editor = {
      addTags,
      focus,
      getInlineTags: () => inlineIds.map((id) => ({ id, value: id })),
    } as unknown as EditorHandle;
    const editorRef = { current: editor };
    const artifactPanelOpenRef = { current: true };
    const panelComposerFocusRef = { current: null as (() => void) | null };
    const closeArtifactPanel = vi.fn();
    const expandMobileComposerIfCollapsed = vi.fn();
    const setArtifactPanelFullscreen = vi.fn();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 1;
    });

    const getApi = mountHook(() => {
      const revealPanelComposer = useArtifactComposerReveal({
        artifactPanelOpenRef,
        closeArtifactPanel,
        editorRef,
        expandMobileComposerIfCollapsed,
        panelComposerFocusRef,
        setArtifactPanelFullscreen,
        useFloatingArtifactPanel: false,
      });
      return useArtifactFileReference({
        editorRef,
        revealPanelComposer,
        sessionAttachmentsOwner: { isCurrent: () => isCurrent },
      });
    });

    act(() => {
      getApi().editArtifact('docs/plan.md');
    });
    expect(setArtifactPanelFullscreen).toHaveBeenCalledWith(false);
    expect(closeArtifactPanel).not.toHaveBeenCalled();
    expect(addTags).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);

    inlineIds = [];
    isCurrent = false;
    act(() => {
      getApi().editArtifact('docs/other.md');
    });
    expect(addTags).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('still adds an inline file reference when the same file is already inline', () => {
    const focus = vi.fn();
    const addTags = vi.fn();
    const editor = {
      addTags,
      focus,
      getInlineTags: () => [
        { id: 'file:@docs/plan.md', value: '@docs/plan.md' },
      ],
    } as unknown as EditorHandle;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 1;
    });

    const getApi = mountHook(() =>
      useArtifactFileReference({
        editorRef: { current: editor },
        revealPanelComposer: () => false,
        sessionAttachmentsOwner: { isCurrent: () => true },
      }),
    );

    act(() => {
      getApi().referenceFile('docs/plan.md', 'inline');
    });

    expect(addTags).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: 'file:@docs/plan.md',
          kind: 'file',
          value: 'docs/plan.md',
          metadata: { fileKind: 'file', filePath: 'docs/plan.md' },
        }),
      ],
      { placement: 'inline', position: 'end' },
    );
  });

  it('requires ready hydrated workspace ownership in resolveArtifactEditHandler', () => {
    const editArtifact = vi.fn();
    const fileScope: DaemonFileScope = {
      id: 'files:ws-1',
      workspaceId: 'ws-1',
      workspaceCwd: '/repo',
      cwd: '/repo',
      writable: false,
    };
    const base = {
      artifactsError: null,
      artifactsHydrated: true,
      artifactsLoading: false,
      artifactsProvider: undefined,
      artifact: undefined,
      composerWorkspaceCwd: '/repo',
      dialogOpen: false,
      editArtifact,
      fileScope,
      filterArtifact: undefined,
      hostOwnsArtifactPreview: false,
      sessionId: 'session-1',
      tableComposerEnabled: true,
      artifactWorkspaceTarget: { workspaceCwd: '/repo', workspaceId: 'ws-1' },
    };

    expect(resolveArtifactEditHandler(base)).toBe(editArtifact);
    expect(
      resolveArtifactEditHandler({
        ...base,
        artifact: { renderActions: () => undefined },
      }),
    ).toBe(editArtifact);
    for (const patch of [
      { artifactsLoading: true },
      { artifactsError: 'load failed' },
      { artifactsProvider: {} },
      { artifact: { onClick: () => true } },
      { filterArtifact: () => true },
      { hostOwnsArtifactPreview: true },
      { sessionId: undefined },
      { fileScope: null },
      { tableComposerEnabled: false },
      { composerWorkspaceCwd: undefined },
      { artifactWorkspaceTarget: undefined },
    ]) {
      expect(resolveArtifactEditHandler({ ...base, ...patch })).toBeUndefined();
    }
    expect(
      resolveArtifactEditHandler({ ...base, composerWorkspaceCwd: '/other' }),
    ).toBeUndefined();
    expect(
      resolveArtifactEditHandler({
        ...base,
        artifactWorkspaceTarget: { workspaceCwd: '/repo', workspaceId: 'ws-2' },
      }),
    ).toBeUndefined();
    expect(
      resolveArtifactEditHandler({ ...base, artifactsHydrated: false }),
    ).toBeUndefined();
    expect(
      resolveArtifactEditHandler({ ...base, dialogOpen: true }),
    ).toBeUndefined();

    const worktreeScope: DaemonFileScope = {
      ...fileScope,
      id: 'files:["ws-1","session-1","/repo-wt"]',
      cwd: '/repo-wt',
      writable: true,
    };
    expect(
      resolveArtifactEditHandler({
        ...base,
        fileScope: worktreeScope,
        composerWorkspaceCwd: '/repo-wt',
        artifactWorkspaceTarget: {
          workspaceCwd: '/repo-wt',
          workspaceId: 'ws-1',
        },
      }),
    ).toBe(editArtifact);
    expect(
      resolveArtifactEditHandler({
        ...base,
        fileScope: worktreeScope,
        composerWorkspaceCwd: '/repo-wt',
        artifactWorkspaceTarget: { workspaceCwd: '/repo', workspaceId: 'ws-1' },
      }),
    ).toBeUndefined();
  });

  it('localizes continue-editing labels across every shipped language', () => {
    for (const key of [
      'turnOutputs.continueEditing',
      'turnOutputs.editCurrentSource',
    ] as const) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
      }
    }
  });

  it('keeps the interactive artifact-edit transcript stub exports aligned and empty', () => {
    expect(Object.keys(artifactEditTranscriptStub).sort()).toEqual(
      Object.keys(artifactEditMessages).sort(),
    );
    for (const value of Object.values(artifactEditTranscriptStub)) {
      expect(value).toEqual({});
    }
  });
});
