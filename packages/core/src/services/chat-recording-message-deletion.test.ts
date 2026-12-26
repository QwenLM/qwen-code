/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import nodeFs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  getAgentMetaPath,
  writeAgentMeta,
} from '../agents/agent-transcript.js';
import { runWithAgentLaunchPromptId } from '../agents/runtime/agent-context.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { ApiResponseEvent } from '../telemetry/types.js';
import { EVENT_API_RESPONSE } from '../telemetry/constants.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import { LlmChat } from '../core/llm-chat.js';
import { CompressionStatus } from '../core/turn.js';
import { markApiHistoryPrompt } from './session-api-history.js';
import type { Content } from '@google/genai';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import {
  SessionWriterLease,
  SessionTranscriptChangedError,
  SessionWriterUnavailableError,
} from './session-writer-lease.js';
import {
  getTranscriptMessageGroups,
  parseMessageGroupTranscript,
} from '../utils/message-group-deletion.js';
import { prepareTranscriptRecords } from '../utils/transcript-records.js';
import { computeInitialTurnFromHistory } from './session-turn-state.js';
import { sessionTelemetrySidecarPath } from './session-telemetry-sidecar.js';

function telemetrySidecarPath(transcriptPath: string): string {
  return sessionTelemetrySidecarPath(
    path.dirname(transcriptPath),
    path.basename(transcriptPath, '.jsonl'),
  );
}

async function readSidecarText(transcriptPath: string): Promise<string> {
  return fs
    .readFile(telemetrySidecarPath(transcriptPath), 'utf8')
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
}

async function readSidecarRecords(
  transcriptPath: string,
): Promise<ChatRecord[]> {
  const text = await readSidecarText(transcriptPath);
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ChatRecord);
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-delete-messages-'),
  );
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const transcriptPath = path.join(root, 'chats', 'session.jsonl');
  const options = {
    runtimeBaseDir: root,
    sessionId: 'session',
    transcriptPath,
  };
  const lease = await SessionWriterLease.acquire(options);
  cleanups.push(() => lease.release());
  const config = {
    storage: { getProjectDir: () => root },
    getSessionId: () => 'session',
    getResumedSessionData: () => undefined,
    getProjectRoot: () => root,
    getCliVersion: () => 'test',
    getModel: () => 'model',
    getAuthType: () => undefined,
    getApprovalMode: () => ApprovalMode.DEFAULT,
  } as unknown as Config;
  const recorder = new ChatRecordingService(config, undefined, true);
  recorder.activate(lease);
  cleanups.push(() => recorder.close().catch(() => undefined));
  recorder.recordUserMessage(
    'delete-me',
    undefined,
    undefined,
    'api-first',
    'daemon-first',
  );
  await recorder.flush();
  return { root, transcriptPath, options, lease, recorder, config };
}

