/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import * as scanner from '@qwen-code/qwen-code-core/services/session-prompt-time-scanner.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import {
  preloadRestoredSessionTimeline,
  resolveInitialSessionRecencyAt,
  resolvePlainSessionStartCommit,
} from './live-session-timeline.js';
import { makeBridge, makeChannel } from '../internal/testUtils.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../status.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440901';
const FIRST_PROMPT = '2026-06-01T10:00:00.000Z';
const SECOND_PROMPT = '2026-06-01T10:10:00.000Z';
const RECENCY_TIME = '2026-06-01T10:05:00.000Z';

describe('live session timeline authority', () => {
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let chatsDir: string;
  let transcriptPath: string;
  let recencyPath: string;

  beforeEach(async () => {
    runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-live-timeline-'),
    );
    workspaceCwd = path.join(runtimeBaseDir, 'workspace');
    await fs.mkdir(workspaceCwd, { recursive: true });
    chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    recencyPath = path.join(chatsDir, `${SESSION_ID}.recency.json`);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(runtimeBaseDir, { recursive: true, force: true });
  });

  async function writeTranscriptAndRecency(): Promise<void> {
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify({
        uuid: 'u-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: FIRST_PROMPT,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    await fs.writeFile(
      recencyPath,
      JSON.stringify({ version: 1, recencyAt: RECENCY_TIME }),
    );
  }

  it('preloadRestoredSessionTimeline reads both lastUserPromptAt and recencyAt and fails open when absent', async () => {
    const empty = await preloadRestoredSessionTimeline(
      workspaceCwd,
      'missing-session',
      runtimeBaseDir,
    );
    expect(empty.lastUserPromptAt).toBeUndefined();

    await writeTranscriptAndRecency();
    const preloaded = await preloadRestoredSessionTimeline(
      workspaceCwd,
      SESSION_ID,
      runtimeBaseDir,
    );
    expect(preloaded).toEqual({
      lastUserPromptAt: FIRST_PROMPT,
      recencyAt: RECENCY_TIME,
    });
  });

  it.each([true, false])(
    'starts a read-only scan during local load and releases it on success=%s',
    async (success) => {
      await writeTranscriptAndRecency();
      vi.spyOn(scanner, 'hasRustPromptTimeScanHelper').mockReturnValue(true);
      vi.spyOn(scanner, 'getRustPromptTimeScanMinBytes').mockReturnValue(0);
      const dispose = vi.fn();
      const get = vi.fn(async () => undefined);
      const start = vi
        .spyOn(scanner, 'startPromptTimeScanBatch')
        .mockReturnValue({
          lookup: { get, wasIncluded: () => true },
          settled: Promise.resolve(),
          dispose,
        });
      const handle = makeChannel({
        loadSessionImpl: async () => {
          await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
          expect(start.mock.calls[0][0][0].filePath).toBe(transcriptPath);
          expect(start.mock.calls[0][1].signal?.aborted).toBe(false);
          if (!success) throw new Error('restore failed');
          return {};
        },
      });
      const bridge = makeBridge({
        boundWorkspace: workspaceCwd,
        artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
        channelFactory: async () => handle.channel,
        readLocalTranscriptPage: vi.fn(),
      });
      try {
        const load = bridge.loadSession({
          workspaceCwd,
          sessionId: SESSION_ID,
        });
        if (success) {
          await load;
          expect(bridge.getSessionSummary(SESSION_ID).lastUserPromptAt).toBe(
            FIRST_PROMPT,
          );
          expect(get).toHaveBeenCalledOnce();
          expect(dispose).toHaveBeenCalledOnce();
        } else {
          await expect(load).rejects.toThrow();
          expect(start.mock.calls[0][1].signal?.aborted).toBe(true);
          expect(await fs.readdir(chatsDir)).not.toContain(
            `${SESSION_ID}.prompt-time.json`,
          );
        }
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('prewarms lastUserPromptAt on restore, updates on child notifications, and clears on deleteMessageGroups', async () => {
    await writeTranscriptAndRecency();
    const handle = makeChannel({
      loadSessionImpl: async () => ({}),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionMessagesDelete) {
          return { deletedGroupIds: ['group-1'], deletedPromptIds: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      channelFactory: async () => handle.channel,
    });

    try {
      await bridge.loadSession({
        workspaceCwd,
        sessionId: SESSION_ID,
      });

      const restored = bridge.getSessionSummary(SESSION_ID);
      expect(restored.lastUserPromptAt).toBe(FIRST_PROMPT);
      expect(restored.recencyAt).toBe(RECENCY_TIME);
      expect(
        bridge.listWorkspaceSessions(workspaceCwd)[0]?.lastUserPromptAt,
      ).toBe(FIRST_PROMPT);

      // Live notification updates in-memory authoritative lastUserPromptAt immediately.
      await handle.agentConnection.extNotification(
        'qwen/notify/session/last-user-prompt',
        { v: 1, sessionId: SESSION_ID, timestamp: SECOND_PROMPT },
      );
      await vi.waitFor(() => {
        expect(bridge.getSessionSummary(SESSION_ID).lastUserPromptAt).toBe(
          SECOND_PROMPT,
        );
      });

      // Notification with timestamp: null clears in-memory authority.
      await handle.agentConnection.extNotification(
        'qwen/notify/session/last-user-prompt',
        { v: 1, sessionId: SESSION_ID, timestamp: null },
      );
      await vi.waitFor(() => {
        expect(
          bridge.getSessionSummary(SESSION_ID).lastUserPromptAt,
        ).toBeUndefined();
      });

      // Re-populate via notification, then verify deleteMessageGroups defensively clears it
      // even when the child emits no follow-up notification.
      await handle.agentConnection.extNotification(
        'qwen/notify/session/last-user-prompt',
        { v: 1, sessionId: SESSION_ID, timestamp: SECOND_PROMPT },
      );
      await vi.waitFor(() => {
        expect(bridge.getSessionSummary(SESSION_ID).lastUserPromptAt).toBe(
          SECOND_PROMPT,
        );
      });
      await bridge.deleteMessageGroups(SESSION_ID, {
        snapshot: 'v1',
        groupIds: ['group-1'],
      });
      expect(
        bridge.getSessionSummary(SESSION_ID).lastUserPromptAt,
      ).toBeUndefined();

      // Persisted transcript read still returns the surviving prompt timestamp.
      const svc = new SessionService(workspaceCwd, { runtimeBaseDir });
      expect(await svc.getLastUserPromptAt(SESSION_ID)).toBe(FIRST_PROMPT);
    } finally {
      await bridge.shutdown();
    }
  });

  it('ignores the host timeline on private restore and clears only memory on deletion', async () => {
    await writeTranscriptAndRecency();
    writeSessionTitleSidecar(
      sessionTitleSidecarPath(chatsDir, SESSION_ID),
      'Host private title',
      'manual',
    );
    const write = vi.spyOn(SessionService.prototype, 'setLastUserPromptAt');
    const handle = makeChannel({
      loadSessionImpl: async () => ({}),
      extMethodImpl: async () => ({
        deletedGroupIds: ['group-1'],
        deletedPromptIds: [],
      }),
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      privateTranscript: true,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      channelFactory: async () => handle.channel,
      readLocalTranscriptPage: vi.fn(),
    });
    try {
      await bridge.loadSession({ workspaceCwd, sessionId: SESSION_ID });
      const summary = () =>
        bridge.getSessionSummary(SESSION_ID).lastUserPromptAt;
      const restored = bridge.getSessionSummary(SESSION_ID);
      expect(restored.recencyAt).toBeUndefined();
      expect(restored.displayName).toBeUndefined();
      expect(summary()).toBeUndefined();
      await handle.agentConnection.extNotification(
        'qwen/notify/session/last-user-prompt',
        { v: 1, sessionId: SESSION_ID, timestamp: SECOND_PROMPT },
      );
      await vi.waitFor(() => expect(summary()).toBe(SECOND_PROMPT));
      await bridge.deleteMessageGroups(SESSION_ID, {
        snapshot: 'v1',
        groupIds: ['group-1'],
      });
      expect(summary()).toBeUndefined();
      expect(write).not.toHaveBeenCalled();
    } finally {
      await bridge.shutdown();
    }
  });

  it('serves private transcript pages from the child and skips host transcript stamping', async () => {
    const childPage = {
      v: 1,
      sessionId: SESSION_ID,
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'child-private-page' },
          },
        },
      ],
      hasMore: false,
    };
    const extCalls: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    const handle = makeChannel({
      loadSessionImpl: async () => ({}),
      extMethodImpl: async (method, params) => {
        extCalls.push({ method, params });
        if (method === SERVE_STATUS_EXT_METHODS.sessionTranscript) {
          return childPage;
        }
        return {};
      },
    });
    const readLocalTranscriptPage = vi.fn().mockResolvedValue({
      ...childPage,
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'host-sentinel-page' },
          },
        },
      ],
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      privateTranscript: true,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      channelFactory: async () => handle.channel,
      readLocalTranscriptPage,
    });
    try {
      const loaded = await bridge.loadSession({
        workspaceCwd,
        sessionId: SESSION_ID,
        historyReplay: 'response',
        historyPageSize: 10,
      });
      expect(loaded.attached).toBe(false);
      const page = await bridge.getSessionTranscriptPage({
        sessionId: SESSION_ID,
        direction: 'backward',
        limit: 10,
      });
      expect(JSON.stringify(page)).toContain('child-private-page');
      expect(JSON.stringify(page)).not.toContain('host-sentinel-page');
      expect(readLocalTranscriptPage).not.toHaveBeenCalled();
      expect(
        extCalls.some(
          (call) =>
            call.method === SERVE_STATUS_EXT_METHODS.sessionTranscript &&
            call.params['flushOnly'] === true,
        ),
      ).toBe(false);

      const transcriptPathSpy = vi.spyOn(
        SessionService.prototype,
        'getSessionTranscriptPath',
      );
      try {
        const warm = await bridge.loadSession({
          workspaceCwd,
          sessionId: SESSION_ID,
          historyReplay: 'response',
          historyPageSize: 10,
        });
        expect(warm.attached).toBe(true);
        expect(JSON.stringify(warm.compactedReplay)).toContain(
          'child-private-page',
        );
        expect(readLocalTranscriptPage).not.toHaveBeenCalled();
        expect(transcriptPathSpy).not.toHaveBeenCalled();
      } finally {
        transcriptPathSpy.mockRestore();
      }
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps private fresh zero-turn recency in memory and skips host reads', () => {
    const read = vi.spyOn(SessionService.prototype, 'readSessionRecencyAt');
    const initialize = vi.spyOn(
      SessionService.prototype,
      'initializeSessionRecencyAt',
    );
    expect(
      resolveInitialSessionRecencyAt(
        workspaceCwd,
        SESSION_ID,
        RECENCY_TIME,
        runtimeBaseDir,
        {
          executionEngine: undefined,
          freshZeroTurn: true,
          hostFs: false,
        },
      ),
    ).toBe(RECENCY_TIME);
    expect(
      resolveInitialSessionRecencyAt(
        workspaceCwd,
        SESSION_ID,
        RECENCY_TIME,
        runtimeBaseDir,
        {
          executionEngine: undefined,
          lifecycleReason: 'load',
          hostFs: false,
        },
      ),
    ).toBeUndefined();
    expect(
      resolveInitialSessionRecencyAt(
        workspaceCwd,
        SESSION_ID,
        RECENCY_TIME,
        runtimeBaseDir,
        { executionEngine: undefined, hostFs: false },
      ),
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
  });

  it('keeps private plain spawns off host git and preserves explicit baseCommit', async () => {
    const repo = path.join(runtimeBaseDir, 'repo');
    await fs.mkdir(repo);
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'T',
      GIT_AUTHOR_EMAIL: 't@e',
      GIT_COMMITTER_NAME: 'T',
      GIT_COMMITTER_EMAIL: 't@e',
    };
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        env: gitEnv,
      }).trim();
    git('init', '-q', '-b', 'main');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a');
    git('add', '.');
    git('commit', '-qm', 'init');
    const head = git('rev-parse', 'HEAD');

    expect(resolvePlainSessionStartCommit(repo, undefined, false, true)).toBe(
      head,
    );
    expect(
      resolvePlainSessionStartCommit(repo, undefined, false, false),
    ).toBeUndefined();
    expect(
      resolvePlainSessionStartCommit(repo, 'explicit-base', false, false),
    ).toBe('explicit-base');
    expect(
      resolvePlainSessionStartCommit(repo, null, false, false),
    ).toBeUndefined();

    const privateHandle = makeChannel();
    const privateBridge = makeBridge({
      boundWorkspace: repo,
      privateTranscript: true,
      channelFactory: async () => privateHandle.channel,
    });
    try {
      const session = await privateBridge.spawnOrAttach({
        workspaceCwd: repo,
      });
      expect(
        privateBridge.getSessionSummary(session.sessionId).baseCommit,
      ).toBeUndefined();
    } finally {
      await privateBridge.shutdown();
    }

    const explicitHandle = makeChannel();
    const explicitBridge = makeBridge({
      boundWorkspace: repo,
      privateTranscript: true,
      channelFactory: async () => explicitHandle.channel,
    });
    try {
      const session = await explicitBridge.spawnOrAttach({
        workspaceCwd: repo,
        baseCommit: 'explicit-base',
      });
      expect(
        explicitBridge.getSessionSummary(session.sessionId).baseCommit,
      ).toBe('explicit-base');
    } finally {
      await explicitBridge.shutdown();
    }
  });

  it('keeps private prompt-ledger host reads and writes disabled', async () => {
    const handle = makeChannel();
    const transcriptTailUuid = vi.fn(() => 'host-tail');
    const appendSync = vi.fn();
    const appendEntrySync = vi.fn();
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      privateTranscript: true,
      channelFactory: async () => handle.channel,
      promptLedger: { transcriptTailUuid, appendSync, appendEntrySync },
    });
    try {
      const session = await bridge.spawnOrAttach({
        workspaceCwd,
      });
      const result = await bridge.sendPrompt(
        session.sessionId,
        {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'private ledger probe' }],
        },
        undefined,
        { promptId: 'private-ledger-prompt' },
      );
      expect(result.stopReason).toBe('end_turn');
      expect(transcriptTailUuid).not.toHaveBeenCalled();
      expect(appendSync).not.toHaveBeenCalled();
      expect(appendEntrySync).not.toHaveBeenCalled();
    } finally {
      await bridge.shutdown();
    }
  });

  it('keeps private rewind prompt-time clears in memory without a host write', async () => {
    await writeTranscriptAndRecency();
    const write = vi.spyOn(SessionService.prototype, 'setLastUserPromptAt');
    const handle = makeChannel({
      loadSessionImpl: async () => ({}),
      extMethodImpl: async (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots) {
          return {
            snapshots: [
              {
                promptId: 'prompt-1',
                daemonPromptId: 'daemon-target',
                turnIndex: 0,
              },
            ],
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionRewind) {
          return { targetTurnIndex: 0, filesChanged: [], filesFailed: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      privateTranscript: true,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      channelFactory: async () => handle.channel,
    });
    try {
      await bridge.loadSession({ workspaceCwd, sessionId: SESSION_ID });
      await handle.agentConnection.extNotification(
        'qwen/notify/session/last-user-prompt',
        { v: 1, sessionId: SESSION_ID, timestamp: SECOND_PROMPT },
      );
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(SESSION_ID).lastUserPromptAt).toBe(
          SECOND_PROMPT,
        ),
      );
      await handle.agentConnection.sessionUpdate({
        sessionId: SESSION_ID,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'rewind target' },
          _meta: { promptId: 'daemon-target' },
        },
      });
      await vi.waitFor(() => {
        expect(
          JSON.stringify(bridge.getSessionReplaySnapshot(SESSION_ID)),
        ).toContain('daemon-target');
      });
      await bridge.rewindSession(SESSION_ID, { promptId: 'prompt-1' });
      expect(
        bridge.getSessionSummary(SESSION_ID).lastUserPromptAt,
      ).toBeUndefined();
      expect(write).not.toHaveBeenCalled();
    } finally {
      await bridge.shutdown();
    }
  });

  it('clears lastUserPromptAt after rewindSession completes', async () => {
    await writeTranscriptAndRecency();
    const handle = makeChannel({
      loadSessionImpl: async () => ({}),
      extMethodImpl: async (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots) {
          return {
            snapshots: [
              {
                promptId: 'prompt-1',
                daemonPromptId: 'daemon-target',
                turnIndex: 0,
              },
            ],
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionRewind) {
          return { targetTurnIndex: 0, filesChanged: [], filesFailed: [] };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      channelFactory: async () => handle.channel,
    });

    try {
      await bridge.loadSession({
        workspaceCwd,
        sessionId: SESSION_ID,
      });
      expect(bridge.getSessionSummary(SESSION_ID).lastUserPromptAt).toBe(
        FIRST_PROMPT,
      );

      await handle.agentConnection.sessionUpdate({
        sessionId: SESSION_ID,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'rewind target' },
          _meta: { promptId: 'daemon-target' },
        },
      });
      await vi.waitFor(() => {
        expect(
          JSON.stringify(bridge.getSessionReplaySnapshot(SESSION_ID)),
        ).toContain('daemon-target');
      });

      await bridge.rewindSession(SESSION_ID, { promptId: 'prompt-1' });
      expect(
        bridge.getSessionSummary(SESSION_ID).lastUserPromptAt,
      ).toBeUndefined();

      const svc = new SessionService(workspaceCwd, { runtimeBaseDir });
      expect(await svc.getLastUserPromptAt(SESSION_ID)).toBe(FIRST_PROMPT);
    } finally {
      await bridge.shutdown();
    }
  });
});
