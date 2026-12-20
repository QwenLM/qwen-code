/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stableSessionArtifactId } from '@qwen-code/qwen-code-core';
import {
  BridgeClient,
  type BridgeClientDeferredArtifactBatch,
} from '../../bridgeClient.js';
import type { MidTurnQueueEntry } from '../../bridgeTypes.js';
import { SessionArtifactStore } from '../../sessionArtifacts.js';
import { createTranscriptReplayMachine } from '../../transcript-replay.js';

const noPermissionFlow = () => {
  throw new Error('unexpected permission request');
};

describe('BridgeClient artifact turn attribution', () => {
  it('stores hook artifact events and publishes artifact_changed', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    try {
      const sessionId = 'sess:hook-artifacts';
      const publish = vi.fn().mockReturnValue(true);
      const fakeEntry = {
        sessionId,
        events: { publish },
        artifactWorkspaceReady: true,
        deferredArtifactBatches: [],
        deferredArtifactInputCount: 0,
        artifacts: new SessionArtifactStore({
          sessionId,
          workspaceCwd: workspace,
        }),
        pendingPermissionIds: new Set<string>(),
        pendingInteractions: new Map(),
        midTurnMessageQueue: [] as MidTurnQueueEntry[],
        settledMidTurnMessageIds: [] as string[],
        promptActive: true,
        activePromptId: 'foreground',
        activePromptOriginatorClientId: 'foreground-client',
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );

      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        hookEventName: 'PostToolUse',
        daemonPromptId: 'turn-hook-1',
        promptId: `${sessionId}########1`,
        artifacts: [
          {
            title: 'Hook dashboard',
            url: 'https://example.com/hook-dashboard',
            retention: 'ephemeral',
          },
        ],
      });

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'artifact_changed',
          promptId: 'turn-hook-1',
          data: {
            sessionId,
            change: expect.objectContaining({
              action: 'created',
              artifact: expect.objectContaining({
                source: 'hook',
                hookEventName: 'PostToolUse',
                title: 'Hook dashboard',
                retention: 'ephemeral',
                turnId: 'turn-hook-1',
                revision: 1,
                turnAttributions: [
                  expect.objectContaining({
                    turnId: 'turn-hook-1',
                    action: 'created',
                    revision: 1,
                    hookEventName: 'PostToolUse',
                    source: 'hook',
                  }),
                ],
              }),
            }),
          },
        }),
      );
      expect(publish.mock.calls[0]?.[0]).not.toHaveProperty(
        'originatorClientId',
      );
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [
          {
            source: 'hook',
            hookEventName: 'PostToolUse',
            title: 'Hook dashboard',
            retention: 'ephemeral',
            turnId: 'turn-hook-1',
            revision: 1,
          },
        ],
      });

      // When daemonPromptId is absent during an active daemon turn, the
      // daemon's activePromptId takes precedence over a child-generated
      // history promptId.
      publish.mockClear();
      fakeEntry.activePromptId = 'daemon-turn-2';
      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        hookEventName: 'PostToolUse',
        promptId: `${sessionId}########2`,
        artifacts: [
          {
            title: 'Hook dashboard',
            url: 'https://example.com/hook-dashboard',
            retention: 'ephemeral',
          },
        ],
      });
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'artifact_changed',
          promptId: 'daemon-turn-2',
          data: {
            sessionId,
            change: expect.objectContaining({
              action: 'updated',
              artifact: expect.objectContaining({
                turnId: 'daemon-turn-2',
                turnAttributions: expect.arrayContaining([
                  expect.objectContaining({
                    turnId: 'turn-hook-1',
                    action: 'created',
                  }),
                  expect.objectContaining({
                    turnId: 'daemon-turn-2',
                    action: 'referenced',
                  }),
                ]),
              }),
            }),
          },
        }),
      );
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  it('keeps restored attribution when a replayed turn without a surviving attribution writes later', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-restore-turn-'),
    );
    try {
      const sessionId = 'sess:restore-replay';
      const artifacts = new SessionArtifactStore({
        sessionId,
        workspaceCwd: workspace,
        persistence: {
          recordEvent: async () => undefined,
          recordSnapshot: async () => undefined,
        },
      });
      const dashboard = {
        title: 'Dashboard',
        url: 'https://example.com/report',
      };
      const entry = {
        sessionId,
        events: { publish: vi.fn(), seedReplayEvents: vi.fn() },
        artifactWorkspaceReady: true,
        artifacts,
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? entry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );
      const time = '2026-04-01T00:00:00.000Z';
      await artifacts.restore({
        v: 2,
        sessionId,
        sequence: 1,
        artifacts: [
          {
            ...dashboard,
            id: stableSessionArtifactId(sessionId, `url:${dashboard.url}`),
            kind: 'link',
            storage: 'external_url',
            source: 'hook',
            status: 'available',
            retention: 'restorable',
            clientRetained: false,
            createdAt: time,
            updatedAt: time,
            turnId: 'newer',
            revision: 1,
          },
        ],
        tombstonedIds: [],
        stickyEphemeralIds: [],
        warnings: [],
      });
      const historical = Array.from(
        createTranscriptReplayMachine().project({
          uuid: 'historical-user',
          parentUuid: null,
          sessionId,
          timestamp: time,
          type: 'user',
          daemonPromptId: 'older',
          message: { role: 'user', parts: [{ text: 'Build a dashboard' }] },
        }),
        ({ update }) => update,
      );
      await client.seedSessionUpdates(entry as never, historical, {
        ingestArtifacts: false,
      });

      const register = (turnId: string) =>
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId,
          hookEventName: 'PostToolUse',
          daemonPromptId: turnId,
          artifacts: [dashboard],
        });
      await register('older');
      const [late] = (await artifacts.list()).artifacts;
      expect(late).toMatchObject({
        turnId: 'newer',
        revision: 1,
        turnAttributions: expect.arrayContaining([
          expect.objectContaining({ turnId: 'older', action: 'referenced' }),
        ]),
      });
      await register('live');
      expect((await artifacts.list()).artifacts[0]).toMatchObject({
        turnId: 'live',
        revision: 1,
      });
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  it('preserves arrival turnOrder across deferred drain so replaying an older turn does not regress latest turnId', async () => {
    const sessionId = 'sess:deferred-turn-order';
    const publish = vi.fn().mockReturnValue(true);
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-deferred-turn-order-'),
    );
    try {
      const store = new SessionArtifactStore({
        sessionId,
        workspaceCwd: workspace,
      });
      const fakeEntry = {
        sessionId,
        events: { publish },
        artifactWorkspaceReady: false,
        deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
        deferredArtifactInputCount: 0,
        artifacts: store,
        pendingPermissionIds: new Set<string>(),
        pendingInteractions: new Map(),
        midTurnMessageQueue: [] as MidTurnQueueEntry[],
        settledMidTurnMessageIds: [] as string[],
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );

      // Turn 1 arrives while the workspace is not ready and is parked with its arrival turnOrder.
      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        hookEventName: 'PostToolUse',
        daemonPromptId: 'turn-1',
        artifacts: [
          {
            title: 'Shared Report',
            url: 'https://example.com/shared-report',
            retention: 'ephemeral',
          },
        ],
      });
      expect(fakeEntry.deferredArtifactBatches).toHaveLength(1);

      // Turn 2 later writes the same artifact directly after workspace activation.
      fakeEntry.artifactWorkspaceReady = true;
      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        hookEventName: 'PostToolUse',
        daemonPromptId: 'turn-2',
        artifacts: [
          {
            title: 'Shared Report',
            url: 'https://example.com/shared-report',
            retention: 'ephemeral',
          },
        ],
      });

      // Now drain Turn 1's parked batch: latest turnId must remain turn-2 while
      // turn-1 is still recorded as a referenced attribution.
      await client.drainDeferredSessionArtifacts(fakeEntry as never);
      const { artifacts } = await store.list();
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]).toMatchObject({
        title: 'Shared Report',
        turnId: 'turn-2',
        revision: 1,
        turnAttributions: [
          expect.objectContaining({
            turnId: 'turn-2',
            action: 'created',
            revision: 1,
          }),
          expect.objectContaining({
            turnId: 'turn-1',
            action: 'referenced',
            revision: 1,
          }),
        ],
      });
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });
});