describe('recorded message deletion', () => {
  it.each([
    ['latest', 2],
    ['middle', 1],
  ] as const)(
    'invalidates prompt time after persisting deletion of the %s turn',
    async (_turn, index) => {
      const { recorder, transcriptPath } = await fixture();
      for (const text of ['second question', 'third question']) {
        recorder.recordAssistantTurn({
          model: 'model',
          message: [{ text: 'reply' }],
        });
        recorder.recordUserMessage(text);
      }
      await recorder.flush();
      const { groups, snapshot } = await recorder.getMessageGroups();
      expect(groups).toHaveLength(3);
      const notify = vi.fn(() =>
        getTranscriptMessageGroups(
          parseMessageGroupTranscript(
            nodeFs.readFileSync(transcriptPath, 'utf8'),
          ),
        ),
      );
      recorder.setLastUserPromptRecordedCallback(notify);
      const deleted = groups[index]!;
      await recorder.deleteMessageGroups({ snapshot, groupIds: [deleted.id] });
      expect(notify).toHaveBeenCalledExactlyOnceWith(undefined, 'session');
      expect(notify).toHaveReturnedWith(
        groups.filter((group) => group.id !== deleted.id),
      );
    },
  );

  it.each([false, true])(
    'releases the default deletion lease on close (handoff=%s)',
    async (handoff) => {
      const root = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-delete-default-'),
      );
      cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
      const transcriptPath = path.join(root, 'chats', 'session.jsonl');
      const config = {
        storage: { getProjectDir: () => root, getRuntimeBaseDir: () => root },
        isSessionWriterLeaseEnabled: () => false,
        getSessionId: () => 'session',
        getResumedSessionData: () => undefined,
        getProjectRoot: () => root,
        getCliVersion: () => 'test',
        getModel: () => 'model',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
      } as unknown as Config;
      const recorder = new ChatRecordingService(config);
      cleanups.push(() => recorder.close().catch(() => undefined));
      expect(recorder.supportsMessageGroupDeletion()).toBe(true);
      recorder.recordUserMessage(
        'default delete',
        undefined,
        undefined,
        'api-first',
        'daemon-first',
      );
      const before = await recorder.getMessageGroups();
      expect(recorder.hasWriteOwnership()).toBe(false);
      await recorder.deleteMessageGroups({
        snapshot: before.snapshot,
        groupIds: [before.groups[0]!.id],
      });
      expect(await fs.readFile(transcriptPath, 'utf8')).not.toContain(
        'default delete',
      );
      expect(recorder.hasWriteOwnership()).toBe(true);
      recorder.recordUserMessage(
        'default next',
        undefined,
        undefined,
        'api-next',
        'daemon-next',
      );
      await recorder.flush();
      expect((await recorder.getMessageGroups()).groups).toHaveLength(1);
      expect(await fs.readFile(transcriptPath, 'utf8')).toContain(
        'default next',
      );
      await recorder.close(handoff ? { handoff: true } : undefined);
      const successor = await SessionWriterLease.acquire({
        runtimeBaseDir: root,
        sessionId: 'session',
        transcriptPath,
      });
      cleanups.push(() => successor.release());
      await expect(
        successor.assertOwnedAndUnchanged(),
      ).resolves.toBeUndefined();
    },
  );

  it('physically removes the only turn and permits appends and a successor writer', async () => {
    const { transcriptPath, options, lease, recorder } = await fixture();
    const before = await recorder.getMessageGroups();
    const result = await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: before.groups.map((group) => group.id),
    });
    expect(result.deletedPromptIds).toEqual(['daemon-first']);
    expect(await fs.readFile(transcriptPath, 'utf8')).not.toContain(
      '"text":"delete-me"',
    );
    expect((await recorder.getMessageGroups()).groups).toEqual([]);
    recorder.recordUserMessage(
      'next',
      undefined,
      undefined,
      'api-next',
      'daemon-next',
    );
    await recorder.flush();
    const records = parseMessageGroupTranscript(
      await fs.readFile(transcriptPath, 'utf8'),
    );
    expect(records).toHaveLength(2);
    expect(records[0]?.deletedTelemetryPromptIds).toEqual([
      'api-first',
      'daemon-first',
    ]);
    expect(records[1]?.parentUuid).toBe(records[0]?.uuid);
    expect(prepareTranscriptRecords(records).gaps).toEqual([]);
    await recorder.close();
    expect(lease.isReleased).toBe(true);
    const next = await SessionWriterLease.acquire(options);
    cleanups.push(() => next.release());
    await expect(next.assertOwnedAndUnchanged()).resolves.toBeUndefined();
    await next.appendJsonLine({
      ...records[0],
      uuid: 'later',
      parentUuid: records[1]!.uuid,
    });
  });

  it('rejects a stale snapshot without poisoning the writer or deleting messages', async () => {
    const { transcriptPath, recorder } = await fixture();
    const before = await recorder.getMessageGroups();
    recorder.recordUserMessage(
      'keep-me',
      undefined,
      undefined,
      'api-second',
      'daemon-second',
    );
    await recorder.flush();
    const notify = vi.fn();
    recorder.setLastUserPromptRecordedCallback(notify);
    const unchanged = await fs.readFile(transcriptPath, 'utf8');
    await expect(
      recorder.deleteMessageGroups({
        snapshot: before.snapshot,
        groupIds: [before.groups[0]!.id],
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(notify).not.toHaveBeenCalled();
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(unchanged);
    expect((await recorder.getMessageGroups()).groups).toHaveLength(2);
  });

  it('accepts a selection after late telemetry and automatic title updates and retains the latest unselected history', async () => {
    const { transcriptPath, recorder } = await fixture();
    recorder.recordUserMessage(
      'keep-me',
      undefined,
      undefined,
      'api-kept',
      'daemon-kept',
    );
    const before = await recorder.getMessageGroups();
    for (const executionId of ['late-1', 'late-2']) {
      recorder.recordUiTelemetryEvent({
        v: 1,
        kind: 'request',
        executionId,
        sessionId: 'session',
        promptId: 'api-kept',
        model: 'model',
        startedAt: 1,
        phase: 'ended',
        endedAt: 2,
        durationMs: 1,
        outcome: 'success',
        'event.name': 'request_lifecycle',
      });
    }
    await recorder.recordCustomTitle('Background title', 'auto');
    await recorder.flush();
    expect((await recorder.getMessageGroups()).snapshot).toBe(before.snapshot);
    await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: [before.groups[0]!.id],
    });
    const kept = parseMessageGroupTranscript(
      await fs.readFile(transcriptPath, 'utf8'),
    );
    expect(
      kept.some((record) => record.daemonPromptId === 'daemon-first'),
    ).toBe(false);
    expect(kept.some((record) => record.daemonPromptId === 'daemon-kept')).toBe(
      true,
    );
    expect(
      (await readSidecarRecords(transcriptPath)).filter(
        (record) => record.subtype === 'ui_telemetry',
      ),
    ).toHaveLength(2);
    expect(
      kept.find((record) => record.subtype === 'custom_title')?.systemPayload,
    ).toEqual({ customTitle: 'Background title', titleSource: 'auto' });
    recorder.recordUserMessage(
      'next',
      undefined,
      undefined,
      'api-next',
      'daemon-next',
    );
    await recorder.flush();
    expect((await recorder.getMessageGroups()).groups).toHaveLength(2);
    expect(
      prepareTranscriptRecords(
        parseMessageGroupTranscript(await fs.readFile(transcriptPath, 'utf8')),
      ).gaps,
    ).toEqual([]);
  });

  it('removes nested permission classifier telemetry and discards late rows for the deleted launch', async () => {
    const { root, transcriptPath, recorder } = await fixture();
    recorder.recordAssistantTurn({
      model: 'model',
      message: [{ functionCall: { id: 'launch', name: 'agent', args: {} } }],
    });
    for (const entry of [
      { agentId: 'root-agent', toolUseId: 'launch', parentAgentId: null },
      {
        agentId: 'child-agent',
        toolUseId: 'child-launch',
        parentAgentId: 'root-agent',
      },
    ]) {
      writeAgentMeta(getAgentMetaPath(root, 'session', entry.agentId), {
        ...entry,
        agentType: 'test',
        description: 'test agent',
        parentSessionId: 'session',
        createdAt: new Date().toISOString(),
      });
    }
    const classify = (responseId: string, child: boolean) =>
      recorder.recordUiTelemetryEvent({
        ...new ApiResponseEvent(
          responseId,
          'model',
          100,
          child ? 'session#child-agent#0' : 'api-kept',
        ),
        'event.name': EVENT_API_RESPONSE,
        permission_classifier: true,
        call_id: 'same-shell-call-id',
        ...(child ? { subagent_id: 'child-agent' } : {}),
      } as UiEvent);
    classify('deleted-classifier', true);
    recorder.recordUserMessage('keep-me', undefined, undefined, 'api-kept');
    classify('retained-classifier', false);
    const before = await recorder.getMessageGroups();
    await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: [before.groups[0]!.id],
    });
    classify('late-classifier', true);
    await recorder.flush();

    const saved = await readSidecarText(transcriptPath);
    expect(saved).toContain('retained-classifier');
    expect(saved).not.toContain('deleted-classifier');
    expect(saved).not.toContain('late-classifier');
  });

  it('keeps fresh classifier metrics when a deleted turn’s call ID is reused', async () => {
    const { recorder, transcriptPath } = await fixture();
    const launch = () =>
      recorder.recordAssistantTurn({
        model: 'model',
        message: [{ functionCall: { id: 'same-id', name: 'agent', args: {} } }],
      });
    const classify = (responseId: string, promptId: string, isChild: boolean) =>
      recorder.recordUiTelemetryEvent({
        ...new ApiResponseEvent(responseId, 'model', 100, promptId),
        'event.name': EVENT_API_RESPONSE,
        permission_classifier: true,
        call_id: isChild ? 'shell-id' : 'same-id',
        ...(isChild ? { subagent_id: 'agent-same-id' } : {}),
      } as UiEvent);

    launch();
    const before = await recorder.getMessageGroups();
    await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: [before.groups[0]!.id],
    });
    recorder.recordUserMessage('keep-me', undefined, undefined, 'api-next');
    launch();
    classify('new-main-classifier', 'api-next', false);
    await runWithAgentLaunchPromptId('session', 'api-next', async () => {
      classify('new-child-classifier', 'session#agent-same-id#0', true);
    });
    await runWithAgentLaunchPromptId('session', 'api-first', async () => {
      classify('old-late-classifier', 'session#agent-same-id#0', true);
    });
    await recorder.flush();

    const sidecar = await readSidecarRecords(transcriptPath);
    const saved = JSON.stringify(
      sidecar.filter((record) => record.subtype === 'ui_telemetry'),
    );
    expect(saved).toContain('new-main-classifier');
    expect(saved).toContain('new-child-classifier');
    expect(saved).not.toContain('old-late-classifier');
  });

  it('retains the deleted legacy launch identity across recorder restart', async () => {
    const { root, transcriptPath, options, recorder, config } = await fixture();
    const launch = (writer: ChatRecordingService) =>
      writer.recordAssistantTurn({
        model: 'model',
        message: [{ functionCall: { id: 'same-id', name: 'agent', args: {} } }],
      });
    const setLegacyLaunchTime = (createdAt: number) =>
      writeAgentMeta(getAgentMetaPath(root, 'session', 'agent-same-id'), {
        agentId: 'agent-same-id',
        agentType: 'test',
        description: 'legacy agent',
        parentSessionId: 'session',
        parentAgentId: null,
        toolUseId: 'same-id',
        createdAt: new Date(createdAt).toISOString(),
      });
    launch(recorder);
    setLegacyLaunchTime(Date.now() + 1_000);
    const before = await recorder.getMessageGroups();
    await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: [before.groups[0]!.id],
    });
    await recorder.close();

    const records = parseMessageGroupTranscript(
      await fs.readFile(transcriptPath, 'utf8'),
    );
    const deletion = records.at(-1)!;
    expect(deletion.deletedTelemetryAgentLaunchIds).toHaveLength(1);
    const lease = await SessionWriterLease.acquire(options);
    const reopened = new ChatRecordingService(config, undefined, true);
    reopened.activate(lease, undefined, undefined, {
      lastCompletedUuid: deletion.uuid,
      turnParentUuids: [],
      deletedTelemetryPromptIds: deletion.deletedTelemetryPromptIds,
      deletedTelemetryAgentLaunchIds: deletion.deletedTelemetryAgentLaunchIds,
    });
    cleanups.push(() => reopened.close());
    const classify = (responseId: string) =>
      reopened.recordUiTelemetryEvent({
        ...new ApiResponseEvent(responseId, 'model', 100, 'session#agent#0'),
        'event.name': EVENT_API_RESPONSE,
        permission_classifier: true,
        call_id: 'shell-id',
        subagent_id: 'agent-same-id',
      } as UiEvent);

    classify('old-legacy-classifier');
    reopened.recordUserMessage('keep-me', undefined, undefined, 'api-next');
    launch(reopened);
    setLegacyLaunchTime(Date.now() + 2_000);
    classify('fresh-legacy-classifier');
    await reopened.flush();

    const saved = await readSidecarText(transcriptPath);
    expect(saved).not.toContain('old-legacy-classifier');
    expect(saved).toContain('fresh-legacy-classifier');
  });

  it('groups classifier rows from older workflow sidecars with their launch', async () => {
    const { root, recorder, transcriptPath } = await fixture();
    const agentId = 'workflow-agent-0123456789abcdef-workflow-call';
    recorder.recordAssistantTurn({
      model: 'model',
      message: [
        { functionCall: { id: 'workflow-call', name: 'workflow', args: {} } },
      ],
    });
    writeAgentMeta(getAgentMetaPath(root, 'session', agentId), {
      agentId,
      agentType: 'workflow-agent',
      description: 'test workflow',
      parentSessionId: 'session',
      parentAgentId: null,
      createdAt: new Date().toISOString(),
      workflowOwner: { pid: 1, hostname: 'test' },
    });
    recorder.recordUiTelemetryEvent({
      ...new ApiResponseEvent(
        'workflow-classifier',
        'model',
        100,
        `session#${agentId}#0`,
      ),
      'event.name': EVENT_API_RESPONSE,
      permission_classifier: true,
      call_id: 'shell-id',
      subagent_id: agentId,
    } as UiEvent);
    const before = await recorder.getMessageGroups();
    await recorder.deleteMessageGroups({
      snapshot: before.snapshot,
      groupIds: [before.groups[0]!.id],
    });
    expect(await readSidecarText(transcriptPath)).not.toContain(
      'workflow-classifier',
    );
  });

  it('does not alter the original file when atomic replacement fails', async () => {
    const { transcriptPath, recorder } = await fixture();
    const before = await recorder.getMessageGroups();
    const unchanged = await fs.readFile(transcriptPath, 'utf8');
    const notify = vi.fn();
    recorder.setLastUserPromptRecordedCallback(notify);
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    await expect(
      recorder.deleteMessageGroups({
        snapshot: before.snapshot,
        groupIds: [before.groups[0]!.id],
      }),
    ).rejects.toThrow();
    expect(notify).not.toHaveBeenCalled();
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(unchanged);
    expect(recorder.supportsMessageGroupDeletion()).toBe(true);
    expect(recorder.hasWriteOwnership()).toBe(true);
    recorder.recordUserMessage(
      'next',
      undefined,
      undefined,
      'api-next',
      'daemon-next',
    );
    await recorder.flush();
    expect((await recorder.getMessageGroups()).groups).toHaveLength(
      before.groups.length + 1,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'preserves transcript permissions during replacement',
    async () => {
      const { transcriptPath, lease, options } = await fixture();
      await lease.release();
      await fs.chmod(transcriptPath, 0o640);
      const replacementLease = await SessionWriterLease.acquire(options);
      cleanups.push(() => replacementLease.release());
      const original = await replacementLease.readTranscript();
      await replacementLease.replaceTranscript(
        '{"retained":true}\n',
        createHash('sha256').update(original).digest('hex'),
      );
      expect((await fs.stat(transcriptPath)).mode & 0o777).toBe(0o640);
    },
  );

  it('fences an outside writer and serializes replacement with appends', async () => {
    const { transcriptPath, lease } = await fixture();
    const original = await lease.readTranscript();
    const records = parseMessageGroupTranscript(original);
    const replacement: ChatRecord = { ...records[0]!, uuid: 'replacement' };
    const text = `${JSON.stringify(replacement)}\n`;
    await Promise.all([
      lease.replaceTranscript(
        text,
        createHash('sha256').update(original).digest('hex'),
      ),
      lease.appendJsonLine({
        ...replacement,
        uuid: 'appended',
        parentUuid: 'replacement',
      }),
    ]);
    expect(
      parseMessageGroupTranscript(await lease.readTranscript()).map(
        (record) => record.uuid,
      ),
    ).toEqual(['replacement', 'appended']);
    await fs.appendFile(transcriptPath, '{"foreign":true}\n');
    const foreign = await fs.readFile(transcriptPath, 'utf8');
    await expect(
      lease.replaceTranscript(
        text,
        createHash('sha256').update(foreign).digest('hex'),
      ),
    ).rejects.toBeInstanceOf(SessionTranscriptChangedError);
    expect(await fs.readFile(transcriptPath, 'utf8')).toBe(foreign);
  });
});

