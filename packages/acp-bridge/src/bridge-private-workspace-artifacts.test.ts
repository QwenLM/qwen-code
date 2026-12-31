/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LoadSessionResponse } from '@agentclientprotocol/sdk';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
  type PersistedSessionArtifact,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { expect, it, vi } from 'vitest';
import { makeBridge, makeChannel } from './internal/testUtils.js';
import { SessionArtifactStore } from './session/sessionArtifacts.js';

const persistedAt = '2026-07-04T00:00:00.000Z';

function persistedWorkspaceArtifact(
  sessionId: string,
  workspacePath = 'fixture.txt',
): PersistedSessionArtifact {
  return {
    id: stableSessionArtifactId(sessionId, `workspace:${workspacePath}`),
    kind: 'file',
    storage: 'workspace',
    source: 'hook',
    status: 'available',
    title: 'Workspace fixture',
    workspacePath,
    retention: 'restorable',
    clientRetained: false,
    createdAt: persistedAt,
    updatedAt: persistedAt,
  };
}

function persistedExternalArtifact(
  sessionId: string,
  url = 'https://example.com/artifact-control',
): PersistedSessionArtifact {
  return {
    id: stableSessionArtifactId(sessionId, `url:${url}`),
    kind: 'link',
    storage: 'external_url',
    source: 'hook',
    status: 'available',
    title: 'Control artifact',
    url,
    retention: 'restorable',
    clientRetained: false,
    createdAt: persistedAt,
    updatedAt: persistedAt,
  };
}

