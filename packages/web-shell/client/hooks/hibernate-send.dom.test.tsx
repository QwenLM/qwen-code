/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n.js';
import { useRetainedWorktree } from './use-retained-worktree.js';
import type { DaemonConnectionState } from '../daemon/session/types.js';
import {
  useComposerCore,
  type UseComposerCoreOptions,
  type UseComposerCoreReturn,
} from './useComposerCore.js';

it.each(['accept', 'edit', 'fail'])(
  'retains the editor file and draft until admission: %s',
  async (outcome) => {
    const live = {
      sessionId: 's',
      workspaceCwd: '/repo',
      worktree: { slug: 'topic', branch: '', path: '/topic' },
    };
    let finish!: (value: boolean) => void;
    const connection = {
      ...live,
      status: 'error',
      retainedWorktree: live,
      sessionContext: { kind: 'workspace', cwd: live.workspaceCwd },
      capabilities: { features: ['session_worktree_restore_v1'] },
    } as DaemonConnectionState;
    const restored = {
      ...live,
      clientId: 'new',
      worktreeState: 'persisted-v1',
      restoreStrategy: { kind: 'workspace' },
    };
    const restore = vi.fn().mockResolvedValue(restored);
    const actions = {
      restoreWorktreeSession: restore,
      loadSession: vi.fn(
        () =>
          new Promise<void>((resolve, reject) => {
            finish = (ok) => (ok ? resolve() : reject(new Error('failed')));
          }),
      ),
    };
    const client = {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
        sessions: [
          {
            ...live,
            worktree: {
              ...live.worktree,
              worktreeRemoved: { archiveKey: 'key' },
              canRestore: true,
            },
          },
        ],
      }),
    };
    const submit = vi.fn<UseComposerCoreOptions['onSubmit']>(() => false);
    const failed = vi.fn();
    let editor!: UseComposerCoreReturn;
    function Harness({ bound = false }) {
      const retained = useRetainedWorktree(
        bound
          ? {
              ...connection,
              status: 'connected',
              retainedWorktree: undefined,
              clientId: 'new',
            }
          : connection,
        actions,
        () => true,
        failed,
        client,
        submit,
        false,
      );
      editor = useComposerCore({
        onSubmit: retained?.send ?? submit,
        commands: [],
        editorTheme: {},
        sessionId: live.sessionId,
      });
      return <div ref={editor.containerRef} />;
    }
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const text = () => editor.viewRef.current!.state.doc.toString();
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <Harness />
          </I18nProvider>,
        ),
      );
      act(() => editor.handle.setText('hello'));
      await act(async () => {
        expect(
          editor.ingestFiles([
            new File(['memo'], 'note.txt', { type: 'text/plain' }),
          ]),
        ).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const original = text();
      expect(original).toContain('hello');
      await act(async () => {
        editor.submitText();
        editor.submitText();
      });
      expect(restore).toHaveBeenCalledOnce();
      expect(submit).not.toHaveBeenCalled();
      expect(text()).toBe(original);
      expect(editor.pastedFiles).toHaveLength(1);
      if (outcome === 'edit')
        act(() => {
          editor.viewRef.current!.dispatch({
            changes: { from: 0, insert: 'new ' },
          });
        });
      await act(async () => {
        if (outcome !== 'fail')
          root.render(
            <I18nProvider language="en">
              <Harness bound />
            </I18nProvider>,
          );
        finish(outcome !== 'fail');
      });
      expect(failed).toHaveBeenCalledTimes(outcome === 'fail' ? 1 : 0);
      expect(editor.pastedFiles).toHaveLength(1);
      expect(text()).toBe(outcome === 'edit' ? `new ${original}` : original);
      if (outcome !== 'accept') {
        expect(submit).not.toHaveBeenCalled();
        return;
      }
      expect(submit).toHaveBeenCalledOnce();
      expect(submit.mock.calls[0][2]?.[0].name).toBe('note.txt');
      act(() => submit.mock.calls[0][3]!());
      expect(text()).toBe('');
      expect(editor.pastedFiles).toEqual([]);
    } finally {
      act(() => root.unmount());
      container.remove();
      localStorage.clear();
    }
  },
);
