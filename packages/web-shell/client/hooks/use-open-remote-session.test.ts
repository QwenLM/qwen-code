/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { findRemoteSessionTarget } from './use-open-remote-session';

const workspacesByOrigin = vi.hoisted(
  () => new Map<string, Array<Record<string, unknown>> | Error>(),
);

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/sdk/daemon')>()),
  DaemonClient: class {
    private readonly baseUrl: string;
    constructor({ baseUrl }: { baseUrl: string }) {
      this.baseUrl = baseUrl;
    }
    async capabilities() {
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

afterEach(() => workspacesByOrigin.clear());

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