it.each(['before', 'read', 'replace', 'after'] as const)(
  'removes late telemetry owned by the deleted prompt arriving %s deletion',
  async (phase) => {
    const { recorder, lease, transcriptPath } = await fixture();
    recorder.recordUserMessage(
      'keep',
      undefined,
      undefined,
      'api-kept',
      'daemon-kept',
    );
    const catalog = await recorder.getMessageGroups();
    const late = () => {
      recorder.recordUiTelemetryEvent({
        v: 1,
        kind: 'hook',
        'event.name': 'hook_lifecycle',
        executionId: 'deleted-hook-execution',
        runtimeId: 'runtime',
        sessionId: 'session',
        promptId: 'api-first',
        agentId: null,
        eventName: 'Stop',
        hookType: 'command',
        source: 'project',
        name: 'safe',
        startedAt: 1,
        phase: 'ended',
        endedAt: 2,
        durationMs: 1,
        outcome: 'success',
      });
      recorder.recordUiTelemetryEvent({
        ...new ApiResponseEvent(
          'response',
          'model',
          1,
          'api-first',
          undefined,
          undefined,
          'private deleted response',
        ),
        'event.name': EVENT_API_RESPONSE,
      } as UiEvent);
    };
    if (phase === 'before') late();
    if (phase === 'read') {
      const read = lease.readTranscript.bind(lease);
      vi.spyOn(lease, 'readTranscript').mockImplementationOnce(async () => {
        late();
        return read();
      });
    }
    if (phase === 'replace') {
      const replace = lease.replaceTranscript.bind(lease);
      vi.spyOn(lease, 'replaceTranscript').mockImplementationOnce(
        async (...args) => {
          late();
          return replace(...args);
        },
      );
    }
    await recorder.deleteMessageGroups({
      snapshot: catalog.snapshot,
      groupIds: [catalog.groups[0]!.id],
    });
    if (phase === 'after') late();
    recorder.recordUiTelemetryEvent({
      ...new ApiResponseEvent(
        'kept',
        'model',
        1,
        'api-kept',
        undefined,
        undefined,
        'retained response',
      ),
      'event.name': EVENT_API_RESPONSE,
    } as UiEvent);
    await recorder.flush();
    const text = await fs.readFile(transcriptPath, 'utf8');
    const sidecarText = await readSidecarText(transcriptPath);
    // response_text is no longer persisted on the telemetry mirror (it
    // duplicates the assistant message), so assert deletion/retention by the
    // stable response_id identity instead of the response body content.
    expect(sidecarText).not.toContain('"response_id":"response"');
    expect(sidecarText).not.toContain('deleted-hook-execution');
    expect(sidecarText).toContain('"response_id":"kept"');
    // Pins the recorder's slim wrap (the fork copy boundary is pinned by
    // session-fork-record-remap.test.ts and the fork case in
    // sessionService.test.ts): reverting it would persist `response_text` again.
    expect(sidecarText).not.toContain('"response_text"');
    expect(
      prepareTranscriptRecords(parseMessageGroupTranscript(text)).gaps,
    ).toEqual([]);
  },
);

