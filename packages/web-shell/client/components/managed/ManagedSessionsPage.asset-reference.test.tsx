// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';
import { ASSET_PREFIX } from '../../utils/composerTag';
import * as managedInput from './managed-input';
import * as storage from './managed-pending-storage';

const races = ['replace during encoding', 'replace during persistence'];

it.each(['enabled', 'unsupported', 'read-only', 'changing', ...races])(
  'Managed asset catalog: %s',
  async (mode) => {
    stubMatchMedia(true);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const summary = makeManagedSessionSummary('s1', {
      workspace: {
        workspaceId: 'w',
        cwdRelative: 'project',
        contextRevision: 1,
        state: mode === 'changing' ? 'changing' : 'ready',
      },
      capabilities: {
        canSend: mode !== 'read-only',
        canCancel: false,
        workspaceTurns: true,
      },
    });
    const provider = {
      storageKey: 'asset-test',
      canCancel: false,
      listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
      getSession: vi.fn().mockResolvedValue(summary),
      getTranscript: vi
        .fn()
        .mockResolvedValue(makeManagedSessionTranscript('s1')),
      subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
      createSession: vi.fn(),
      submitPrompt: vi.fn().mockResolvedValue({ sessionId: 's1' }),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
    };
    const search = vi.fn().mockResolvedValue([
      {
        type: 'metric',
        assetId: 'net',
        displayName: 'Net revenue',
        sql: 'secret',
      },
    ]);
    try {
      const render = async () =>
        root.render(
          <ManagedAgentWebShell
            managedAgentProvider={provider}
            hostSessionOnly
            sessionId="s1"
            language="en"
            assetProvider={{
              provider: 'catalog',
              label: 'Assets',
              managedText: mode !== 'unsupported',
              search,
            }}
          />,
        );
      await act(render);
      await vi.waitFor(() =>
        expect(container.querySelector('.cm-content')).toBeTruthy(),
      );
      const view = EditorView.findFromDOM(
        container.querySelector<HTMLElement>('.cm-content')!,
      )!;
      await act(async () => {
        view.focus();
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: 'ask @' },
          selection: { anchor: 5 },
        });
      });
      const panel = () => document.querySelector('[data-at-mention-panel]');
      const replacing = races.includes(mode);
      if (mode !== 'enabled' && !replacing) {
        expect(panel()?.textContent ?? '').not.toContain('Assets');
        expect(search).not.toHaveBeenCalled();
        return;
      }
      function click(label: string) {
        const el = Array.from(panel()!.querySelectorAll<HTMLElement>('*')).find(
          (node) => node.textContent === label,
        );
        expect(el).toBeTruthy();
        el!.click();
      }
      await act(async () => click('Assets'));
      await act(async () => {
        await vi.waitFor(() => expect(search).toHaveBeenCalled());
      });
      expect(panel()?.textContent).toContain('Net revenue');
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's1', workspaceId: 'w' }),
      );
      await act(async () => click('metric · Net revenue'));
      expect(provider.submitPrompt).not.toHaveBeenCalled();
      const submit = () =>
        container
          .querySelector<HTMLButtonElement>('[data-web-shell-composer-submit]')!
          .click();
      if (replacing) {
        const gate = Promise.withResolvers<void>();
        const encode = managedInput.encodeManagedInput;
        const save = storage.saveManagedPending;
        const writes = vi.spyOn(storage, 'saveManagedPending');
        const encoding = mode === 'replace during encoding';
        const paused = encoding
          ? vi
              .spyOn(managedInput, 'encodeManagedInput')
              .mockImplementationOnce(async (...args) => {
                await gate.promise;
                return encode(...args);
              })
          : writes.mockImplementationOnce(async (...args) => {
              await gate.promise;
              return save(...args);
            });
        await act(async () => submit());
        expect(paused).toHaveBeenCalledOnce();
        await act(render);
        await act(async () => gate.resolve());
        expect(provider.submitPrompt).not.toHaveBeenCalled();
        if (encoding) expect(writes).not.toHaveBeenCalled();
        expect(Object.keys(sessionStorage)).not.toContainEqual(
          expect.stringContaining('qwen-managed-pending:asset-test:'),
        );
        await act(async () => {
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: 'next' },
          });
        });
        await act(async () => submit());
        expect(provider.submitPrompt.mock.calls[0]?.[1]).toEqual({
          text: 'next',
        });
        return;
      }
      await act(async () => submit());
      await vi.waitFor(() =>
        expect(provider.submitPrompt).toHaveBeenCalledTimes(1),
      );
      expect(provider.submitPrompt.mock.calls[0][1]).toEqual({
        text: `${ASSET_PREFIX}{"type":"metric","provider":"catalog","assetId":"net","displayName":"Net revenue"}\n\nask`,
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      sessionStorage.clear();
      vi.restoreAllMocks();
      localStorage.clear();
      vi.unstubAllGlobals();
    }
  },
);
