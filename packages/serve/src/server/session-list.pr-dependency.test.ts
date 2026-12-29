/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

describe('session list explicit PR dependencies', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-pr-deps-'));
    workspaceCwd = path.join(directory, 'workspace');
    runtimeBaseDir = path.join(directory, 'runtime');
    await fs.mkdir(workspaceCwd);
  });

  afterEach(async () => {
    clearPersistedSessionListCacheForTest();
    await fs.rm(directory, { recursive: true, force: true });
  });

  function summary(index: number): BridgeSessionSummary {
    return {
      sessionId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      workspaceCwd,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      clientCount: 1,
      hasActivePrompt: false,
    };
  }

  async function persist(session: BridgeSessionSummary): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const file = path.join(chats, `${session.sessionId}.jsonl`);
    await fs.writeFile(
      file,
      `${JSON.stringify({
        uuid: `${session.sessionId}-user`,
        parentUuid: null,
        sessionId: session.sessionId,
        timestamp: session.createdAt,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const time = new Date(session.createdAt);
    await fs.utimes(file, time, time);
  }

  async function writePrSidecar(
    session: BridgeSessionSummary,
    content: string,
  ): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${session.sessionId}.pr.json`),
      content,
    );
  }

  function bridgeFor(sessions: BridgeSessionSummary[]) {
    const list = () => sessions;
    const getSessionSummary = (sessionId: string) => {
      const session = sessions.find((row) => row.sessionId === sessionId);
      if (!session) throw new SessionNotFoundError(sessionId);
      return session;
    };
    return {
      bridge: {
        listWorkspaceSessions: list,
        getSessionSummary,
      } as unknown as AcpSessionBridge,
    };
  }

  const url = 'https://github.com/QwenLM/qwen-code/pull/42';
  const upstream = { number: 3, url: 'https://github.com/a/b/pull/3' };

  it('keeps a live review role when the sidecar uses a URL variant', async () => {
    const live = summary(0);
    await persist(live);
    await writePrSidecar(
      live,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url,
            createdAt: live.createdAt,
            source: 'create',
            dependsOnPrs: [upstream],
          },
        ],
      }),
    );
    const { bridge } = bridgeFor([
      {
        ...live,
        prs: [
          {
            number: 42,
            url: `${url}/files`,
            source: 'create',
            role: 'review',
          },
        ],
      },
    ]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    expect(result.sessions[0]?.prs?.[0]).toEqual(
      expect.objectContaining({ role: 'review' }),
    );
    expect(result.sessions[0]?.prs?.[0]).not.toHaveProperty('dependsOnPrs');
  });

  it('keeps a stronger live source when the sidecar uses a URL variant', async () => {
    const live = summary(0);
    await persist(live);
    await writePrSidecar(
      live,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url: `${url}/files`,
            createdAt: live.createdAt,
            source: 'review',
          },
        ],
      }),
    );
    const { bridge } = bridgeFor([
      {
        ...live,
        prs: [{ number: 42, url, source: 'create', state: 'open' }],
      },
    ]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    expect(result.sessions[0]?.prs?.[0]).toMatchObject({
      url,
      source: 'create',
    });
  });

  it('publishes persisted explicit dependencies over stale live metadata', async () => {
    const dependencyUpdatedAt = '2026-12-29T00:00:00.000Z';
    const live = summary(0);
    await persist(live);
    await writePrSidecar(
      live,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url,
            createdAt: live.createdAt,
            source: 'create',
            dependsOnPrs: [upstream],
            dependsOnPrsUpdatedAt: dependencyUpdatedAt,
          },
        ],
      }),
    );
    const { bridge } = bridgeFor([
      {
        ...live,
        prs: [
          {
            number: 42,
            url: `${url}/?view=1`,
            source: 'create',
            dependsOnPrs: [{ number: 9, url: 'https://github.com/x/y/pull/9' }],
          },
        ],
      },
    ]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    expect(result.sessions[0]?.prs).toEqual([
      expect.objectContaining({
        url,
        dependsOnPrs: [upstream],
        dependsOnPrsUpdatedAt: dependencyUpdatedAt,
      }),
    ]);
  });

  it.each(['review', 'verify'] as const)(
    'omits persisted dependencies when the live role %s is no longer a delivery',
    async (role) => {
      const live = summary(0);
      await persist(live);
      await writePrSidecar(
        live,
        JSON.stringify({
          prs: [
            {
              number: 42,
              url,
              createdAt: live.createdAt,
              source: 'create',
              dependsOnPrs: [upstream],
            },
          ],
        }),
      );
      const { bridge } = bridgeFor([
        {
          ...live,
          prs: [
            {
              number: 42,
              url,
              source: 'create',
              role,
            },
          ],
        },
      ]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.prs?.[0]).toEqual(
        expect.objectContaining({ role }),
      );
      expect(result.sessions[0]?.prs?.[0]).not.toHaveProperty('dependsOnPrs');
    },
  );

  it.each(['review', 'verify'] as const)(
    'does not publish a dependency marker without a persisted dependency for role %s',
    async (role) => {
      const marker = '2026-12-29T01:00:00.000Z';
      const live = summary(0);
      await persist(live);
      await writePrSidecar(
        live,
        JSON.stringify({
          prs: [
            {
              number: 42,
              url,
              createdAt: live.createdAt,
              source: 'create',
              dependsOnPrsUpdatedAt: marker,
            },
          ],
        }),
      );
      const { bridge } = bridgeFor([
        {
          ...live,
          prs: [{ number: 42, url, source: 'create', role }],
        },
      ]);
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      expect(result.sessions[0]?.prs?.[0]).not.toHaveProperty(
        'dependsOnPrsUpdatedAt',
      );
    },
  );

  it.each([undefined, 'review', 'verify'] as const)(
    'publishes owner provenance without a dependency history (role %s)',
    async (role) => {
      const live = summary(0);
      const pr = { number: 42, url };
      await persist(live);
      await writePrSidecar(
        live,
        JSON.stringify({
          prs: [{ ...pr, createdAt: live.createdAt, source: 'create', role }],
        }),
      );
      const { bridge } = bridgeFor([
        { ...live, prs: [{ ...pr, source: 'review' }] },
      ]);
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      expect(result.sessions[0]?.prs).toEqual([
        { ...pr, source: 'create', role },
      ]);
    },
  );

  it('lets a stronger persisted source upgrade a stale review live entry and retain dependencies', async () => {
    const live = summary(0);
    await persist(live);
    await writePrSidecar(
      live,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url,
            createdAt: live.createdAt,
            source: 'create',
            dependsOnPrs: [upstream],
          },
        ],
      }),
    );
    const { bridge } = bridgeFor([
      {
        ...live,
        prs: [
          {
            number: 42,
            url,
            source: 'review',
          },
        ],
      },
    ]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    expect(result.sessions[0]?.prs).toEqual([
      expect.objectContaining({
        source: 'create',
        url,
        dependsOnPrs: [upstream],
      }),
    ]);
  });

  it('publishes a clear marker with the sidecar delivery source over a stale review live entry', async () => {
    const clearedAt = '2026-12-29T01:00:00.000Z';
    const live = summary(0);
    await persist(live);
    await writePrSidecar(
      live,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url,
            createdAt: live.createdAt,
            source: 'create',
            dependsOnPrsUpdatedAt: clearedAt,
          },
        ],
      }),
    );
    const { bridge } = bridgeFor([
      {
        ...live,
        prs: [{ number: 42, url, source: 'review' }],
      },
    ]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    expect(result.sessions[0]?.prs?.[0]).toEqual(
      expect.objectContaining({
        source: 'create',
        dependsOnPrsUpdatedAt: clearedAt,
      }),
    );
    expect(result.sessions[0]?.prs?.[0]).not.toHaveProperty('dependsOnPrs');
  });

  it('clears persisted dependencies over a stale live entry', async () => {
    const clearedAt = '2026-12-29T01:00:00.000Z';
    const live = summary(0);
    await persist(live);
    await writePrSidecar(
      live,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url,
            createdAt: live.createdAt,
            source: 'create',
            dependsOnPrsUpdatedAt: clearedAt,
          },
        ],
      }),
    );
    const { bridge } = bridgeFor([
      {
        ...live,
        prs: [
          {
            number: 42,
            url,
            source: 'create',
            dependsOnPrs: [{ number: 3, url: 'https://github.com/a/b/pull/3' }],
          },
        ],
      },
    ]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    expect(result.sessions[0]?.prs?.[0]).not.toHaveProperty('dependsOnPrs');
    expect(result.sessions[0]?.prs?.[0]).toMatchObject({
      dependsOnPrsUpdatedAt: clearedAt,
    });
  });
});
