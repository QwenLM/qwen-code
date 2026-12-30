/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedDirectoryImport } from './ManagedWorkspaceRestore';

it.each(['cancel', 'restore', 'denied', 'lookup error'])(
  'checks removed workspaces before local import: %s',
  async (mode) => {
    const localPath = '/Users/local/project';
    const old = { workspaceId: 'original-id', displayName: 'Previous' };
    const listRemovedWorkspaces = vi.fn().mockResolvedValue({ data: [old] });
    if (mode === 'lookup error')
      listRemovedWorkspaces.mockRejectedValue(new Error('Lookup failed'));
    const restoreWorkspace = vi.fn().mockResolvedValue(old);
    if (mode === 'denied')
      restoreWorkspace.mockRejectedValue(new Error('Restore denied'));
    const binding = {
      listRemovedWorkspaces,
      restoreWorkspace,
    };
    const onClose = vi.fn(),
      onRestored = vi.fn(),
      onAdd = vi.fn();
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () =>
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <ManagedDirectoryImport
                initialPath={`${localPath}/`}
                binding={binding}
                clientId="client-a"
                canRestore
                onClose={onClose}
                onRestored={onRestored}
                onAdd={onAdd}
              />
            </I18nProvider>
          </StrictMode>,
        ),
      );
      await act(async () => {
        document
          .querySelector('[role="dialog"] form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      expect(listRemovedWorkspaces).toHaveBeenCalledWith(
        { localPath },
        expect.objectContaining({ clientId: 'client-a' }),
      );
      expect(restoreWorkspace).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      if (mode === 'lookup error')
        expect(document.body.textContent).toContain('Lookup failed');
      else {
        expect(document.body.textContent).toContain('Previous · original-id');
        const text = mode === 'cancel' ? 'Cancel' : 'Restore workspace';
        await act(async () =>
          Array.from(document.querySelectorAll('button'))
            .find((el) => el.textContent === text)!
            .click(),
        );
        if (mode === 'cancel') {
          expect(restoreWorkspace).not.toHaveBeenCalled();
          expect(onClose).toHaveBeenCalledOnce();
        } else
          expect(restoreWorkspace).toHaveBeenCalledWith(
            { workspaceId: old.workspaceId, localPath },
            expect.anything(),
          );
        if (mode === 'denied')
          expect(document.body.textContent).toContain('Restore denied');
      }
      expect(onAdd).not.toHaveBeenCalled();
      if (mode === 'restore') expect(onRestored).toHaveBeenCalledWith(old);
      else expect(onRestored).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  },
);