it('keeps the existing summary boundary through actual fast compression', async () => {
  const { recorder, config, transcriptPath } = await fixture();
  Object.assign(config, {
    isInteractive: () => false,
    getExperimentalZedIntegration: () => false,
    getChatCompression: () => undefined,
    getClearContextOnIdle: () => ({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    }),
    getUsageStatisticsEnabled: () => false,
    getToolRegistry: () => undefined,
  });
  const summary: Content[] = [
    { role: 'user', parts: [{ text: 'preserved summary' }] },
    { role: 'model', parts: [{ text: 'Acknowledged.' }] },
  ];
  recorder.recordChatCompression({
    info: {
      originalTokenCount: 100,
      newTokenCount: 10,
      compressionStatus: CompressionStatus.COMPRESSED,
    },
    compressedHistory: summary,
    summaryPrefixLength: 2,
  });
  const input: Content = { role: 'user', parts: [{ text: 'keep' }] };
  markApiHistoryPrompt(input, 'api-kept');
  const reply: Content = {
    role: 'model',
    parts: [
      { text: 'thought '.repeat(100), thought: true },
      { text: 'answer' },
    ],
  };
  recorder.recordUserMessage(
    'keep',
    undefined,
    undefined,
    'api-kept',
    'daemon-kept',
  );
  recorder.recordAssistantTurn({ model: 'model', message: reply.parts! });
  const chat = new LlmChat(config, {}, [...summary, input, reply], recorder);
  expect(chat.compressFast().info.compressionStatus).toBe(
    CompressionStatus.COMPRESSED,
  );
  const catalog = await recorder.getMessageGroups();
  await recorder.deleteMessageGroups({
    snapshot: catalog.snapshot,
    groupIds: [catalog.groups[0]!.id],
  });
  const checkpoints = parseMessageGroupTranscript(
    await fs.readFile(transcriptPath, 'utf8'),
  ).filter((record) => record.subtype === 'chat_compression');
  for (const record of checkpoints) {
    const payload = record.systemPayload as {
      summaryPrefixLength: number;
      compressedHistory: Content[];
    };
    expect(payload.summaryPrefixLength).toBe(2);
    expect(payload.compressedHistory.slice(0, 2)).toEqual(summary);
  }
});

