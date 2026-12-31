/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, StrictMode, useState } from 'react';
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
      displayNameEnabled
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
      const nameInput = document.querySelector(
        '#add-workspace-display-name',
      ) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(nameInput, 'My Project');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(document.body.textContent).toContain('Previous · original-id');
    const footer = document.querySelector(
      '[role="dialog"] [data-slot="dialog-footer"]',
    );
    expect(
      Array.from(footer!.querySelectorAll('button')).map(
        (button) => button.textContent,
      ),
    ).toEqual(['Cancel', 'Back to directory path', 'Restore workspace']);
    await clickButton('Back to directory path');
    const form = document.querySelector('[role="dialog"] form');
    expect(form).not.toBeNull();
    const input = document.querySelector(
      '#add-workspace-path',
    ) as HTMLInputElement;
    const nameInput = document.querySelector(
      '#add-workspace-display-name',
    ) as HTMLInputElement;
    expect(input.value.replace(/\/+$/, '')).toBe(localPath);
    expect(nameInput.value).toBe('My Project');
    expect(onAdd).not.toHaveBeenCalled();
    expect(binding.restoreWorkspace).not.toHaveBeenCalled();
    expect(onRestored).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('moves focus to Restore workspace when selecting a removed workspace row', async () => {
  const first = { workspaceId: 'first-id', displayName: 'First' };
  const second = { workspaceId: 'second-id', displayName: 'Second' };
  const root = await mount(
    <ManagedWorkspaceRestore
      binding={{
        listRemovedWorkspaces: vi
          .fn()
          .mockResolvedValue({ data: [first, second] }),
        restoreWorkspace: vi.fn(),
      }}
      clientId="client-a"
      onRestored={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  try {
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('Second · second-id'),
    );
    const row = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Second · second-id',
    )!;
    await act(async () => row.click());
    const restore = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Restore workspace',
    );
    expect(restore).not.toBeNull();
    expect(document.activeElement).toBe(restore);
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

it('guides sibling import to restore the storage-owning removed workspace without localPath', async () => {
  const localPath = '/Users/local/second';
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const unrelated = { workspaceId: 'unrelated-id', displayName: 'Other' };
  const binding = {
    listRemovedWorkspaces: vi
      .fn()
      .mockImplementation(async (query: { localPath?: string }) =>
        query.localPath ? { data: [] } : { data: [unrelated, old] },
      ),
    restoreWorkspace: vi.fn().mockResolvedValue(old),
  };
  const onClose = vi.fn(),
    onRestored = vi.fn(),
    onAdd = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Storage owned by removed workspace'), {
          code: 'workspace_storage_removed',
          removedWorkspaceId: old.workspaceId,
        }),
      )
      .mockResolvedValueOnce(undefined);
  const root = await mount(
    <ManagedDirectoryImport
      initialPath={localPath}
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
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        'Restore this workspace with its original ID',
      ),
    );
    expect(document.body.textContent).toContain('Previous · original-id');
    expect(document.body.textContent).not.toContain('unrelated-id');
    expect(document.body.textContent).toContain(
      'A removed workspace still uses this parent folder.',
    );
    expect(document.body.textContent).not.toContain('Storage owned by removed');
    await clickButton('Restore workspace');
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(binding.restoreWorkspace).toHaveBeenCalledWith(
      { workspaceId: old.workspaceId },
      expect.anything(),
    );
    expect(onRestored).not.toHaveBeenCalled();
    expect(onAdd).toHaveBeenCalledTimes(2);
    expect(onAdd.mock.calls[1]).toEqual(onAdd.mock.calls[0]);
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps the restored conflict dialog retryable when the follow-up create fails', async () => {
  const localPath = '/Users/local/second';
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const binding = {
    listRemovedWorkspaces: vi
      .fn()
      .mockImplementation(async (query: { localPath?: string }) =>
        query.localPath ? { data: [] } : { data: [old] },
      ),
    restoreWorkspace: vi.fn().mockResolvedValue(old),
  };
  const onClose = vi.fn(),
    onRestored = vi.fn(),
    onAdd = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Storage owned by removed workspace'), {
          code: 'workspace_storage_removed',
          removedWorkspaceId: old.workspaceId,
        }),
      )
      .mockRejectedValueOnce(new Error('Child create failed'))
      .mockResolvedValueOnce(undefined);
  const root = await mount(
    <ManagedDirectoryImport
      initialPath={localPath}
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
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        'Restore this workspace with its original ID',
      ),
    );
    await clickButton('Restore workspace');
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('Child create failed'),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(onRestored).not.toHaveBeenCalled();
    expect(onAdd).toHaveBeenCalledTimes(2);

    await clickButton('Try again');
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onAdd).toHaveBeenCalledTimes(3);
    expect(onAdd.mock.calls[2]).toEqual(onAdd.mock.calls[0]);
    expect(onRestored).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(['before lookup', 'during restore', 'missing ID'] as const)(
  'keeps the conflict scoped when its workspace is unavailable %s',
  async (scenario) => {
    const localPath = '/Users/local/second';
    const blocking = { workspaceId: 'original-id', displayName: 'Previous' };
    const unrelated = { workspaceId: 'unrelated-id', displayName: 'Other' };
    const listRemovedWorkspaces = vi
      .fn()
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({
        data:
          scenario === 'during restore' ? [blocking, unrelated] : [unrelated],
      })
      .mockResolvedValue({ data: [unrelated] });
    const restoreWorkspace = vi
      .fn()
      .mockRejectedValue(new Error('Already restored'));
    const onRestored = vi.fn();
    const root = await mount(
      <ManagedDirectoryImport
        initialPath={localPath}
        binding={{ listRemovedWorkspaces, restoreWorkspace }}
        clientId="client-a"
        canRestore
        onClose={vi.fn()}
        onRestored={onRestored}
        onAdd={vi.fn().mockRejectedValue(
          Object.assign(new Error('Storage owned by removed workspace'), {
            code: 'workspace_storage_removed',
            removedWorkspaceId:
              scenario === 'missing ID' ? undefined : blocking.workspaceId,
          }),
        )}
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
      if (scenario === 'during restore') {
        await clickButton('Restore workspace');
        expect(restoreWorkspace).toHaveBeenCalledWith(
          { workspaceId: blocking.workspaceId },
          expect.anything(),
        );
        expect(listRemovedWorkspaces).toHaveBeenCalledTimes(3);
      }
      if (scenario === 'missing ID') {
        expect(listRemovedWorkspaces).toHaveBeenCalledTimes(1);
      }
      expect(document.body.textContent).not.toContain(unrelated.workspaceId);
      expect(document.body.textContent).toContain(
        'Try importing the directory again.',
      );
      expect(restoreWorkspace).toHaveBeenCalledTimes(
        scenario === 'during restore' ? 1 : 0,
      );
      expect(onRestored).not.toHaveBeenCalled();
      await clickButton('Back to directory path');
      expect(
        document.querySelector<HTMLInputElement>('[role="dialog"] form input')
          ?.value,
      ).toBe(localPath);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('returns from the storage-removed handoff to the typed path and shows ordinary create errors inline', async () => {
  const localPath = '/Users/local/second';
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const binding = {
    listRemovedWorkspaces: vi
      .fn()
      .mockImplementation(async (query: { localPath?: string }) =>
        query.localPath ? { data: [] } : { data: [old] },
      ),
    restoreWorkspace: vi.fn(),
  };
  const onClose = vi.fn(),
    onRestored = vi.fn(),
    onAdd = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Storage owned by removed workspace'), {
          code: 'workspace_storage_removed',
          removedWorkspaceId: old.workspaceId,
        }),
      )
      .mockRejectedValueOnce(new Error('Import denied by server'));
  const root = await mount(
    <ManagedDirectoryImport
      initialPath={localPath}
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
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        'A removed workspace still uses this parent folder.',
      ),
    );
    await clickButton('Back to directory path');
    const form = document.querySelector('[role="dialog"] form');
    expect(form).not.toBeNull();
    expect((form!.querySelector('input') as HTMLInputElement).value).toBe(
      localPath,
    );
    await act(async () => {
      form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('[role="dialog"] form')).not.toBeNull();
    expect(document.body.textContent).toContain('Import denied by server');
    expect(onAdd).toHaveBeenCalledTimes(2);
    expect(binding.restoreWorkspace).not.toHaveBeenCalled();
    expect(onRestored).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('returns focus to the original opener after cancelling the restore handoff', async () => {
  const localPath = '/Users/local/project';
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const binding = {
    listRemovedWorkspaces: vi.fn().mockResolvedValue({ data: [old] }),
    restoreWorkspace: vi.fn(),
  };
  const opener = document.createElement('button');
  opener.textContent = 'Import directory';
  document.body.appendChild(opener);
  opener.focus();
  function Host() {
    const [open, setOpen] = useState(true);
    return open ? (
      <ManagedDirectoryImport
        initialPath={localPath}
        binding={binding}
        clientId="client-a"
        canRestore
        onClose={() => setOpen(false)}
        onRestored={vi.fn()}
        onAdd={vi.fn()}
      />
    ) : null;
  }
  const root = await mount(<Host />);
  try {
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(document.body.textContent).toContain('Previous · original-id');
    await clickButton('Cancel');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    await act(async () => root.unmount());
    opener.remove();
  }
});

it('resets pending so the dialog can close when an in-flight restore is aborted by client change', async () => {
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const onClose = vi.fn();
  const binding = {
    listRemovedWorkspaces: vi.fn().mockResolvedValue({ data: [old] }),
    restoreWorkspace: vi.fn(
      (_req: unknown, opts: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    ),
  };
  const root = createRoot(document.createElement('div'));
  const view = (clientId: string) => (
    <I18nProvider language="en">
      <ManagedWorkspaceRestore
        binding={binding}
        clientId={clientId}
        onRestored={vi.fn()}
        onClose={onClose}
      />
    </I18nProvider>
  );
  try {
    await act(async () => root.render(view('client-a')));
    await clickButton('Previous · original-id');
    await clickButton('Restore workspace');
    await act(async () => {
      root.render(view('client-b'));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const cancel = Array.from(document.querySelectorAll('button')).find(
      (el) => el.textContent === 'Cancel',
    )!;
    expect(cancel).not.toBeNull();
    expect(cancel.disabled).toBe(false);
    await act(async () => cancel.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it('deduplicates same-tick directory form submissions to a single lookup', async () => {
  const localPath = '/Users/local/project';
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const binding = {
    listRemovedWorkspaces: vi.fn().mockResolvedValue({ data: [old] }),
    restoreWorkspace: vi.fn(),
  };
  const onClose = vi.fn();
  const root = await mount(
    <ManagedDirectoryImport
      initialPath={localPath}
      binding={binding}
      clientId="client-a"
      canRestore
      onClose={onClose}
      onRestored={vi.fn()}
      onAdd={vi.fn()}
    />,
  );
  try {
    const form = document.querySelector('[role="dialog"] form')!;
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(binding.listRemovedWorkspaces).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Previous · original-id');
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('falls back to the workspace selector trigger rather than an unrelated menu button when opener unmounted', async () => {
  const old = { workspaceId: 'original-id', displayName: 'Previous' };
  const trigger = document.createElement('button');
  trigger.setAttribute('data-web-shell-context-picker-trigger', '');
  const menuButton = document.createElement('button');
  menuButton.setAttribute('data-managed-workspace-menu', '');
  document.body.append(menuButton, trigger);
  const detachedOpener = document.createElement('button');
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedWorkspaceRestore
            binding={{
              listRemovedWorkspaces: vi.fn().mockResolvedValue({ data: [old] }),
              restoreWorkspace: vi.fn(),
            }}
            clientId="client-a"
            onRestored={vi.fn()}
            onClose={vi.fn()}
            returnFocusTo={detachedOpener}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.activeElement).toBe(trigger);
  } finally {
    await act(async () => root.unmount());
    trigger.remove();
    menuButton.remove();
  }
});