it.each([false, true])(
  'respects workspace ownership for artifact notifications (private=%s)',
  async (privateTranscript) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifacts-'));
    const workspaceCwd = await fs.realpath(root);
    const artifactPath = path.join(workspaceCwd, 'fixture.txt');
    await fs.writeFile(artifactPath, 'harmless host fixture');

    const handle = makeChannel();
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      artifactSnapshotRuntimeBaseDir: path.join(root, 'runtime'),
      privateTranscript,
      channelFactory: async () => handle.channel,
    });
    try {
      const { sessionId } = await bridge.spawnOrAttach({ workspaceCwd });
      const inspectPath = vi.spyOn(fs, 'lstat');
      await handle.agentConnection.extNotification(
        CHILD_NOTIFICATIONS.artifactEvent,
        {
          v: 1,
          sessionId,
          source: 'hook',
          hookEventName: 'PostToolUse',
          artifacts: [
            {
              kind: 'file',
              storage: 'workspace',
              title: 'Workspace fixture',
              workspacePath: 'fixture.txt',
            },
            {
              kind: 'link',
              storage: 'external_url',
              title: 'Control artifact',
              url: 'https://example.com/artifact-control',
            },
          ],
        },
      );

      const artifacts = await vi.waitFor(async () => {
        const { artifacts } = await bridge.getSessionArtifacts(sessionId);
        expect(artifacts).toContainEqual(
          expect.objectContaining({ title: 'Control artifact' }),
        );
        return artifacts;
      });
      const workspaceArtifact = artifacts.find(
        (item) => item.workspacePath === 'fixture.txt',
      );
      const checkedHostFile = inspectPath.mock.calls.some(
        ([file]) => file === artifactPath,
      );
      expect(checkedHostFile).toBe(!privateTranscript);
      if (privateTranscript) {
        expect(workspaceArtifact).toBeUndefined();
      } else {
        expect(workspaceArtifact?.status).toBe('available');
        expect(workspaceArtifact?.metadata?.['qwen.workspace.sha256']).toEqual(
          expect.any(String),
        );
      }
    } finally {
      vi.restoreAllMocks();
      await bridge.shutdown();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  'respects workspace ownership on artifact restore and list (private=%s)',
  async (privateTranscript) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifacts-'));
    const workspaceCwd = await fs.realpath(root);
    const fixture = path.join(workspaceCwd, 'fixture.txt');
    const markerFixture = path.join(workspaceCwd, 'marker.txt');
    await fs.writeFile(fixture, 'harmless host fixture');
    await fs.writeFile(markerFixture, 'harmless marker fixture');

    const sessionId = 'restored-artifacts';
    const workspaceMarker = persistedWorkspaceArtifact(sessionId, 'marker.txt');
    const controlMarker = persistedExternalArtifact(
      sessionId,
      'https://example.com/control-marker',
    );
    const handle = makeChannel({
      loadSessionImpl: (): LoadSessionResponse =>
        ({
          artifactSnapshot: {
            v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
            sessionId,
            sequence: 1,
            artifacts: [persistedWorkspaceArtifact(sessionId)],
            tombstonedIds: [workspaceMarker.id, controlMarker.id],
            stickyEphemeralIds: [],
            markerArtifacts: [workspaceMarker, controlMarker],
            warnings: [],
          },
        }) as LoadSessionResponse,
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      artifactSnapshotRuntimeBaseDir: path.join(root, 'runtime'),
      privateTranscript,
      channelFactory: async () => handle.channel,
    });
    const inspectPath = vi.spyOn(fs, 'lstat');
    try {
      const loaded = await bridge.loadSession({ sessionId, workspaceCwd });
      const { artifacts } = await bridge.getSessionArtifacts(sessionId);
      const expected = privateTranscript
        ? []
        : [expect.objectContaining({ workspacePath: 'fixture.txt' })];
      expect(loaded.artifacts ?? []).toEqual(expected);
      expect(artifacts).toEqual(expected);
      expect(loaded.artifactWarnings).toBeUndefined();
      expect(inspectPath.mock.calls.some(([file]) => file === fixture)).toBe(
        !privateTranscript,
      );
      if (privateTranscript) {
        expect(
          inspectPath.mock.calls.some(([file]) => file === markerFixture),
        ).toBe(false);
      }
    } finally {
      inspectPath.mockRestore();
      await bridge.shutdown();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it('keeps private stores from overwriting child artifact snapshots', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifacts-'));
  const workspaceCwd = await fs.realpath(root);
  await fs.writeFile(
    path.join(workspaceCwd, 'fixture.txt'),
    'harmless host fixture',
  );
  const sessionId = 'private-snapshot-keep-workspace';
  const snapshots: unknown[] = [];
  const store = new SessionArtifactStore({
    sessionId,
    workspaceCwd,
    allowWorkspaceArtifacts: false,
    persistence: {
      recordEvent: async () => {},
      recordSnapshot: async (payload) => {
        snapshots.push(payload);
      },
    },
  });
  try {
    await store.restore({
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId,
      sequence: 1,
      artifacts: [
        persistedWorkspaceArtifact(sessionId),
        persistedExternalArtifact(sessionId),
      ],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
    await expect(store.recordSnapshot()).resolves.toEqual([]);
    expect(snapshots).toEqual([]);
    for (let index = 0; index < 50; index++) {
      await store.upsertMany(
        [
          {
            title: `Durable ${index}`,
            url: `https://example.com/private-durable-${index}`,
          },
        ],
        { strict: true },
      );
    }
    expect(snapshots).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('filters private workspace markers and attributes denials accurately', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifacts-'));
  const workspaceCwd = await fs.realpath(root);
  const markerFixture = path.join(workspaceCwd, 'marker.txt');
  await fs.writeFile(markerFixture, 'harmless marker fixture');
  const sessionId = 'private-marker-and-denial';
  const store = new SessionArtifactStore({
    sessionId,
    workspaceCwd,
    allowWorkspaceArtifacts: false,
  });
  const workspaceMarker = persistedWorkspaceArtifact(sessionId, 'marker.txt');
  const controlMarker = persistedExternalArtifact(
    sessionId,
    'https://example.com/control-marker',
  );
  const lstat = vi.spyOn(fs, 'lstat');
  try {
    await store.restore({
      v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
      sessionId,
      sequence: 1,
      artifacts: [],
      tombstonedIds: [workspaceMarker.id, controlMarker.id],
      stickyEphemeralIds: [],
      markerArtifacts: [workspaceMarker, controlMarker],
      warnings: [],
    });
    const markerArtifacts = (
      store as unknown as {
        markerArtifacts: Map<string, PersistedSessionArtifact>;
      }
    ).markerArtifacts;
    expect(markerArtifacts.has(workspaceMarker.id)).toBe(false);
    expect(markerArtifacts.has(controlMarker.id)).toBe(true);
    expect(lstat.mock.calls.some(([file]) => file === markerFixture)).toBe(
      false,
    );

    await expect(store.publishVideoArtifact({})).rejects.toMatchObject({
      message: 'Workspace artifacts are unavailable in private sessions',
      field: 'storage',
    });
    await expect(
      store.upsertMany(
        [
          {
            title: 'Workspace artifact',
            storage: 'workspace',
            workspacePath: 'fixture.txt',
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({ field: 'workspacePath' });
    await expect(
      store.upsertMany(
        [
          {
            title: 'Malformed workspace artifact',
            storage: 'workspace',
            workspacePath: 123 as unknown as string,
          },
        ],
        { strict: true },
      ),
    ).rejects.toMatchObject({
      message: 'Workspace artifacts are unavailable in private sessions',
      field: 'storage',
    });
  } finally {
    lstat.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
