/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getTranslator } from '../../i18n';
import {
  useWebShellSwarmCommand,
  parseWebShellSwarmCommand,
} from './swarm-command-handler';
import type { SwarmSnapshotResponse } from './swarm-types';

const { actions, isCurrent } = vi.hoisted(() => ({
  actions: { getSwarm: vi.fn(), activateSwarm: vi.fn(), stopSwarm: vi.fn() },
  isCurrent: vi.fn(() => true),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actions,
  useDaemonSessionOwnerGuard: () => ({ capture: () => ({ isCurrent }) }),
}));

const LIVE_SNAPSHOT: SwarmSnapshotResponse = {
  state: 'live',
  unchanged: false,
  etag: 'e1',
  revision: 1,
  rosterKey: 'rk1',
  head: 1,
  incremental: false,
  swarm: {
    swarmId: 'swarm-abc',
    sessionId: 'sess-1',
    title: 'Ship Swarm',
    createdAt: 1000,
    updatedAt: 1000,
    head: 1,
    revision: 1,
    rosterKey: 'rk1',
  },
  members: [],
  posts: [],
  plan: null,
};

describe('swarm-command-handler', () => {
  it('parses /swarm subcommands and goals accurately', () => {
    expect(parseWebShellSwarmCommand('hello')).toBeNull();
    expect(parseWebShellSwarmCommand('/swarm')).toEqual({ kind: 'overview' });
    expect(parseWebShellSwarmCommand('/swarm board')).toEqual({
      kind: 'board',
    });
    expect(parseWebShellSwarmCommand('/swarm status')).toEqual({
      kind: 'overview',
    });
    expect(parseWebShellSwarmCommand('/swarm stop')).toEqual({ kind: 'stop' });
    expect(parseWebShellSwarmCommand('/swarm refactor auth module')).toEqual({
      kind: 'start',
      goal: 'refactor auth module',
    });
  });

  it('allows only stop in an existing workspace session after disabling Swarm', async () => {
    const t = getTranslator('en');
    const pushToast = vi.fn();
    actions.stopSwarm.mockResolvedValue({ stopped: true });
    const { result } = renderHook(() =>
      useWebShellSwarmCommand({
        available: true,
        enabled: false,
        t,
        pushToast,
        onOpenSwarm: vi.fn(),
        connectionRef: { current: { sessionId: 'sess-1' } },
        ensureComposerSessionRef: { current: vi.fn() },
      }),
    );
    await act(async () => {
      expect(result.current('/swarm audit', false, false)).toBe(false);
      expect(result.current('/swarm board', false, false)).toBe(false);
      expect(result.current('/swarm stop', false, true)).toBe(true);
    });
    expect(pushToast).toHaveBeenCalledWith(
      'warning',
      t('swarm.command.disabled'),
    );
    expect(actions.activateSwarm).not.toHaveBeenCalled();
    expect(actions.getSwarm).not.toHaveBeenCalled();
    expect(actions.stopSwarm).toHaveBeenCalledOnce();
    expect(pushToast).toHaveBeenCalledWith('info', t('swarm.command.stopped'));
    vi.clearAllMocks();
  });

  it('starts from a new chat, targets the board, and localizes stop feedback', async () => {
    actions.getSwarm.mockResolvedValue(LIVE_SNAPSHOT);
    actions.activateSwarm.mockResolvedValue(LIVE_SNAPSHOT);
    actions.stopSwarm.mockResolvedValue({ stopped: true });
    const onOpenSwarm = vi.fn();
    const pushToast = vi.fn();
    const commit = vi.fn();
    const retainDraft = vi.fn(
      async (run: (notify: (id: string) => void) => Promise<unknown>) =>
        run(vi.fn()),
    );
    const connectionRef = {
      current: {
        sessionId: undefined as string | undefined,
        workspaceCwd: '/repo',
      },
    };
    const ensureSession = vi.fn(async () => {
      connectionRef.current.sessionId = 'sess-1';
      return 'sess-1';
    });
    const { result } = renderHook(() =>
      useWebShellSwarmCommand({
        available: true,
        enabled: true,
        t: getTranslator('zh-CN'),
        onOpenSwarm,
        pushToast,
        connectionRef,
        ensureComposerSessionRef: { current: ensureSession },
      }),
    );
    await act(async () => {
      expect(
        result.current(
          '/swarm refactor auth module',
          false,
          false,
          commit,
          retainDraft,
        ),
      ).toBe(false);
    });
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());
    expect(actions.activateSwarm).toHaveBeenCalledWith({
      title: 'refactor auth module',
      goal: 'refactor auth module',
    });
    expect(onOpenSwarm).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'swarm',
        sourceSessionId: 'sess-1',
        swarmId: 'swarm-abc',
        swarmTab: 'overview',
      }),
    );
    await act(async () => {
      result.current('/swarm board', false, false);
    });
    expect(onOpenSwarm).toHaveBeenLastCalledWith(
      expect.objectContaining({ swarmTab: 'board' }),
    );
    await act(async () => {
      result.current('/swarm stop', false, false);
    });
    expect(actions.stopSwarm).toHaveBeenCalledOnce();
    expect(pushToast).toHaveBeenCalledWith('info', 'Swarm 已停止。');
    expect(ensureSession).toHaveBeenCalledOnce();
    expect(retainDraft).toHaveBeenCalledOnce();
    actions.activateSwarm.mockRejectedValueOnce(new Error('Session busy'));
    await act(async () => {
      expect(result.current('/swarm try again', false, false, commit)).toBe(
        false,
      );
    });
    expect(pushToast).toHaveBeenCalledWith('error', 'Session busy');
    pushToast.mockClear();
    actions.activateSwarm.mockRejectedValueOnce(
      new Error('Old session failed'),
    );
    isCurrent.mockReturnValueOnce(false);
    await act(async () => {
      result.current('/swarm old goal', false, false, commit);
    });
    expect(pushToast).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
  });
});
