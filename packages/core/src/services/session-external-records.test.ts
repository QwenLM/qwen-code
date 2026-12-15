/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import type { Config } from '../config/config.js';
import {
  ChatRecordingService,
  ManagedSessionRecordRefusedError,
  type ChatRecord,
} from './chatRecordingService.js';
import {
  buildApiHistoryFromConversation,
  SessionApiHistoryAccumulator,
} from './session-api-history.js';
import { SessionService } from './sessionService.js';
import {
  readSessionTitleSidecar,
  sessionTitleSidecarPath,
} from './session-title-sidecar.js';
import {
  formatAgentMentionModelText,
  formatAgentMessageModelText,
} from '../agents/session-agents/envelope.js';

describe('external agent records first-turn catalog and API history', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let runtimeBaseDir: string;
  let storage: Storage;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ext-records-'));
    workspaceDir = path.join(tmpRoot, 'workspace');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    storage = new Storage(workspaceDir, runtimeBaseDir);
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function createMinimalConfig(sessionId: string): Config {
    return {
      storage,
      getSessionId: () => sessionId,
      getProjectRoot: () => workspaceDir,
      getTargetDir: () => workspaceDir,
      getWorkingDir: () => workspaceDir,
      getModel: () => 'qwen3-coder',
      getDebugMode: () => false,
      getCliVersion: () => '0.30.2',
      getChatRecordingEnabled: () => true,
      getResumedSessionData: () => undefined,
      getSessionService: () =>
        new SessionService(workspaceDir, { runtimeBaseDir }),
    } as unknown as Config;
  }

  it('creates JSONL and prompt title sidecar for a brand-new session starting with a user-authored agent_mention, lists it with preview, and resumes cleanly', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const svc = new ChatRecordingService(
      createMinimalConfig(sessionId),
      undefined,
      false,
    );

    const mentionPayload = {
      displayText: '@RemoteReviewer check cross-account auth flow',
      mentionedAgentIds: ['tenant-b:reviewer'],
      remoteTarget: {
        targetKey: 'tenant-b:reviewer',
        displayName: 'Remote Reviewer',
        remoteSessionId: 'rem-sess-1',
        remotePromptId: 'rem-prompt-1',
        workspaceCwd: '/srv/tenant-b/repo',
        instanceLabel: 'tenant-b',
      },
    };
    const first = await svc.recordExternalAgentRecordStrict({
      kind: 'agent_mention',
      recordKey: 'ext:mention:1',
      modelText: formatAgentMentionModelText(mentionPayload.displayText, [
        'Remote Reviewer',
      ]),
      payload: mentionPayload,
    });
    expect(first.created).toBe(true);

    // Idempotent repeat does not duplicate the record.
    const dup = await svc.recordExternalAgentRecordStrict({
      kind: 'agent_mention',
      recordKey: 'ext:mention:1',
      modelText: formatAgentMentionModelText(mentionPayload.displayText, [
        'Remote Reviewer',
      ]),
      payload: mentionPayload,
    });
    expect(dup).toEqual({ ...first, created: false });

    const replyPayload = {
      displayText: 'Auth boundaries look clean.',
      author: { agentId: 'tenant-b:reviewer', name: 'Remote Reviewer' },
      runId: 'run-1',
      status: 'completed' as const,
      nativeSessionId: 'rem-sess-1',
      triggerRecordId: first.uuid,
      startedAt: '2026-12-15T10:00:00.000Z',
      endedAt: '2026-12-15T10:00:02.000Z',
      durationMs: 2000,
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    };
    await svc.recordExternalAgentRecordStrict({
      kind: 'agent_message',
      recordKey: 'ext:msg:run-1',
      modelText: formatAgentMessageModelText(replyPayload),
      payload: replyPayload,
    });

    const chatsDir = path.join(storage.getProjectDir(), 'chats');
    const jsonlPath = path.join(chatsDir, `${sessionId}.jsonl`);
    const stat = await fs.stat(jsonlPath);
    expect(stat.size).toBeGreaterThan(0);

    // Prompt title sidecar was projected so native catalog scanner also sees preview.
    const sidecar = readSessionTitleSidecar(
      sessionTitleSidecarPath(chatsDir, sessionId),
    );
    expect(sidecar).toMatchObject({
      source: 'prompt',
      displayName: '@RemoteReviewer check cross-account auth flow',
    });

    const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
    const listed = await sessionService.listSessions();
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      sessionId,
      prompt: '@RemoteReviewer check cross-account auth flow',
    });

    // Even if the title sidecar is absent, extractFirstPromptFromRecords falls back to displayText.
    await fs.rm(sessionTitleSidecarPath(chatsDir, sessionId), { force: true });
    const displayName = await sessionService.getSessionDisplayName(sessionId);
    expect(displayName).toBe('@RemoteReviewer check cross-account auth flow');

    // Session remains loadable/resumable with both records intact.
    const loaded = await sessionService.loadSession(sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.conversation.messages).toHaveLength(2);
    expect(loaded!.conversation.messages[0]).toMatchObject({
      subtype: 'agent_mention',
      externalRecordKey: 'ext:mention:1',
    });
    expect(loaded!.conversation.messages[1]).toMatchObject({
      subtype: 'agent_message',
      externalRecordKey: 'ext:msg:run-1',
    });
  });

  it('prefers subtype-less user prompt over agent_mention and ignores agent-authored mentions for first prompt', async () => {
    const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
    const chatsDir = path.join(storage.getProjectDir(), 'chats');
    await fs.mkdir(chatsDir, { recursive: true });

    const agentAuthoredId = '22222222-2222-4222-8222-222222222222';
    const agentAuthoredRecord: ChatRecord = {
      uuid: 'rec-agent-mention',
      parentUuid: null,
      sessionId: agentAuthoredId,
      timestamp: '2026-12-15T10:00:00.000Z',
      type: 'user',
      subtype: 'agent_mention',
      provenance: 'external_agent',
      cwd: workspaceDir,
      version: '0.30.2',
      message: {
        role: 'user',
        parts: [{ text: '<agent_mention>…</agent_mention>' }],
      },
      systemPayload: {
        displayText: 'agent-to-agent ping',
        mentionedAgentIds: ['other'],
        author: { agentId: 'bot-1', name: 'Bot' },
      },
    };
    await fs.writeFile(
      path.join(chatsDir, `${agentAuthoredId}.jsonl`),
      `${JSON.stringify(agentAuthoredRecord)}\n`,
    );
    expect(
      await sessionService.getSessionDisplayName(agentAuthoredId),
    ).toBeUndefined();

    const mixedId = '33333333-3333-4333-8333-333333333333';
    const humanMention: ChatRecord = {
      uuid: 'rec-human-mention',
      parentUuid: null,
      sessionId: mixedId,
      timestamp: '2026-12-15T10:00:00.000Z',
      type: 'user',
      subtype: 'agent_mention',
      provenance: 'real_user',
      cwd: workspaceDir,
      version: '0.30.2',
      message: {
        role: 'user',
        parts: [{ text: '<agent_mention>…</agent_mention>' }],
      },
      systemPayload: {
        displayText: '@Remote initial mention',
        mentionedAgentIds: ['remote-1'],
      },
    };
    const plainUser: ChatRecord = {
      uuid: 'rec-plain-user',
      parentUuid: 'rec-human-mention',
      sessionId: mixedId,
      timestamp: '2026-12-15T10:01:00.000Z',
      type: 'user',
      cwd: workspaceDir,
      version: '0.30.2',
      message: { role: 'user', parts: [{ text: 'Plain main-model prompt' }] },
      systemPayload: { displayText: 'Plain main-model prompt' },
    };
    await fs.writeFile(
      path.join(chatsDir, `${mixedId}.jsonl`),
      `${JSON.stringify(humanMention)}\n${JSON.stringify(plainUser)}\n`,
    );
    expect(await sessionService.getSessionDisplayName(mixedId)).toBe(
      'Plain main-model prompt',
    );
  });

  it('excludes external records with includeInModelContext: false from rebuilt API history while keeping default records', () => {
    const includedMention: ChatRecord = {
      uuid: 'u-1',
      parentUuid: null,
      sessionId: 's-1',
      timestamp: '2026-12-15T10:00:00.000Z',
      type: 'user',
      subtype: 'agent_mention',
      cwd: workspaceDir,
      version: '0.30.2',
      message: { role: 'user', parts: [{ text: 'included mention text' }] },
      systemPayload: {
        displayText: '@Remote included',
        mentionedAgentIds: ['r1'],
      },
    };
    const excludedMention: ChatRecord = {
      uuid: 'u-2',
      parentUuid: 'u-1',
      sessionId: 's-1',
      timestamp: '2026-12-15T10:00:01.000Z',
      type: 'user',
      subtype: 'agent_mention',
      cwd: workspaceDir,
      version: '0.30.2',
      message: { role: 'user', parts: [{ text: 'excluded mention text' }] },
      systemPayload: {
        displayText: '@Remote excluded',
        mentionedAgentIds: ['r1'],
        includeInModelContext: false,
      },
    };
    const excludedReply: ChatRecord = {
      uuid: 'u-3',
      parentUuid: 'u-2',
      sessionId: 's-1',
      timestamp: '2026-12-15T10:00:02.000Z',
      type: 'user',
      subtype: 'agent_message',
      cwd: workspaceDir,
      version: '0.30.2',
      message: { role: 'user', parts: [{ text: 'excluded reply text' }] },
      systemPayload: {
        displayText: 'secret reply',
        author: { agentId: 'r1', name: 'Remote' },
        runId: 'run-x',
        status: 'completed',
        includeInModelContext: false,
      },
    };
    const includedReply: ChatRecord = {
      uuid: 'u-4',
      parentUuid: 'u-3',
      sessionId: 's-1',
      timestamp: '2026-12-15T10:00:03.000Z',
      type: 'user',
      subtype: 'agent_message',
      cwd: workspaceDir,
      version: '0.30.2',
      message: { role: 'user', parts: [{ text: 'included reply text' }] },
      systemPayload: {
        displayText: 'visible reply',
        author: { agentId: 'r1', name: 'Remote' },
        runId: 'run-y',
        status: 'completed',
      },
    };

    const records = [
      includedMention,
      excludedMention,
      excludedReply,
      includedReply,
    ];
    const built = buildApiHistoryFromConversation({ messages: records });
    expect(built.map((c) => c.parts?.[0]?.text)).toEqual([
      'included mention text',
      'included reply text',
    ]);

    const acc = new SessionApiHistoryAccumulator();
    for (const r of records) acc.add(r);
    expect(
      acc.finishSession().apiHistory.map((c) => c.parts?.[0]?.text),
    ).toEqual(['included mention text', 'included reply text']);
  });

  it('refuses external agent records on managed sessions with ManagedSessionRecordRefusedError', async () => {
    const sessionId = '44444444-4444-4444-8444-444444444444';
    const svc = new ChatRecordingService(
      createMinimalConfig(sessionId),
      undefined,
      true,
    );
    svc.bindManagedSink({
      canCarry: () => false,
      logSize: () => 0,
    } as unknown as Parameters<ChatRecordingService['bindManagedSink']>[0]);
    svc.activate({
      leaseId: 'lease-1',
      ownerId: 'owner-1',
      sessionId,
      conversationFile: path.join(tmpRoot, `${sessionId}.jsonl`),
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    } as unknown as Parameters<ChatRecordingService['activate']>[0]);

    await expect(
      svc.recordExternalAgentRecordStrict({
        kind: 'agent_mention',
        recordKey: 'ext:managed:1',
        modelText: '<agent_mention>hi</agent_mention>',
        payload: { displayText: '@Remote hi', mentionedAgentIds: ['r1'] },
      }),
    ).rejects.toBeInstanceOf(ManagedSessionRecordRefusedError);
  });
});
