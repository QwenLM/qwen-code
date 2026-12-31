// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StackSyncFollowUpHandler } from './session-pr-stack-context';
import { useAppStackSyncFollowUp } from './use-app-stack-sync-follow-up';

describe('useAppStackSyncFollowUp', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('submits the active session through handleSubmit and routes other sessions with their workspace', async () => {
    const runSendCommand = vi.fn().mockResolvedValue(true);
    const handleSubmit = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false);
    const connectionRef = {
      current: { sessionId: 'current', workspaceCwd: '/repo' },
    };
    const handleSubmitRef = { current: handleSubmit };
    const prepareSubmitRef: { current: unknown } = { current: undefined };
    const onSubmitBeforeRef: { current: unknown } = { current: undefined };
    const createSessionPromiseRef: { current: unknown } = { current: null };
    let send: StackSyncFollowUpHandler | undefined;

    function Probe() {
      send = useAppStackSyncFollowUp({
        runSendCommand,
        t: (key) => `t:${key}`,
        connectionRef: connectionRef as never,
        handleSubmitRef: handleSubmitRef as never,
        prepareSubmitRef: prepareSubmitRef as never,
        onSubmitBeforeRef: onSubmitBeforeRef as never,
        createSessionPromiseRef: createSessionPromiseRef as never,
      });
      return null;
    }

    await act(async () => {
      root.render(<Probe />);
    });

    await expect(
      send!('current', 'sync current', '/repo'),
    ).resolves.toBeUndefined();
    expect(handleSubmit).toHaveBeenCalledWith('sync current');

    prepareSubmitRef.current = () => undefined;
    await expect(
      send!('current', 'deferred sync', '/repo'),
    ).resolves.toBeUndefined();
    expect(runSendCommand).not.toHaveBeenCalled();

    prepareSubmitRef.current = undefined;
    await expect(send!('current', 'rejected sync', '/repo')).rejects.toThrow(
      't:sidebar.stackSync.refused',
    );

    await expect(
      send!('other', 'sync other', '/other'),
    ).resolves.toBeUndefined();
    expect(runSendCommand).toHaveBeenCalledWith({
      ok: true,
      sessionId: 'other',
      message: 'sync other',
      workspace: '/other',
    });
  });
});
