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
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { expect, it, vi } from 'vitest';
import { makeBridge, makeChannel } from './internal/testUtils.js';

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
    await fs.writeFile(fixture, 'harmless host fixture');

    const sessionId = 'restored-artifacts';
    const handle = makeChannel({
      loadSessionImpl: (): LoadSessionResponse =>
        ({
          artifactSnapshot: {
            v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
            sessionId,
            sequence: 1,
            artifacts: [
              {
                id: stableSessionArtifactId(sessionId, 'workspace:fixture.txt'),
                kind: 'file',
                storage: 'workspace',
                source: 'hook',
                status: 'available',
                title: 'Workspace fixture',
                workspacePath: 'fixture.txt',
                retention: 'restorable',
                createdAt: '2026-07-04T00:00:00.000Z',
                updatedAt: '2026-07-04T00:00:00.000Z',
              },
            ],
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
    } finally {
      inspectPath.mockRestore();
      await bridge.shutdown();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