it('does not acquire a lease or poison legacy recording on a failed listing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-delete-read-'));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const config = {
    storage: { getProjectDir: () => root, getRuntimeBaseDir: () => root },
    isSessionWriterLeaseEnabled: () => false,
    getSessionId: () => 'session',
    getResumedSessionData: () => undefined,
    getProjectRoot: () => root,
    getCliVersion: () => 'test',
    getModel: () => 'model',
    getAuthType: () => undefined,
    getApprovalMode: () => ApprovalMode.DEFAULT,
  } as unknown as Config;
  const failure = vi.fn();
  const recorder = new ChatRecordingService(config, failure);
  cleanups.push(() => recorder.close().catch(() => undefined));
  recorder.recordUserMessage('before');
  await recorder.flush();
  const acquire = vi.spyOn(SessionWriterLease, 'acquire');
  const read = vi
    .spyOn(nodeFs.promises, 'readFile')
    .mockRejectedValueOnce(new Error('read failed'));
  await expect(recorder.getMessageGroups()).rejects.toThrow('read failed');
  read.mockRestore();
  expect(recorder.supportsMessageGroupDeletion()).toBe(true);
  expect(recorder.hasWriteOwnership()).toBe(false);
  recorder.recordUserMessage('after');
  await recorder.flush();
  expect((await recorder.getMessageGroups()).groups).toHaveLength(2);
  expect(acquire).not.toHaveBeenCalled();
  const catalog = await recorder.getMessageGroups();
  acquire.mockRejectedValueOnce(new SessionWriterUnavailableError());
  await expect(
    recorder.deleteMessageGroups({
      snapshot: catalog.snapshot,
      groupIds: [catalog.groups[0]!.id],
    }),
  ).rejects.toBeInstanceOf(SessionWriterUnavailableError);
  recorder.recordUserMessage('after rejected mutation');
  await recorder.flush();
  expect((await recorder.getMessageGroups()).groups).toHaveLength(3);
  expect(failure).not.toHaveBeenCalled();
});

it('retains a turn watermark after all originals are physically removed', async () => {
  const { recorder, transcriptPath } = await fixture();
  recorder.recordUserMessage(
    'last turn',
    undefined,
    undefined,
    'session########42',
    'daemon-last',
  );
  const before = await recorder.getMessageGroups();
  await recorder.deleteMessageGroups({
    snapshot: before.snapshot,
    groupIds: before.groups.map((group) => group.id),
  });
  const records = parseMessageGroupTranscript(
    await fs.readFile(transcriptPath, 'utf8'),
  );
  expect(computeInitialTurnFromHistory(records, 'session')).toBe(42);
  expect(records.some((record) => record.type === 'user')).toBe(false);
});
