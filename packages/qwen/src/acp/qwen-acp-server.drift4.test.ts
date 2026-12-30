/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOAD_REPLAY_BULK_MODE,
  LOAD_REPLAY_VERSION,
} from '@qwen-code/acp-protocol/child/load-replay.js';
import {
  CHANNEL_ATTENDANCE_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  LOAD_REPLAY_META_KEY,
  LOAD_REPLAY_MODE_META_KEY,
  META_KEYS,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  PREPARE_SHUTDOWN_EXT_METHOD,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer } from '@qwen-code/cli/acp';
import {
  getSessionTranscriptPath,
  Storage,
  TaskRegistry,
  type BashUnifiedTask,
} from '@qwen-code/core';
import { MAX_UNATTENDED_MCP_NOTICES } from './ext/mcp-attendance.js';
import {
  readInterruptedShellSidecar,
  writeInterruptedShellSidecar,
} from './ext/recovered-shells.js';
import { clearDiskTranscriptCacheForTest } from './ext/session-data.js';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';
import { UpdateMetaTracker } from './update-meta.js';

const SID = '33333333-3333-4333-8333-333333333333';
const CAP = 'trusted-parent-secret';
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qwen-drift4-server-'));
  tempDirs.push(dir);
  return dir;
}

function makeShellTask(
  overrides: Partial<BashUnifiedTask> = {},
): BashUnifiedTask {
  return {
    id: 'b-bg-1',
    publicId: 'bg-1',
    sessionId: SID,
    type: 'local_bash',
    kind: 'bash',
    status: 'running',
    description: 'sleep 60',
    command: 'sleep 60',
    startTime: 1_000,
    notified: false,
    executionId: 10,
    isBackgrounded: true,
    output: '',
    toolUseId: 'call-bg-1',
    completionBehavior: 'notify',
    ...overrides,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearDiskTranscriptCacheForTest();
  await disposeCreatedQwenAcpServers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('QwenAcpServer Drift-4: prepare_shutdown and recovered shell ack', () => {
  it('advertises prepare_shutdown only for trusted parents and gates trusted-only methods', async () => {
    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });

    const standalone = setupQwenAcpServer({ parentCapability: undefined });
    const standaloneInit = await standalone.server.initialize({
      protocolVersion: 1,
      clientCapabilities: {
        _meta: { [RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY]: true },
      },
    });
    expect(standaloneInit._meta?.[PREPARE_SHUTDOWN_EXT_METHOD]).toBeUndefined();
    await expect(
      standalone.server.extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {}),
    ).rejects.toThrow('trusted private ACP parent');
    await expect(
      standalone.server.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        { sessionId: SID },
      ),
    ).rejects.toThrow('trusted private ACP parent');
    await expect(
      standalone.server.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted,
        { sessionId: SID },
      ),
    ).rejects.toThrow('trusted private ACP parent');

    const trusted = setupQwenAcpServer({ parentCapability: CAP });
    const trustedInit = await trusted.server.initialize({
      protocolVersion: 1,
      clientCapabilities: {
        _meta: { [RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY]: true },
      },
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });
    expect(trustedInit._meta?.[PREPARE_SHUTDOWN_EXT_METHOD]).toBe(1);
  });

  it('persists active background shells, stops them, and blocks new sessions on prepare_shutdown', async () => {
    const temp = await makeTempDir();
    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    const registry = new TaskRegistry();
    registry.register(makeShellTask({ id: 'b-bg-1', publicId: 'bg-1' }));
    registry.register(
      makeShellTask({
        id: 'b-done',
        publicId: 'done',
        status: 'completed',
        endTime: 1_500,
      }),
    );
    registry.register(
      makeShellTask({
        id: 'b-mon',
        publicId: 'mon',
        kind: 'monitor',
      }),
    );

    const stopTask = vi.fn(async () => {
      // Model the real killed end-state so cleanupNaturallySettledShellSidecars
      // is verified to retain killed (non-natural) sidecars.
      registry.update('b-bg-1', { status: 'killed', endTime: 2_000 });
      return {};
    });
    const { server, live, manager, persistSessionCheckpoint } =
      setupQwenAcpServer({ parentCapability: CAP });
    live.add(SID);
    const config = {
      getSessionId: () => SID,
      getWorkingDir: () => temp,
      getTargetDir: () => temp,
      storage: { getProjectTempDir: () => temp },
    };
    manager['getActiveSessionIds'] = () => [...live];
    manager['get'] = (id: string) =>
      id === SID
        ? {
            sessionId: SID,
            taskRegistry: registry,
            requireConfig: () => config,
            persistSessionCheckpoint,
          }
        : undefined;
    manager['requireSession'] = () => ({
      persistSessionCheckpoint,
      requireConfig: () => config,
    });
    manager['stopTask'] = stopTask;
    // Provide a call context on AcpServer.
    (
      server as unknown as {
        getCallContext: (id: string) => { signal: AbortSignal };
      }
    ).getCallContext = () => ({ signal: new AbortController().signal });

    await server.initialize({
      protocolVersion: 1,
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });

    expect(await server.extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {})).toEqual({});
    expect(persistSessionCheckpoint).toHaveBeenCalledOnce();
    expect(stopTask).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      SID,
      'bg-1',
    );

    const sidecar = readInterruptedShellSidecar(
      path.join(temp, 'background-shells', SID),
      'b-bg-1',
    );
    expect(sidecar).toMatchObject({
      id: 'b-bg-1',
      status: 'cancelled',
      interruptedBy: 'daemon_shutdown',
      command: 'sleep 60',
    });

    // Already-completed shells and monitors are not persisted as interrupted.
    expect(
      readInterruptedShellSidecar(
        path.join(temp, 'background-shells', SID),
        'b-done',
      ),
    ).toBeNull();
    expect(
      readInterruptedShellSidecar(
        path.join(temp, 'background-shells', SID),
        'b-mon',
      ),
    ).toBeNull();

    // Post-shutdown session admission rejects.
    await expect(
      server.newSession({ cwd: temp, mcpServers: [] }),
    ).rejects.toThrow('shutting down');
    await expect(
      server.loadSession({ sessionId: SID, cwd: temp, mcpServers: [] }),
    ).rejects.toThrow('shutting down');
    await expect(
      server.resumeSession({ sessionId: SID, cwd: temp, mcpServers: [] }),
    ).rejects.toThrow('shutting down');
  });

  it('removes the daemon_shutdown sidecar if a shell finishes naturally before stopTask settles', async () => {
    const temp = await makeTempDir();
    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    const registry = new TaskRegistry();
    registry.register(makeShellTask({ id: 'b-race', publicId: 'race' }));

    const stopTask = vi.fn(async () => {
      // Simulate the shell completing naturally just before stopTask kills it.
      registry.update('b-race', { status: 'completed', endTime: 2_000 });
      return {};
    });
    const { server, live, manager, persistSessionCheckpoint } =
      setupQwenAcpServer({ parentCapability: CAP });
    live.add(SID);
    const config = {
      getSessionId: () => SID,
      getWorkingDir: () => temp,
      getTargetDir: () => temp,
      storage: { getProjectTempDir: () => temp },
    };
    manager['getActiveSessionIds'] = () => [...live];
    manager['get'] = (id: string) =>
      id === SID
        ? {
            sessionId: SID,
            taskRegistry: registry,
            requireConfig: () => config,
            persistSessionCheckpoint,
          }
        : undefined;
    manager['requireSession'] = () => ({
      persistSessionCheckpoint,
      requireConfig: () => config,
    });
    manager['stopTask'] = stopTask;
    (
      server as unknown as {
        getCallContext: (id: string) => { signal: AbortSignal };
      }
    ).getCallContext = () => ({ signal: new AbortController().signal });

    await server.initialize({
      protocolVersion: 1,
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });
    await server.extMethod(PREPARE_SHUTDOWN_EXT_METHOD, {});

    expect(
      readInterruptedShellSidecar(
        path.join(temp, 'background-shells', SID),
        'b-race',
      ),
    ).toBeNull();
  });

  it('removes the session_close sidecar if a shell finishes naturally during closeSession', async () => {
    const temp = await makeTempDir();
    const registry = new TaskRegistry();
    registry.register(makeShellTask({ id: 'b-close-race', publicId: 'cr' }));
    registry.register(makeShellTask({ id: 'b-close-kept', publicId: 'ck' }));

    const { server, live, manager, persistSessionCheckpoint } =
      setupQwenAcpServer({ parentCapability: CAP });
    live.add(SID);
    const config = {
      getSessionId: () => SID,
      getWorkingDir: () => temp,
      getTargetDir: () => temp,
      storage: { getProjectTempDir: () => temp },
    };
    manager['get'] = (id: string) =>
      id === SID
        ? {
            sessionId: SID,
            taskRegistry: registry,
            requireConfig: () => config,
            persistSessionCheckpoint,
          }
        : undefined;
    manager['requireSession'] = () => ({
      persistSessionCheckpoint,
      requireConfig: () => config,
    });
    vi.spyOn(AcpServer.prototype, 'closeSession').mockImplementation(
      async () => {
        registry.update('b-close-race', {
          status: 'completed',
          endTime: 2_000,
        });
        live.delete(SID);
      },
    );

    expect(
      await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionClose, {
        sessionId: SID,
      }),
    ).toEqual({ sessionId: SID, closed: true });

    expect(
      readInterruptedShellSidecar(
        path.join(temp, 'background-shells', SID),
        'b-close-race',
      ),
    ).toBeNull();
    expect(
      readInterruptedShellSidecar(
        path.join(temp, 'background-shells', SID),
        'b-close-kept',
      ),
    ).toMatchObject({
      id: 'b-close-kept',
      status: 'cancelled',
      interruptedBy: 'session_close',
    });
  });

  it('delivers recovered shells in bulk loadSession with projected transcript updates and defers .reported until acked', async () => {
    const temp = await makeTempDir();
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(temp);
    const transcriptFile = getSessionTranscriptPath(temp, SID);
    await mkdir(path.dirname(transcriptFile), { recursive: true });
    await writeFile(
      transcriptFile,
      [
        JSON.stringify({
          sessionId: SID,
          cwd: temp,
          version: '1.0.0',
          userType: 'external',
          type: 'user',
          uuid: 'u-1',
          parentUuid: null,
          timestamp: '2026-12-30T00:00:00.000Z',
          message: { role: 'user', content: 'start long background shell' },
        }),
        JSON.stringify({
          sessionId: SID,
          cwd: temp,
          version: '1.0.0',
          userType: 'external',
          type: 'assistant',
          uuid: 'a-1',
          parentUuid: 'u-1',
          timestamp: '2026-12-30T00:00:01.000Z',
          message: {
            id: 'msg-1',
            role: 'assistant',
            model: 'qwen-3.5',
            content: [{ type: 'text', text: 'Started the shell.' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeShellTask({ id: 'b-bg-1', toolUseId: undefined }),
      cwd: temp,
      interruptedBy: 'daemon_shutdown',
    });

    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    const resumeSpy = vi
      .spyOn(AcpServer.prototype, 'resumeSession')
      .mockResolvedValue({});
    const loadSpy = vi
      .spyOn(AcpServer.prototype, 'loadSession')
      .mockResolvedValue({});

    const { server, live, manager, persistSessionCheckpoint } =
      setupQwenAcpServer({
        parentCapability: CAP,
      });
    live.add(SID);
    const config = {
      getSessionId: () => SID,
      getWorkingDir: () => temp,
      getTargetDir: () => temp,
      getSessionArtifactProjectRoot: () => temp,
      storage: { getProjectTempDir: () => temp },
      getPermissionMode: () => 'default',
      isPlanMode: () => false,
    };
    manager['get'] = (id: string) =>
      id === SID
        ? {
            sessionId: SID,
            requireConfig: () => config,
            persistSessionCheckpoint,
            peekQueryRunner: () => ({ getMessages: () => [] }),
          }
        : undefined;
    manager['requireSession'] = () => ({
      persistSessionCheckpoint,
      requireConfig: () => config,
    });

    await server.initialize({
      protocolVersion: 1,
      clientCapabilities: {
        _meta: { [RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY]: true },
      },
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });

    const loaded = await server.loadSession({
      sessionId: SID,
      cwd: temp,
      mcpServers: [],
      _meta: { [LOAD_REPLAY_MODE_META_KEY]: LOAD_REPLAY_BULK_MODE },
    });
    expect(resumeSpy).toHaveBeenCalledOnce();
    expect(loadSpy).not.toHaveBeenCalled();

    const replay = loaded._meta?.[LOAD_REPLAY_META_KEY] as {
      v: number;
      updates: Array<Record<string, unknown>>;
    };
    expect(replay.v).toBe(LOAD_REPLAY_VERSION);
    expect(replay.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'start long background shell' },
        }),
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Started the shell.' },
        }),
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          _meta: expect.objectContaining({
            source: 'background_task_completed',
            [META_KEYS.discreteMessage]: true,
            backgroundTask: expect.objectContaining({
              taskId: 'b-bg-1',
              displayOnly: true,
            }),
          }),
        }),
      ]),
    );

    // Marker is NOT written yet because client advertised recoveredShellReportsAck.
    const reportedPath = path.join(
      temp,
      'background-shells',
      SID,
      'shell-b-bg-1.reported',
    );
    await expect(lstat(reportedPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Ack writes the .reported marker and is idempotent.
    expect(
      await server.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        { sessionId: SID, taskIds: ['b-bg-1'] },
      ),
    ).toEqual({ flushed: 1 });
    expect((await lstat(reportedPath)).isFile()).toBe(true);
    expect(
      await server.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        { sessionId: SID, taskIds: ['b-bg-1'] },
      ),
    ).toEqual({ flushed: 0 });
  });

  it('marks .reported immediately on resumeSession when client did not offer recovery ack', async () => {
    const temp = await makeTempDir();
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeShellTask({ id: 'b-bg-2', toolUseId: undefined }),
      cwd: temp,
      interruptedBy: 'session_close',
    });

    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockResolvedValue({});

    const { server, live, manager, sessionUpdate } = setupQwenAcpServer({
      parentCapability: CAP,
    });
    live.add(SID);
    const config = {
      getSessionId: () => SID,
      getWorkingDir: () => temp,
      getTargetDir: () => temp,
      getSessionArtifactProjectRoot: () => temp,
      storage: { getProjectTempDir: () => temp },
      getPermissionMode: () => 'default',
      isPlanMode: () => false,
    };
    manager['get'] = (id: string) =>
      id === SID
        ? {
            sessionId: SID,
            requireConfig: () => config,
            peekQueryRunner: () => ({ getMessages: () => [] }),
          }
        : undefined;

    await server.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });

    await server.resumeSession({ sessionId: SID, cwd: temp, mcpServers: [] });
    expect(sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SID,
        update: expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          _meta: expect.objectContaining({
            source: 'background_task_completed',
            backgroundTask: expect.objectContaining({
              taskId: 'b-bg-2',
              displayOnly: true,
            }),
          }),
        }),
      }),
    );

    const reportedPath = path.join(
      temp,
      'background-shells',
      SID,
      'shell-b-bg-2.reported',
    );
    expect((await lstat(reportedPath)).isFile()).toBe(true);
  });

  it('does not fail loadSession or resumeSession when the transcript path is unreadable', async () => {
    const temp = await makeTempDir();
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(temp);
    // Replace the transcript path with a directory so readDiskTranscript throws -32010.
    const transcriptFile = getSessionTranscriptPath(temp, SID);
    await mkdir(transcriptFile, { recursive: true });
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeShellTask({ id: 'b-unreadable', toolUseId: 'call-bg-1' }),
      cwd: temp,
      interruptedBy: 'daemon_shutdown',
    });

    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({});
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockResolvedValue({});

    const { server, live, manager, sessionUpdate, persistSessionCheckpoint } =
      setupQwenAcpServer({
        parentCapability: CAP,
      });
    live.add(SID);
    const config = {
      getSessionId: () => SID,
      getWorkingDir: () => temp,
      getTargetDir: () => temp,
      getSessionArtifactProjectRoot: () => temp,
      storage: { getProjectTempDir: () => temp },
      getPermissionMode: () => 'default',
      isPlanMode: () => false,
    };
    manager['get'] = (id: string) =>
      id === SID
        ? {
            sessionId: SID,
            requireConfig: () => config,
            persistSessionCheckpoint,
            peekQueryRunner: () => ({ getMessages: () => [] }),
          }
        : undefined;
    manager['requireSession'] = () => ({
      persistSessionCheckpoint,
      requireConfig: () => config,
    });

    await server.initialize({
      protocolVersion: 1,
      clientCapabilities: {
        _meta: { [RECOVERED_SHELL_REPORTS_ACK_CAPABILITY_KEY]: true },
      },
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });

    // Non-bulk loadSession and resumeSession must resolve despite unreadable transcript.
    await expect(
      server.loadSession({ sessionId: SID, cwd: temp, mcpServers: [] }),
    ).resolves.toBeDefined();
    expect(sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SID,
        update: expect.objectContaining({
          _meta: expect.objectContaining({
            backgroundTask: expect.objectContaining({
              taskId: 'b-unreadable',
            }),
          }),
        }),
      }),
    );

    await expect(
      server.resumeSession({ sessionId: SID, cwd: temp, mcpServers: [] }),
    ).resolves.toBeDefined();

    // Bulk loadSession must also resolve with partial replay metadata and still deliver notices.
    const bulkResult = await server.loadSession({
      sessionId: SID,
      cwd: temp,
      mcpServers: [],
      _meta: { [LOAD_REPLAY_MODE_META_KEY]: LOAD_REPLAY_BULK_MODE },
    });
    const replay = bulkResult._meta?.[LOAD_REPLAY_META_KEY] as {
      v: number;
      partial?: boolean;
      replayError?: string;
      updates: Array<Record<string, unknown>>;
    };
    expect(replay.v).toBe(LOAD_REPLAY_VERSION);
    expect(replay.partial).toBe(true);
    expect(typeof replay.replayError).toBe('string');
    expect(replay.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _meta: expect.objectContaining({
            backgroundTask: expect.objectContaining({
              taskId: 'b-unreadable',
            }),
          }),
        }),
      ]),
    );
  });

  it('skips transcript loading on non-bulk restore when no sidecar directory exists', async () => {
    const temp = await makeTempDir();
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(temp);
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({});
    vi.spyOn(AcpServer.prototype, 'resumeSession').mockResolvedValue({});

    const { server, live, manager, persistSessionCheckpoint } =
      setupQwenAcpServer({
        parentCapability: CAP,
      });
    live.add(SID);
    const config = {
      getSessionId: () => SID,
      getWorkingDir: () => temp,
      getTargetDir: () => temp,
      getSessionArtifactProjectRoot: () => temp,
      storage: { getProjectTempDir: () => temp },
      getPermissionMode: () => 'default',
      isPlanMode: () => false,
    };
    manager['get'] = (id: string) =>
      id === SID
        ? {
            sessionId: SID,
            requireConfig: () => config,
            persistSessionCheckpoint,
            peekQueryRunner: () => ({ getMessages: () => [] }),
          }
        : undefined;
    manager['requireSession'] = () => ({
      persistSessionCheckpoint,
      requireConfig: () => config,
    });

    await server.loadSession({ sessionId: SID, cwd: temp, mcpServers: [] });
    await server.resumeSession({ sessionId: SID, cwd: temp, mcpServers: [] });
    expect(persistSessionCheckpoint).not.toHaveBeenCalled();

    // Once an unreported sidecar with a toolUseId exists, the transcript check runs.
    await writeInterruptedShellSidecar({
      projectTempDir: temp,
      sessionId: SID,
      task: makeShellTask({ id: 'b-needs-check', toolUseId: 'call-1' }),
      cwd: temp,
      interruptedBy: 'daemon_shutdown',
    });
    await server.resumeSession({ sessionId: SID, cwd: temp, mcpServers: [] });
    expect(persistSessionCheckpoint).toHaveBeenCalledTimes(1);
  });
});

