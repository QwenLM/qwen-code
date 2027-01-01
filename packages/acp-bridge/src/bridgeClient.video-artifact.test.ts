/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  rebuildSessionArtifactSnapshot,
  stableSessionArtifactId,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { BridgeClient } from './bridgeClient.js';
import { SessionArtifactStore } from './session/sessionArtifacts.js';

describe('BridgeClient video delivery', () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-video-bridge-'));
  });
  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it('publishes and restores videos relative to the workspace, even with a namesake at the root', async () => {
    const sessionId = 'worktree-session';
    const taskId = 'vid_' + 'b'.repeat(32);
    const workspacePath = 'generated-videos/' + taskId + '.mp4';
    const worktree = '.qwen/worktrees/feature';
    const cwd = path.join(workspace, worktree);
    const recordEvent = vi.fn().mockResolvedValue(undefined);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      videoOutputCwd: () => cwd,
      persistence: { recordEvent, recordSnapshot: vi.fn() },
    });
    const input = {
      sessionId,
      turnId: 't1',
      toolCallId: 'call',
      sizeBytes: 3,
      workspacePath,
      mimeType: 'video/mp4',
      metadata: { taskId, role: 'video' },
    };
    for (const dir of [workspace, cwd])
      await fs.mkdir(path.join(dir, 'generated-videos'), { recursive: true });
    await fs.writeFile(path.join(workspace, workspacePath), 'bad');
    await expect(store.publishVideoArtifact(input)).rejects.toThrow();
    expect(recordEvent).not.toHaveBeenCalled();
    const file = path.join(cwd, workspacePath);
    await fs.writeFile(file, 'mp4');
    const { artifactId } = await store.publishVideoArtifact(input);
    const expected = {
      id: artifactId,
      status: 'available',
      workspacePath: worktree + '/' + workspacePath,
    };
    const snapshot = rebuildSessionArtifactSnapshot([
      {
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload: recordEvent.mock.calls[0][0],
      },
    ])!;
    const saved = snapshot.artifacts[0];
    expect(saved).toMatchObject(expected);
    const legacy = {
      ...saved,
      workspacePath,
      status: 'missing' as const,
      id: stableSessionArtifactId(sessionId, 'workspace:' + workspacePath),
    };
    for (const artifact of [legacy, saved]) {
      expect(
        await store.restore({ ...snapshot, artifacts: [artifact] }),
      ).toEqual([]);
      expect(await store.listRestored()).toMatchObject([expected]);
      expect(await store.get(artifactId)).toMatchObject(expected);
    }
    await store.restore({
      ...snapshot,
      artifacts: [legacy],
      tombstonedIds: [artifactId],
    });
    expect(await store.listRestored()).toEqual([]);
    await store.restore(snapshot);
    await fs.unlink(file);
    await expect(store.publishVideoArtifact(input)).rejects.toThrow();
    if (process.platform !== 'win32') {
      await fs.symlink(path.join(workspace, workspacePath), file);
      await expect(store.publishVideoArtifact(input)).rejects.toThrow();
      await store.restore({ ...snapshot, artifacts: [legacy] });
      expect(await store.listRestored()).toMatchObject([{ status: 'missing' }]);
    }
    expect(recordEvent).toHaveBeenCalledTimes(1);
  });

  it('journals each video output once under the original turn and rejects foreign or invalid roles', async () => {
    const sessionId = 'video-session';
    const recordEvent = vi.fn().mockResolvedValue(undefined);
    const store = new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspace,
      persistence: { recordEvent, recordSnapshot: vi.fn() },
    });
    const taskId = 'vid_' + 'a'.repeat(32);
    const video = {
      sessionId,
      turnId: 'p1',
      toolCallId: 'c1',
      sizeBytes: 3,
      metadata: { taskId, role: 'video' },
      workspacePath: 'generated-videos/' + taskId + '.mp4',
      mimeType: 'video/mp4',
    };
    const frame = {
      ...video,
      metadata: { taskId, role: 'lastFrame' },
      workspacePath: 'generated-videos/' + taskId + '-last-frame.jpg',
      mimeType: 'image/jpeg',
    };
    await fs.mkdir(path.join(workspace, 'generated-videos'));
    for (const input of [video, frame])
      await fs.writeFile(path.join(workspace, input.workspacePath), '123');
    await expect(
      store.publishVideoArtifact({ ...video, sessionId: 'other' }),
    ).rejects.toThrow();
    await expect(
      store.publishVideoArtifact({ ...video, workspacePath: '../secret.mp4' }),
    ).rejects.toThrow();
    await expect(
      store.publishVideoArtifact({ ...video, metadata: frame.metadata }),
    ).rejects.toThrow();
    await expect(
      store.publishVideoArtifact({ ...video, sizeBytes: 42 }),
    ).rejects.toThrow('changed before publication');
    recordEvent.mockRejectedValueOnce(new Error('write failed'));
    await expect(store.publishVideoArtifact(video)).rejects.toThrow(
      'write failed',
    );
    expect(await store.listRestored()).toHaveLength(0);
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId,
      events: { publish },
      artifacts: store,
      artifactWorkspaceReady: false,
      promptActive: true,
      activePromptId: 'a-different-prompt',
    };
    const bridge = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      vi.fn() as never,
      { request: vi.fn() } as never,
      0,
      Infinity,
    );
    const request = (params: typeof video) =>
      bridge.extMethod('_qwencode/publish_video_artifact', params);
    await expect(request(video)).resolves.toEqual({ accepted: false });
    entry.artifactWorkspaceReady = true;
    const first = await request(video);
    expect(first).toEqual({ accepted: true, artifactId: expect.any(String) });
    await expect(request(video)).resolves.toEqual(first);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'artifact_changed',
        promptId: 'p1',
        data: expect.objectContaining({
          sessionId,
          change: expect.objectContaining({
            action: 'created',
            artifact: expect.objectContaining({
              turnId: 'p1',
              kind: 'video',
              toolCallId: 'c1',
            }),
          }),
        }),
      }),
    );
    await request(frame);
    expect(recordEvent).toHaveBeenCalledTimes(3);
    expect(await store.listRestored()).toMatchObject([
      {
        turnId: 'p1',
        toolCallId: 'c1',
        kind: 'video',
        title: taskId + '.mp4',
        storage: 'workspace',
        metadata: { taskId, role: 'video' },
      },
      {
        turnId: 'p1',
        toolCallId: 'c1',
        kind: 'image',
        title: taskId + '-last-frame.jpg',
        storage: 'workspace',
        metadata: { taskId, role: 'lastFrame' },
      },
    ]);
  });
});
