// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedClientFilesState } from './managed-client-files-bridge.js';
import {
  useManagedLocalFilesBridge,
  type ManagedLocalFilesTransportBridge,
} from './useManagedLocalFilesBridge.js';

vi.mock('./capabilities.js', () => ({
  detectLocalFilesCapability: vi.fn(() => ({ available: true, blocker: null })),
}));

const storeSpies = {
  load: vi.fn<() => Promise<FileSystemDirectoryHandle | undefined>>(
    async () => undefined,
  ),
  save: vi.fn<(h: FileSystemDirectoryHandle) => Promise<boolean>>(
    async () => true,
  ),
  clear: vi.fn<() => Promise<void>>(async () => undefined),
};

vi.mock('./directory-handle-store.js', () => ({
  createDirectoryHandleStore: vi.fn(() => storeSpies),
}));

vi.mock('./pick-directory.js', () => ({
  pickDirectoryHandle: vi.fn(),
  ensureReadwritePermission: vi.fn(async () => ({
    state: 'granted' as const,
    requested: false,
  })),
}));

import { pickDirectoryHandle } from './pick-directory.js';

function fakeDirHandle(name: string): FileSystemDirectoryHandle {
  const handle = {
    kind: 'directory' as const,
    name,
    isSameEntry: vi.fn(async (other: FileSystemHandle) => other === handle),
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

describe('useManagedLocalFilesBridge (custom transport bridge & connectionKey)', () => {
  afterEach(() => {
    vi.clearAllMocks();
    storeSpies.load.mockResolvedValue(undefined);
    storeSpies.save.mockResolvedValue(true);
  });

  it('tears down an injected bridge when connectionKey changes and awaits previous disconnect before reconnecting on Change directory', async () => {
    const events: string[] = [];
    const dirA = fakeDirHandle('project-a');
    const dirB = fakeDirHandle('project-b');
    vi.mocked(pickDirectoryHandle)
      .mockResolvedValueOnce({ kind: 'granted', handle: dirA })
      .mockResolvedValueOnce({ kind: 'granted', handle: dirB });

    let releaseFirstDisconnect!: () => void;
    let bridgeCount = 0;
    const createBridge = vi.fn(
      ({
        sessionId,
      }: {
        sessionId: string;
      }): ManagedLocalFilesTransportBridge => {
        const index = ++bridgeCount;
        const listeners = new Set<(state: ManagedClientFilesState) => void>();
        return {
          onState(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          async connect() {
            events.push(`connect:${index}:${sessionId}`);
            for (const l of listeners) l({ phase: 'connecting' });
            for (const l of listeners) {
              l({ phase: 'connected', generation: index, toolCount: 4 });
            }
          },
          async disconnect() {
            events.push(`disconnect-start:${index}`);
            if (index === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstDisconnect = resolve;
              });
            }
            events.push(`disconnect-end:${index}`);
            for (const l of listeners) l({ phase: 'stopped' });
          },
        };
      },
    );

    const fakeWin = {
      location: { origin: 'http://localhost' },
      indexedDB: {} as IDBFactory,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Window;

    const { result, rerender, unmount } = renderHook(
      ({ connectionKey }: { connectionKey: number }) =>
        useManagedLocalFilesBridge({
          sessionId: 'sess-ws-1',
          baseUrl: 'http://localhost',
          createBridge,
          connectionKey,
          win: fakeWin,
        }),
      { initialProps: { connectionKey: 1 } },
    );

    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.status.phase).toBe('connected'));
    expect(result.current.status.rootName).toBe('project-a');
    expect(events).toEqual(['connect:1:sess-ws-1']);

    // Trigger Change directory: bridge 2 must NOT connect until bridge 1's disconnect resolves.
    let repickDone = false;
    act(() => {
      void result.current.connect({ forcePicker: true }).then(() => {
        repickDone = true;
      });
    });
    await waitFor(() => expect(events).toContain('disconnect-start:1'));
    expect(events).toEqual(['connect:1:sess-ws-1', 'disconnect-start:1']);
    expect(repickDone).toBe(false);

    await act(async () => {
      releaseFirstDisconnect();
      await Promise.resolve();
    });
    await waitFor(() => expect(repickDone).toBe(true));
    expect(events).toEqual([
      'connect:1:sess-ws-1',
      'disconnect-start:1',
      'disconnect-end:1',
      'connect:2:sess-ws-1',
    ]);
    expect(result.current.status.phase).toBe('connected');
    expect(result.current.status.rootName).toBe('project-b');

    // Bumping connectionKey (underlying WS dropped/reopened) immediately tears down bridge 2.
    rerender({ connectionKey: 2 });
    await waitFor(() => expect(result.current.status.phase).toBe('idle'));
    expect(events).toContain('disconnect-end:2');

    unmount();
  });
});
