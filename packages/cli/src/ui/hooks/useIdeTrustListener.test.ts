/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { renderHook, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import {
  IdeClient,
  IDEConnectionStatus,
  type IDEConnectionState,
} from '@qwen-code/qwen-code-core/ide/ide-client.js';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import { useIdeTrustListener } from './useIdeTrustListener.js';
import * as trustedFolders from '@qwen-code/settings/config/trustedFolders.js';
import { useSettings } from '../contexts/SettingsContext.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';

// Mock dependencies
vi.mock(
  '@qwen-code/qwen-code-core/ide/ide-client.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/ide/ide-client.js')
      >();
    const ideClientInstance = {
      addTrustChangeListener: vi.fn(),
      removeTrustChangeListener: vi.fn(),
      addStatusChangeListener: vi.fn(),
      removeStatusChangeListener: vi.fn(),
      getConnectionStatus: vi.fn(() => ({
        status: original.IDEConnectionStatus.Disconnected,
      })),
    };
    return {
      ...original,
      IdeClient: {
        getInstance: vi.fn().mockResolvedValue(ideClientInstance),
      },
    };
  },
);

vi.mock('@qwen-code/qwen-code-core/ide/ideContext.js', () => ({
  ideContextStore: {
    get: vi.fn(),
    subscribe: vi.fn(),
  },
}));

vi.mock('@qwen-code/settings/config/trustedFolders.js');
vi.mock('../contexts/SettingsContext.js');

describe('useIdeTrustListener', () => {
  let mockSettings: LoadedSettings;
  let mockIdeClient: Awaited<ReturnType<typeof IdeClient.getInstance>>;
  let trustChangeCallback: (isTrusted: boolean) => void;
  let statusChangeCallback: (state: IDEConnectionState) => void;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockIdeClient = await IdeClient.getInstance();

    mockSettings = {
      merged: {
        security: {
          folderTrust: {
            enabled: true,
          },
        },
      },
    } as LoadedSettings;

    vi.mocked(useSettings).mockReturnValue(mockSettings);

    vi.mocked(mockIdeClient.addTrustChangeListener).mockImplementation((cb) => {
      trustChangeCallback = cb;
    });
    vi.mocked(mockIdeClient.addStatusChangeListener).mockImplementation(
      (cb) => {
        statusChangeCallback = cb;
      },
    );
  });

  it('does not initialize or disconnect an IDE client when disabled', () => {
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: undefined,
    });
    vi.mocked(IdeClient.getInstance).mockClear();
    const { unmount } = renderHook(() => useIdeTrustListener(false));
    unmount();
    expect(IdeClient.getInstance).not.toHaveBeenCalled();
    expect(mockIdeClient.addTrustChangeListener).not.toHaveBeenCalled();
    expect(mockIdeClient.addStatusChangeListener).not.toHaveBeenCalled();
  });

  it('should initialize correctly with no trust information', () => {
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: undefined,
      source: undefined,
    });

    const { result } = renderHook(() => useIdeTrustListener());

    expect(result.current.isIdeTrusted).toBe(undefined);
    expect(result.current.needsRestart).toBe(false);
    expect(result.current.restartReason).toBe('NONE');
  });

  it('should NOT set needsRestart when connecting for the first time', async () => {
    vi.mocked(mockIdeClient.getConnectionStatus).mockReturnValue({
      status: IDEConnectionStatus.Disconnected,
    });
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });
    const { result } = renderHook(() => useIdeTrustListener());

    // Manually trigger the initial connection state for the test setup
    await act(async () => {
      statusChangeCallback({ status: IDEConnectionStatus.Disconnected });
    });

    expect(result.current.isIdeTrusted).toBe(undefined);
    expect(result.current.needsRestart).toBe(false);

    await act(async () => {
      vi.mocked(ideContextStore.get).mockReturnValue({
        workspaceState: { isTrusted: true },
      });
      statusChangeCallback({ status: IDEConnectionStatus.Connected });
    });

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);
    expect(result.current.restartReason).toBe('CONNECTION_CHANGE');
  });

  it('should set needsRestart when IDE trust changes', async () => {
    vi.mocked(mockIdeClient.getConnectionStatus).mockReturnValue({
      status: IDEConnectionStatus.Connected,
    });
    vi.mocked(ideContextStore.get).mockReturnValue({
      workspaceState: { isTrusted: true },
    });
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });

    const { result } = renderHook(() => useIdeTrustListener());

    // Manually trigger the initial connection state for the test setup
    await act(async () => {
      statusChangeCallback({ status: IDEConnectionStatus.Connected });
    });

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);

    await act(async () => {
      vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
        isTrusted: false,
        source: 'ide',
      });
      vi.mocked(ideContextStore.get).mockReturnValue({
        workspaceState: { isTrusted: false },
      });
      trustChangeCallback(false);
    });

    expect(result.current.isIdeTrusted).toBe(false);
    expect(result.current.needsRestart).toBe(true);
    expect(result.current.restartReason).toBe('TRUST_CHANGE');
  });

  it('should set needsRestart when IDE disconnects', async () => {
    vi.mocked(mockIdeClient.getConnectionStatus).mockReturnValue({
      status: IDEConnectionStatus.Connected,
    });
    vi.mocked(ideContextStore.get).mockReturnValue({
      workspaceState: { isTrusted: true },
    });
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });

    const { result } = renderHook(() => useIdeTrustListener());

    // Manually trigger the initial connection state for the test setup
    await act(async () => {
      statusChangeCallback({ status: IDEConnectionStatus.Connected });
    });

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);

    await act(async () => {
      vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
        isTrusted: undefined,
        source: undefined,
      });
      vi.mocked(ideContextStore.get).mockReturnValue(undefined);
      statusChangeCallback({ status: IDEConnectionStatus.Disconnected });
    });

    expect(result.current.isIdeTrusted).toBe(undefined);
    expect(result.current.needsRestart).toBe(true);
    expect(result.current.restartReason).toBe('CONNECTION_CHANGE');
  });

  it('should NOT set needsRestart if trust value does not change', async () => {
    vi.mocked(mockIdeClient.getConnectionStatus).mockReturnValue({
      status: IDEConnectionStatus.Connected,
    });
    vi.mocked(ideContextStore.get).mockReturnValue({
      workspaceState: { isTrusted: true },
    });
    vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });

    const { result, rerender } = renderHook(() => useIdeTrustListener());

    // Manually trigger the initial connection state for the test setup
    await act(async () => {
      statusChangeCallback({ status: IDEConnectionStatus.Connected });
    });

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);

    rerender();

    expect(result.current.isIdeTrusted).toBe(true);
    expect(result.current.needsRestart).toBe(false);
  });
});
