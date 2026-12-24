/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Content, GenerateContentResponse } from '@google/genai';
import type {
  AgentSideConnection,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import {
  Config,
  LlmClient,
  Storage,
  StreamEventType,
  writeWorkflowSnapshot,
  type LlmChat,
  type WorkflowSnapshot,
} from '@qwen-code/qwen-code-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { Session } from './Session.js';

function createResponseStream(text: string) {
  return (async function* () {
    yield {
      type: StreamEventType.CHUNK,
      value: {
        candidates: [{ content: { parts: [{ text }] } }],
      } as unknown as GenerateContentResponse,
    };
  })();
}

function createStubChat(
  replyForRequest: (request: unknown) => string,
): LlmChat {
  let history: Content[] = [];
  return {
    sendMessageStream: vi.fn(async (_model, params: { message?: unknown }) =>
      createResponseStream(replyForRequest(params.message)),
    ),
    getHistory: vi.fn(() => history),
    getHistoryShallow: vi.fn(() => history),
    getHistoryToolCallFingerprints: vi.fn(() => new Map<string, string>()),
    addHistory: vi.fn((content: Content) => {
      history = [...history, content];
    }),
    setHistory: vi.fn((next: Content[]) => {
      history = [...next];
    }),
    stripOrphanedUserEntriesFromHistory: vi.fn(),
    truncateHistory: vi.fn((count: number) => {
      history = history.slice(0, count);
    }),
    setSystemInstruction: vi.fn(),
    setTools: vi.fn(),
    getTools: vi.fn(() => []),
    getLastPromptTokenCount: vi.fn(() => 0),
    getLastRequestMaxOutputTokens: vi.fn(() => 0),
    getUserContentPushCount: vi.fn(() => 0),
    maybeIncludeSchemaDepthContext: vi.fn(),
  } as unknown as LlmChat;
}

function createLoadedSettings(): LoadedSettings {
  const empty = { settings: {}, originalSettings: {} };
  return {
    merged: {},
    isTrusted: true,
    user: empty,
    workspace: empty,
    recomputeMerged: vi.fn(),
    forScope: vi.fn((scope: SettingScope) =>
      scope === SettingScope.Workspace ? empty : empty,
    ),
    setValue: vi.fn(),
    reloadScopeFromDisk: vi.fn(),
    reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
  } as unknown as LoadedSettings;
}

describe('cross-workspace background workflow notification isolation (#21886)', () => {
  let root: string;
  let runtimeBaseDir: string;
  let workspaceA: string;
  let workspaceB: string;
  const sessionsToDispose: Session[] = [];

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'qwen-wf-isolation-'));
    runtimeBaseDir = path.join(root, '.qwen');
    workspaceA = realpathSync(
      mkdirSync(path.join(root, 'workspace-a'), { recursive: true })!,
    );
    workspaceB = realpathSync(
      mkdirSync(path.join(root, 'workspace-b'), { recursive: true })!,
    );
  });

  afterEach(() => {
    while (sessionsToDispose.length > 0) {
      sessionsToDispose.pop()?.dispose();
    }
    Storage.setRuntimeBaseDir(null);
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function createWorkspaceSession(params: {
    sessionId: string;
    workspaceDir: string;
    client: AgentSideConnection;
    replyText: string;
  }): { config: Config; session: Session } {
    const config = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () =>
        new Config({
          sessionId: params.sessionId,
          targetDir: params.workspaceDir,
          cwd: params.workspaceDir,
          debugMode: false,
          model: 'test-model',
          chatRecording: true,
          bareMode: true,
          skipStartupContext: true,
        }),
    );

    const chat = createStubChat(() => params.replyText);
    const llmClient = new LlmClient(config);
    (llmClient as unknown as { chat: LlmChat }).chat = chat;
    vi.spyOn(llmClient, 'isInitialized').mockReturnValue(true);
    vi.spyOn(llmClient, 'refreshStartupContextReminder').mockResolvedValue(
      undefined,
    );
    vi.spyOn(llmClient, 'refreshSystemInstruction').mockResolvedValue(
      undefined,
    );
    vi.spyOn(llmClient, 'setTools').mockResolvedValue(undefined);
    vi.spyOn(config, 'getLlmClient').mockReturnValue(llmClient);

    const session = new Session(
      params.sessionId,
      config,
      params.client,
      createLoadedSettings(),
    );
    sessionsToDispose.push(session);
    return { config, session };
  }

  it('persists concurrent background workflow notifications and snapshots exclusively to each owning workspace session', async () => {
    const sessionIdA = '550e8400-e29b-41d4-a716-4466554400a1';
    const sessionIdB = '550e8400-e29b-41d4-a716-4466554400b2';
    const runIdA = 'wf_aaaa000000000001';
    const runIdB = 'wf_bbbb000000000002';

    const updatesBySession = new Map<string, SessionNotification[]>();
    const endedBackgroundTurns = new Set<string>();
    const sharedClient = {
      sessionUpdate: vi.fn(async (notification: SessionNotification) => {
        const list = updatesBySession.get(notification.sessionId) ?? [];
        list.push(notification);
        updatesBySession.set(notification.sessionId, list);
      }),
      requestPermission: vi.fn().mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
      extMethod: vi.fn().mockResolvedValue({
        messages: [],
        hasQueuedPrompt: false,
      }),
      extNotification: vi.fn(
        async (method: string, params?: Record<string, unknown>) => {
          if (
            method === '_qwencode/end_turn' &&
            params?.['source'] === 'background_notification' &&
            typeof params['sessionId'] === 'string'
          ) {
            endedBackgroundTurns.add(params['sessionId']);
          }
        },
      ),
    } as unknown as AgentSideConnection;

    const a = createWorkspaceSession({
      sessionId: sessionIdA,
      workspaceDir: workspaceA,
      client: sharedClient,
      replyText: 'Acknowledged workflow A.',
    });
    const b = createWorkspaceSession({
      sessionId: sessionIdB,
      workspaceDir: workspaceB,
      client: sharedClient,
      replyText: 'Acknowledged workflow B.',
    });

    const now = Date.now();
    const taskA = a.config.getWorkflowRunRegistry().register({
      runId: runIdA,
      parentSessionId: sessionIdA,
      description: 'workspace-a-workflow',
      status: 'running',
      startTime: now,
      outputFile: '',
      meta: null,
      abortController: new AbortController(),
      isBackgrounded: true,
    });
    const taskB = b.config.getWorkflowRunRegistry().register({
      runId: runIdB,
      parentSessionId: sessionIdB,
      description: 'workspace-b-workflow',
      status: 'running',
      startTime: now + 1,
      outputFile: '',
      meta: null,
      abortController: new AbortController(),
      isBackgrounded: true,
    });

    // Complete both background workflows concurrently across the two workspaces.
    a.config.getWorkflowRunRegistry().complete(runIdA, { ok: 'A' }, now + 10);
    b.config.getWorkflowRunRegistry().complete(runIdB, { ok: 'B' }, now + 11);

    await vi.waitFor(() => {
      expect(endedBackgroundTurns.has(sessionIdA)).toBe(true);
      expect(endedBackgroundTurns.has(sessionIdB)).toBe(true);
    });
    await Promise.all([
      writeWorkflowSnapshot(a.config, taskA),
      writeWorkflowSnapshot(b.config, taskB),
      a.session.waitForActiveTurnsToSettle(),
      b.session.waitForActiveTurnsToSettle(),
    ]);
    await Promise.all([
      a.config.getChatRecordingService()?.flush(),
      b.config.getChatRecordingService()?.flush(),
    ]);

    const transcriptPathA = path.join(
      a.config.storage.getProjectDir(),
      'chats',
      `${sessionIdA}.jsonl`,
    );
    const transcriptPathB = path.join(
      b.config.storage.getProjectDir(),
      'chats',
      `${sessionIdB}.jsonl`,
    );
    expect(transcriptPathA).not.toBe(transcriptPathB);
    expect(existsSync(transcriptPathA)).toBe(true);
    expect(existsSync(transcriptPathB)).toBe(true);

    const transcriptA = readFileSync(transcriptPathA, 'utf8');
    const transcriptB = readFileSync(transcriptPathB, 'utf8');

    type TranscriptRecord = {
      subtype?: string;
      cwd?: string;
      sessionId?: string;
      backgroundTurn?: { turnId?: string; taskId?: string; kind?: string };
    };
    const recordsA = transcriptA
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as TranscriptRecord);
    const recordsB = transcriptB
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as TranscriptRecord);

    const noticeA = recordsA.find(
      (record) => record.subtype === 'notification',
    );
    const noticeB = recordsB.find(
      (record) => record.subtype === 'notification',
    );
    expect(noticeA?.sessionId).toBe(sessionIdA);
    expect(noticeA?.cwd).toBe(workspaceA);
    expect(noticeA?.backgroundTurn?.taskId).toBe(runIdA);
    expect(noticeA?.backgroundTurn?.kind).toBe('workflow');
    expect(noticeA?.backgroundTurn?.turnId).toMatch(
      new RegExp(`^${sessionIdA}########notification`),
    );
    expect(transcriptA).toContain('<task-notification>');
    expect(transcriptA).toContain(`<task-id>${runIdA}</task-id>`);
    expect(transcriptA).not.toContain(runIdB);

    expect(noticeB?.sessionId).toBe(sessionIdB);
    expect(noticeB?.cwd).toBe(workspaceB);
    expect(noticeB?.backgroundTurn?.taskId).toBe(runIdB);
    expect(noticeB?.backgroundTurn?.kind).toBe('workflow');
    expect(noticeB?.backgroundTurn?.turnId).toMatch(
      new RegExp(`^${sessionIdB}########notification`),
    );
    expect(transcriptB).toContain('<task-notification>');
    expect(transcriptB).toContain(`<task-id>${runIdB}</task-id>`);
    expect(transcriptB).not.toContain(runIdA);

    // Each workflow snapshot exists solely under its owning workspace project dir.
    expect(
      existsSync(a.config.storage.getWorkflowRunSnapshotPath(runIdA)),
    ).toBe(true);
    expect(
      existsSync(a.config.storage.getWorkflowRunSnapshotPath(runIdB)),
    ).toBe(false);
    expect(
      existsSync(b.config.storage.getWorkflowRunSnapshotPath(runIdB)),
    ).toBe(true);
    expect(
      existsSync(b.config.storage.getWorkflowRunSnapshotPath(runIdA)),
    ).toBe(false);

    const snapshotA = JSON.parse(
      readFileSync(a.config.storage.getWorkflowRunSnapshotPath(runIdA), 'utf8'),
    ) as WorkflowSnapshot;
    const snapshotB = JSON.parse(
      readFileSync(b.config.storage.getWorkflowRunSnapshotPath(runIdB), 'utf8'),
    ) as WorkflowSnapshot;
    expect(snapshotA.parentSessionId).toBe(sessionIdA);
    expect(snapshotB.parentSessionId).toBe(sessionIdB);

    // ACP updates on the shared connection stay scoped to each session.
    const serializedUpdatesA = JSON.stringify(
      updatesBySession.get(sessionIdA) ?? [],
    );
    const serializedUpdatesB = JSON.stringify(
      updatesBySession.get(sessionIdB) ?? [],
    );
    expect(serializedUpdatesA).toContain('Acknowledged workflow A.');
    expect(serializedUpdatesA).not.toContain(runIdB);
    expect(serializedUpdatesB).toContain('Acknowledged workflow B.');
    expect(serializedUpdatesB).not.toContain(runIdA);
  });

  it('clears workflow completion delivery on session dispose without leaking into a live sibling workspace session', async () => {
    const sessionIdA = '550e8400-e29b-41d4-a716-4466554400c1';
    const sessionIdB = '550e8400-e29b-41d4-a716-4466554400d2';
    const lateRunIdA = 'wf_cccc000000000003';

    const updatesBySession = new Map<string, SessionNotification[]>();
    const endedBackgroundTurns = new Set<string>();
    const sharedClient = {
      sessionUpdate: vi.fn(async (notification: SessionNotification) => {
        const list = updatesBySession.get(notification.sessionId) ?? [];
        list.push(notification);
        updatesBySession.set(notification.sessionId, list);
      }),
      requestPermission: vi.fn().mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
      extMethod: vi.fn().mockResolvedValue({
        messages: [],
        hasQueuedPrompt: false,
      }),
      extNotification: vi.fn(
        async (method: string, params?: Record<string, unknown>) => {
          if (
            method === '_qwencode/end_turn' &&
            params?.['source'] === 'background_notification' &&
            typeof params['sessionId'] === 'string'
          ) {
            endedBackgroundTurns.add(params['sessionId']);
          }
        },
      ),
    } as unknown as AgentSideConnection;

    const a = createWorkspaceSession({
      sessionId: sessionIdA,
      workspaceDir: workspaceA,
      client: sharedClient,
      replyText: 'Session A',
    });
    const b = createWorkspaceSession({
      sessionId: sessionIdB,
      workspaceDir: workspaceB,
      client: sharedClient,
      replyText: 'Session B',
    });

    expect(a.config.getWorkflowRunRegistry().hasCompletionCallback()).toBe(
      true,
    );
    a.session.dispose();
    expect(a.config.getWorkflowRunRegistry().hasCompletionCallback()).toBe(
      false,
    );
    expect(b.config.getWorkflowRunRegistry().hasCompletionCallback()).toBe(
      true,
    );

    const now = Date.now();
    const liveRunIdB = 'wf_dddd000000000004';
    a.config.getWorkflowRunRegistry().register({
      runId: lateRunIdA,
      parentSessionId: sessionIdA,
      description: 'late-workflow-a',
      status: 'running',
      startTime: now,
      outputFile: '',
      meta: null,
      abortController: new AbortController(),
      isBackgrounded: true,
    });
    b.config.getWorkflowRunRegistry().register({
      runId: liveRunIdB,
      parentSessionId: sessionIdB,
      description: 'live-workflow-b',
      status: 'running',
      startTime: now + 1,
      outputFile: '',
      meta: null,
      abortController: new AbortController(),
      isBackgrounded: true,
    });
    a.config
      .getWorkflowRunRegistry()
      .complete(lateRunIdA, { ok: true }, now + 5);
    b.config
      .getWorkflowRunRegistry()
      .complete(liveRunIdB, { ok: true }, now + 6);

    await vi.waitFor(() => {
      expect(endedBackgroundTurns.has(sessionIdB)).toBe(true);
    });
    await b.session.waitForActiveTurnsToSettle();
    await b.config.getChatRecordingService()?.flush();

    const transcriptPathB = path.join(
      b.config.storage.getProjectDir(),
      'chats',
      `${sessionIdB}.jsonl`,
    );
    expect(existsSync(transcriptPathB)).toBe(true);
    const transcriptB = readFileSync(transcriptPathB, 'utf8');
    expect(transcriptB).toContain(`<task-id>${liveRunIdB}</task-id>`);
    expect(transcriptB).not.toContain(lateRunIdA);
    const serializedUpdatesB = JSON.stringify(
      updatesBySession.get(sessionIdB) ?? [],
    );
    expect(serializedUpdatesB).toContain('Session B');
    expect(serializedUpdatesB).not.toContain(lateRunIdA);
  });
});