describe('QwenAcpServer Drift-4: MCP unattended notification pause (#22863)', () => {
  it('pauses unattended MCP event turns after 20 notices and resumes on user_message_accepted or channel attendance', async () => {
    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    vi.spyOn(AcpServer.prototype, 'prompt').mockResolvedValue({
      stopReason: 'end_turn',
    });

    const interrupt = vi.fn(async () => {});
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: CAP,
    });
    live.add(SID);
    manager['interrupt'] = interrupt;
    (
      server as unknown as {
        getCallContext: (id: string) => { signal: AbortSignal };
      }
    ).getCallContext = () => ({ signal: new AbortController().signal });

    await server.initialize({
      protocolVersion: 1,
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });

    const emitMcpEventNotice = (n: number, status?: string) => {
      const statusXml = status ? `<status>${status}</status>` : '';
      (
        server as unknown as {
          onThreadEvent(sid: string, event: Record<string, unknown>): void;
        }
      ).onThreadEvent(SID, {
        kind: 'messageReplay',
        commandUuid: `cmd-${n}`,
        message: {
          isSynthetic: true,
          commandMode: 'task-notification',
          origin: { kind: 'task-notification', taskType: 'mcp_events' },
          message: {
            content: `<task-notification><task-id>mcpev_001</task-id>${statusXml}<summary>MCP events "ci": 1 unread.</summary></task-notification>`,
          },
        },
      });
    };

    for (let i = 1; i <= MAX_UNATTENDED_MCP_NOTICES; i++) {
      emitMcpEventNotice(i);
    }
    expect(interrupt).not.toHaveBeenCalled();

    // 21st unattended notice is paused and interrupted.
    emitMcpEventNotice(21);
    expect(interrupt).toHaveBeenCalledTimes(1);

    // Terminal subscription-ending notices (completed, failed, or cancelled) are never paused.
    emitMcpEventNotice(22, 'completed');
    emitMcpEventNotice(220, 'failed');
    emitMcpEventNotice(2200, 'cancelled');
    expect(interrupt).toHaveBeenCalledTimes(1);

    // Empty prompt array does NOT count as human attendance.
    await server.prompt({
      sessionId: SID,
      prompt: [],
      _meta: {
        [CHANNEL_PROMPT_META_KEY]: true,
        [CHANNEL_ATTENDANCE_META_KEY]: 'human',
      },
    });
    emitMcpEventNotice(221);
    expect(interrupt).toHaveBeenCalledTimes(2);

    // Automated channel prompt (no attendance metadata) does NOT resume.
    await server.prompt({
      sessionId: SID,
      prompt: [{ type: 'text', text: 'bot webhook' }],
      _meta: { [CHANNEL_PROMPT_META_KEY]: true },
    });
    emitMcpEventNotice(23);
    expect(interrupt).toHaveBeenCalledTimes(3);

    // user_message_accepted resets the unattended counter and resumes delivery.
    expect(
      await server.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted,
        { sessionId: SID },
      ),
    ).toEqual({});
    emitMcpEventNotice(24);
    expect(interrupt).toHaveBeenCalledTimes(3);

    // Exhaust again, then resume via human channel attendance on prompt().
    for (let i = 2; i <= MAX_UNATTENDED_MCP_NOTICES; i++) {
      emitMcpEventNotice(100 + i);
    }
    emitMcpEventNotice(200);
    expect(interrupt).toHaveBeenCalledTimes(4);

    await server.prompt({
      sessionId: SID,
      prompt: [{ type: 'text', text: 'human reply' }],
      _meta: {
        [CHANNEL_PROMPT_META_KEY]: true,
        [CHANNEL_ATTENDANCE_META_KEY]: 'human',
      },
    });
    emitMcpEventNotice(201);
    expect(interrupt).toHaveBeenCalledTimes(4);
  });

  it('does not mute outbound updates or permissions for a human turn after unattended MCP pause', async () => {
    vi.spyOn(AcpServer.prototype, 'initialize').mockResolvedValue({
      protocolVersion: 1,
    });
    const updateMeta = new UpdateMetaTracker(async () => {});
    const interrupt = vi.fn(async () => {});
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: CAP,
      updateMeta,
    });
    live.add(SID);
    manager['interrupt'] = interrupt;
    (
      server as unknown as {
        getCallContext: (id: string) => { signal: AbortSignal };
      }
    ).getCallContext = () => ({ signal: new AbortController().signal });

    await server.initialize({
      protocolVersion: 1,
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAP },
    });

    const emitMcpEventNotice = (n: number) => {
      (
        server as unknown as {
          onThreadEvent(sid: string, event: Record<string, unknown>): void;
        }
      ).onThreadEvent(SID, {
        kind: 'messageReplay',
        commandUuid: `mcp-${n}`,
        message: {
          isSynthetic: true,
          commandMode: 'task-notification',
          origin: { kind: 'task-notification', taskType: 'mcp_events' },
          message: {
            content:
              '<task-notification><task-id>mcpev_mute</task-id><summary>MCP events "ci": 1 unread.</summary></task-notification>',
          },
        },
      });
    };

    for (let i = 1; i <= MAX_UNATTENDED_MCP_NOTICES + 1; i++) {
      emitMcpEventNotice(i);
    }
    // While idle, outbound updates from the refused notice stay suppressed.
    expect(
      updateMeta.shouldSuppressOutboundUpdate(SID, 'agent_message_chunk'),
    ).toBe(true);

    // During the next foreground human turn (even without a promptId), text,
    // tool calls, and permission requests must NOT be suppressed.
    let suppressedChunkDuringPrompt: boolean | undefined;
    let suppressedToolDuringPrompt: boolean | undefined;
    let suppressedPermissionDuringPrompt: boolean | undefined;
    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(async () => {
      suppressedChunkDuringPrompt = updateMeta.shouldSuppressOutboundUpdate(
        SID,
        'agent_message_chunk',
      );
      suppressedToolDuringPrompt = updateMeta.shouldSuppressOutboundUpdate(
        SID,
        'tool_call',
      );
      suppressedPermissionDuringPrompt =
        updateMeta.shouldSuppressOutboundUpdate(SID);
      // A paused MCP notice arriving mid-foreground-turn must not interrupt it.
      for (let i = 1; i <= MAX_UNATTENDED_MCP_NOTICES + 1; i++) {
        emitMcpEventNotice(100 + i);
      }
      return { stopReason: 'end_turn' };
    });

    await server.prompt({
      sessionId: SID,
      prompt: [{ type: 'text', text: 'hello after pause' }],
    });

    expect(suppressedChunkDuringPrompt).toBe(false);
    expect(suppressedToolDuringPrompt).toBe(false);
    expect(suppressedPermissionDuringPrompt).toBe(false);
    // interrupt was only called once for the idle paused notice, not during the foreground turn.
    expect(interrupt).toHaveBeenCalledTimes(1);
  });
});
