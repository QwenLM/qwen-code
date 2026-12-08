// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { persistDaemonToken } from '../config/daemon';
import { DaemonTargetProvider } from '../config/daemon-target';
import { rememberRemoteConnection } from '../config/remote-connections';
import { cleanupReact, mountReact } from '../test/reactHarness';
import {
  findRemoteSessionTarget,
  useOpenRemoteSession,
} from './use-open-remote-session';

const workspacesByOrigin = vi.hoisted(
  () => new Map<string, Array<Record<string, unknown>> | Error>(),
);
const tokensByOrigin = vi.hoisted(() => new Map<string, string>());

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/sdk/daemon')>()),
  DaemonClient: class {
    private readonly baseUrl: string;
    private readonly token: string | undefined;
    constructor({ baseUrl, token }: { baseUrl: string; token?: string }) {
      this.baseUrl = baseUrl;
      this.token = token;
    }
    async capabilities() {
      const expectedToken = tokensByOrigin.get(this.baseUrl);
      if (expectedToken !== undefined && this.token !== expectedToken) {
        throw new Error('401 Unauthorized');
      }
      const workspaces = workspacesByOrigin.get(this.baseUrl);
      if (workspaces instanceof Error) throw workspaces;
      return { workspaces };
    }
    dispose() {}
  },
}));

const B = 'https://devbox.example';
const C = 'https://decoy.example';
const binding = { workspaceId: 'ws-b', workspaceGeneration: 'generation-b' };
const originalHref = window.location.href;

afterEach(() => {
  cleanupReact();
  window.history.replaceState(null, '', originalHref);
  window.localStorage.clear();
  persistDaemonToken('', window.location.origin);
  persistDaemonToken('', B);
  tokensByOrigin.clear();
  workspacesByOrigin.clear();
});

describe('findRemoteSessionTarget', () => {
  it('opens on the connection that lists the workspace with its generation', async () => {
    workspacesByOrigin.set(C, [{ id: 'ws-b', workspaceGeneration: 'other' }]);
    workspacesByOrigin.set(B, [
      { id: 'ws-b', workspaceGeneration: 'generation-b' },
    ]);
    await expect(findRemoteSessionTarget(binding, [C, B])).resolves.toEqual({
      origin: B,
      workspaceGeneration: 'generation-b',
    });
  });

  it('opens nothing when the workspace was registered again', async () => {
    workspacesByOrigin.set(B, [{ id: 'ws-b', workspaceGeneration: 'newer' }]);
    await expect(
      findRemoteSessionTarget(binding, [B]),
    ).resolves.toBeUndefined();
  });

  it('opens nothing on a daemon that lists no generation', async () => {
    workspacesByOrigin.set(B, [{ id: 'ws-b' }]);
    await expect(
      findRemoteSessionTarget(binding, [B]),
    ).resolves.toBeUndefined();
  });

  it('skips a connection that cannot be reached', async () => {
    workspacesByOrigin.set(C, new Error('offline'));
    workspacesByOrigin.set(B, [
      { id: 'ws-b', workspaceGeneration: 'generation-b' },
    ]);
    await expect(findRemoteSessionTarget(binding, [C, B])).resolves.toEqual({
      origin: B,
      workspaceGeneration: 'generation-b',
    });
    await expect(
      findRemoteSessionTarget(binding, [C]),
    ).resolves.toBeUndefined();
  });
});

describe('useOpenRemoteSession', () => {
  const pageBinding = { id: 'ws-page', workspaceGeneration: 'generation-page' };
  const task: DaemonSessionSubSessionTaskStatus = {
    kind: 'session',
    id: 'task-1',
    sessionId: 'child-1',
    workspaceCwd: '/page-workspace',
    label: 'Page daemon child',
    status: 'running',
    startTime: 0,
    runtimeMs: 0,
    byPerson: false,
    daemonLink: 'page-daemon',
    workspaceId: pageBinding.id,
    workspaceGeneration: pageBinding.workspaceGeneration,
  };

  it.each(['page-token', undefined])(
    'opens a child on the page daemon only with its own token (%s)',
    async (pageToken) => {
      const pageOrigin = window.location.origin;
      window.history.replaceState(
        null,
        '',
        `/?daemon=${encodeURIComponent(B)}`,
      );
      rememberRemoteConnection(B);
      persistDaemonToken('focused-token', B);
      if (pageToken) persistDaemonToken(pageToken, pageOrigin);
      tokensByOrigin.set(pageOrigin, 'page-token');
      workspacesByOrigin.set(pageOrigin, [pageBinding]);

      const open = vi.fn();
      const unavailable = vi.fn();
      function Chip() {
        const openRemoteSession = useOpenRemoteSession(open, unavailable);
        return createElement('button', {
          onClick: () => openRemoteSession(task),
        });
      }
      const container = mountReact(
        createElement(DaemonTargetProvider, null, createElement(Chip)),
      );
      await act(async () => container.querySelector('button')!.click());

      if (pageToken) {
        expect(open).toHaveBeenCalledWith({
          ...task,
          remote: {
            origin: pageOrigin,
            workspaceGeneration: pageBinding.workspaceGeneration,
          },
        });
        expect(unavailable).not.toHaveBeenCalled();
      } else {
        expect(open).not.toHaveBeenCalled();
        expect(unavailable).toHaveBeenCalledWith(task.daemonLink);
      }
    },
  );
});
