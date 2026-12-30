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
import {
  ManagedDirectoryImport,
  ManagedWorkspaceRestore,
} from './ManagedWorkspaceRestore';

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

async function mount(element: React.ReactElement) {
  const root = createRoot(document.createElement('div'));
  await act(async () =>
    root.render(<I18nProvider language="en">{element}</I18nProvider>),
  );
  return root;
}

async function clickButton(label: string) {
  await act(async () =>
    Array.from(document.querySelectorAll('button'))
      .find((el) => el.textContent === label)!
      .click(),
  );
}

it('returns to the directory form with the typed path when the user declines restore', async () => {
  const localPath = '/Users/local/project';
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const binding = {
    listRemovedWorkspaces: vi.fn().mockResolvedValue({ data: [old] }),
    restoreWorkspace: vi.fn(),
  };
  const onClose = vi.fn(),
    onRestored = vi.fn(),
    onAdd = vi.fn().mockResolvedValue(undefined);
  const root = await mount(
    <ManagedDirectoryImport
      initialPath={`${localPath}/`}
      binding={binding}
      clientId="client-a"
      canRestore
      onClose={onClose}
      onRestored={onRestored}
      onAdd={onAdd}
    />,
  );
  try {
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(document.body.textContent).toContain('Previous · original-id');
    expect(document.body.textContent).not.toContain('Import without restoring');
    await clickButton('Back to directory path');
    const form = document.querySelector('[role="dialog"] form');
    expect(form).not.toBeNull();
    const input = form!.querySelector('input') as HTMLInputElement;
    expect(input.value.replace(/\/+$/, '')).toBe(localPath);
    expect(onAdd).not.toHaveBeenCalled();
    expect(binding.restoreWorkspace).not.toHaveBeenCalled();
    expect(onRestored).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('offers retry after a lookup failure', async () => {
  const localPath = '/Users/local/project';
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const binding = {
    listRemovedWorkspaces: vi
      .fn()
      .mockRejectedValueOnce(new Error('Lookup failed'))
      .mockResolvedValueOnce({ data: [old] }),
    restoreWorkspace: vi.fn().mockResolvedValue(old),
  };
  const onClose = vi.fn(),
    onRestored = vi.fn(),
    onAdd = vi.fn();
  const root = await mount(
    <ManagedDirectoryImport
      initialPath={`${localPath}/`}
      binding={binding}
      clientId="client-a"
      canRestore
      onClose={onClose}
      onRestored={onRestored}
      onAdd={onAdd}
    />,
  );
  try {
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(document.body.textContent).toContain('Lookup failed');
    expect(document.body.textContent).not.toContain('Error:');
    expect(onAdd).not.toHaveBeenCalled();
    await clickButton('Try again');
    expect(document.body.textContent).toContain('Previous · original-id');
    await clickButton('Restore workspace');
    expect(binding.restoreWorkspace).toHaveBeenCalledTimes(1);
    expect(onAdd).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('retries loading removed workspaces in place and formats error messages cleanly', async () => {
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const binding = {
    listRemovedWorkspaces: vi
      .fn()
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({ data: [old] }),
    restoreWorkspace: vi.fn(),
  };
  const root = await mount(
    <ManagedWorkspaceRestore
      binding={binding}
      clientId="client-a"
      onRestored={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  try {
    expect(document.body.textContent).toContain('Network down');
    expect(document.body.textContent).not.toContain('Error:');
    await clickButton('Try again');
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('Previous'),
    );
    expect(binding.listRemovedWorkspaces).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
  }
});

it('closes cleanly when a retry finds zero removed matches and imports directly', async () => {
  const localPath = '/Users/local/project';
  const binding = {
    listRemovedWorkspaces: vi
      .fn()
      .mockRejectedValueOnce(new Error('Lookup failed'))
      .mockResolvedValueOnce({ data: [] }),
    restoreWorkspace: vi.fn(),
  };
  const onClose = vi.fn(),
    onRestored = vi.fn(),
    onAdd = vi.fn().mockResolvedValue(undefined);
  const root = await mount(
    <ManagedDirectoryImport
      initialPath={`${localPath}/`}
      binding={binding}
      clientId="client-a"
      canRestore
      onClose={onClose}
      onRestored={onRestored}
      onAdd={onAdd}
    />,
  );
  try {
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    await clickButton('Try again');
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(binding.restoreWorkspace).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('does not show a list-retry button when the restore action itself fails', async () => {
  const localPath = '/Users/local/project';
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const binding = {
    listRemovedWorkspaces: vi.fn().mockResolvedValue({ data: [old] }),
    restoreWorkspace: vi.fn().mockRejectedValue(new Error('Restore busy')),
  };
  const root = await mount(
    <ManagedDirectoryImport
      initialPath={`${localPath}/`}
      binding={binding}
      clientId="client-a"
      canRestore
      onClose={vi.fn()}
      onRestored={vi.fn()}
      onAdd={vi.fn()}
    />,
  );
  try {
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    await clickButton('Restore workspace');
    expect(document.body.textContent).toContain('Restore busy');
    const labels = Array.from(document.querySelectorAll('button')).map(
      (el) => el.textContent,
    );
    expect(labels).not.toContain('Try again');
    expect(labels).toContain('Restore workspace');
    expect(binding.listRemovedWorkspaces).toHaveBeenCalledTimes(1);
    expect(binding.restoreWorkspace).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});
