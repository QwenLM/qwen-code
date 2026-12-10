/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readSessionRecency, sessionRecencyPath } from './session-recency.js';

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { Storage } from '../config/storage.js';
import {
  ChatRecordingService,
  type ChatRecord,
  type ChatRecordingRestoreState,
} from './chatRecordingService.js';
import {
  readSessionTitleSidecar,
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';
import {
  readSessionPromptTimeSidecarAsync,
  sessionPromptTimeSidecarPath,
  writeSessionPromptTimeSidecarAsync,
} from './session-prompt-time-sidecar.js';
import { SessionService } from './sessionService.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('ChatRecordingService - list title sidecar', () => {
  let root: string;
  let projectDir: string;
  let service: ChatRecordingService;
  let sessionService: SessionService;
  let sidecarPath: string;
  let transcriptPath: string;
  const recorders: ChatRecordingService[] = [];

  function makeConfig(overrides: Record<string, unknown> = {}): Config {
    return {
      getSessionId: () => SESSION_ID,
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      getModel: () => 'test-model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getDebugMode: () => false,
      getResumedSessionData: () => undefined,
      storage: {
        getProjectDir: () => projectDir,
        getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
      },
      ...overrides,
    } as unknown as Config;
  }

  const newService = (
    config = makeConfig(),
    restoreState?: ChatRecordingRestoreState,
  ) => {
    const recorder = new ChatRecordingService(
      config,
      undefined,
      /* writerLeaseRequired */ false,
      restoreState,
    );
    recorders.push(recorder);
    return recorder;
  };

  function resume(messages: ChatRecord[]): ChatRecordingService {
    writeFileSync(
      transcriptPath,
      messages.map((message) => JSON.stringify(message) + '\n').join(''),
    );
    return newService(
      makeConfig({
        getResumedSessionData: () => ({
          conversation: { messages },
          filePath: transcriptPath,
          lastCompletedUuid: messages.at(-1)?.uuid ?? null,
        }),
      }),
    );
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-recording-title-'));
    const runtimeBaseDir = path.join(root, '.qwen');
    projectDir = new Storage(root, runtimeBaseDir).getProjectDir();
    sessionService = new SessionService(root, { runtimeBaseDir });
    mkdirSync(path.join(projectDir, 'chats'), { recursive: true });
    transcriptPath = sessionService.getSessionTranscriptPath(SESSION_ID);
    sidecarPath = sessionTitleSidecarPath(
      path.join(projectDir, 'chats'),
      SESSION_ID,
    );
    service = newService(
      makeConfig({ getSessionService: () => sessionService }),
    );
  });

  afterEach(async () => {
    try {
      await Promise.all(
        recorders.splice(0).map((recorder) => recorder.flush()),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists and reports recency once per new turn, independently of output and resume', async () => {
    const observed: string[] = [];
    service.setRecencyRecordedCallback((timestamp) => observed.push(timestamp));
    service.recordUserMessage([{ text: 'hello' }]);
    service.recordTurnStarted('turn-one');
    await service.flush();
    const recencyPath = sessionRecencyPath(
      path.join(projectDir, 'chats'),
      SESSION_ID,
    );
    const first = readSessionRecency(recencyPath);
    expect(first).toBeDefined();
    service.recordTurnStarted('turn-one');
    await service.flush();
    expect(readSessionRecency(recencyPath)).toBe(first);
    await service.recordCustomTitle('new title', 'manual');
    await service.flush();
    expect(readSessionRecency(recencyPath)).toBe(first);
    const resumed = newService();
    expect(readSessionRecency(recencyPath)).toBe(first);
    resumed.recordTurnStarted('turn-two');
    await resumed.flush();
    expect(Date.parse(readSessionRecency(recencyPath)!)).toBeGreaterThan(
      Date.parse(first!),
    );
    expect(observed).toEqual([first, first]);
  });

  it('does not recreate active recency from a recorder invalidated by archive', async () => {
    service.recordUserMessage([{ text: 'hello' }]);
    service.recordTurnStarted('original');
    await service.flush();
    const recencyPath = sessionRecencyPath(
      path.join(projectDir, 'chats'),
      SESSION_ID,
    );
    const original = readSessionRecency(recencyPath);
    expect(original).toBeDefined();
    expect(
      (await sessionService.archiveSessions([SESSION_ID])).archived,
    ).toEqual([SESSION_ID]);
    const observed: string[] = [];
    service.setRecencyRecordedCallback((timestamp) => observed.push(timestamp));
    service.recordTurnStarted('stale');
    await service.flush();
    expect(readSessionRecency(recencyPath)).toBeUndefined();
    expect(
      await sessionService.getSessionRecencyAt(SESSION_ID, 'archived'),
    ).toBe(original);
    expect(observed).toEqual([]);
  });

  it('persists the first prompt as the list label', () => {
    service.recordUserMessage([{ text: '  处理 CI 报错与复验  ' }]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '处理 CI 报错与复验',
      source: 'prompt',
    });
  });

  it('lets a rename replace the prompt label', async () => {
    service.recordUserMessage([{ text: '处理 CI 报错与复验' }]);
    await service.recordCustomTitle('CI 验证与复验', 'manual');

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
  });

  it('initializes the title once after the first prompt is recorded', async () => {
    service.recordUserMessage([{ text: 'Fix login!' }]);
    await service.flush();

    await expect(service.recordInitialTitle('Fix login')).resolves.toBe(true);
    await expect(service.recordInitialTitle('Retry title')).resolves.toBe(
      false,
    );

    expect(sessionService.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'Fix login',
      source: 'auto',
    });
  });

  it('skips an initial title while a manual rename is pending', async () => {
    const rename = service.recordCustomTitle('My title');
    const initial = service.recordInitialTitle('First prompt');

    await expect(rename).resolves.toBe(true);
    await expect(initial).resolves.toBe(false);
    expect(sessionService.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'My title',
      source: 'manual',
    });
  });

  it('keeps the manual title when its write follows an in-flight initial title', async () => {
    const recordedTitles: string[] = [];
    service.setTitleRecordedCallback((title) => recordedTitles.push(title));
    const initial = service.recordInitialTitle('First prompt');
    const rename = service.recordCustomTitle('My title');

    await expect(initial).resolves.toBe(true);
    await expect(rename).resolves.toBe(true);
    expect(recordedTitles).toEqual(['My title']);
    expect(sessionService.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'My title',
      source: 'manual',
    });
  });

  it('skips an initial title when a manual title exists on disk', async () => {
    await expect(newService().recordCustomTitle('My title')).resolves.toBe(
      true,
    );
    expect(service.getCurrentCustomTitle()).toBeUndefined();

    await expect(service.recordInitialTitle('First prompt')).resolves.toBe(
      false,
    );
    expect(sessionService.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'My title',
      source: 'manual',
    });
  });

  it('does not let a later prompt overwrite an explicit title', async () => {
    await service.recordCustomTitle('CI 验证与复验', 'manual');
    service.recordUserMessage([{ text: '继续看 CI' }]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
  });

  it('prefers the prompt display text over the wire text', () => {
    service.recordUserMessage([{ text: 'wire-only text' }], undefined, {
      displayText: '列表展示文本',
      hookContext: '',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '列表展示文本',
      source: 'prompt',
    });
  });

  const tagExpansion = 'Internal instructions for the deployment checklist';
  const sessionReference = '@session:550e8400-e29b-41d4-a716-446655440001';
  it.each([
    {
      expansion: tagExpansion,
      suffix: '\n\nReview the rollout',
      reference: { id: 'deployment', label: 'Deployment checklist' },
      label: 'Deployment checklist Review the rollout',
    },
    {
      expansion: tagExpansion,
      suffix: '',
      reference: { id: 'deployment', value: 'Deployment checklist' },
      label: 'Deployment checklist',
    },
    {
      expansion: tagExpansion,
      suffix: '',
      reference: { id: 'deployment-checklist', serialized: tagExpansion },
      label: 'deployment-checklist',
    },
    {
      expansion: tagExpansion,
      suffix: '',
      reference: { id: 'deployment-checklist', value: tagExpansion },
      label: 'deployment-checklist',
    },
    {
      expansion: tagExpansion,
      suffix: '',
      reference: { id: '', serialized: tagExpansion },
      label: tagExpansion,
    },
    {
      expansion: sessionReference,
      suffix: '',
      reference: {
        id: sessionReference,
        kind: 'session',
        value: 'Earlier session',
        serialized: sessionReference,
      },
      label: sessionReference,
    },
  ])(
    'uses "$label" as the session label for a reference',
    async ({ expansion, suffix, reference, label }) => {
      const prompt = expansion + suffix;
      service.recordUserMessage([{ text: prompt }], undefined, {
        displayText: prompt,
        hookContext: '',
        inputAnnotations: [
          {
            type: 'reference',
            start: 0,
            end: expansion.length,
            text: expansion,
            reference,
          },
        ],
      });
      await service.flush();

      expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
        displayName: label,
        source: 'prompt',
      });
      expect(await sessionService.getSessionListItem(SESSION_ID)).toMatchObject(
        {
          prompt: label,
          customTitle: undefined,
        },
      );
      expect(service.getUserDisplayTextsForTitle()).toEqual([prompt]);
    },
  );

  it('does not invent a label from a text-less first prompt', () => {
    service.recordUserMessage([
      { inlineData: { mimeType: 'image/png', data: 'AA==' } },
    ]);

    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
  });

  it('truncates by code point with an ellipsis like the list reader', () => {
    service.recordUserMessage([{ text: 'a'.repeat(201) }]);

    expect(readSessionTitleSidecar(sidecarPath)?.displayName).toBe(
      `${'a'.repeat(200)}...`,
    );
  });

  it('seeds the prompt label when a session is resumed', () => {
    const prompt = '恢复后的首条 prompt';
    const resumed: ChatRecord = {
      uuid: 'resumed-user',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: prompt }] },
      systemPayload: { displayText: prompt },
    };
    resume([resumed]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: prompt,
      source: 'prompt',
    });
  });

  it('seeds an explicit title when a session is resumed', () => {
    const title: ChatRecord = {
      uuid: 'resumed-title',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:01.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: { customTitle: '恢复的自定义标题', titleSource: 'manual' },
    };
    resume([title]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '恢复的自定义标题',
      source: 'manual',
    });
  });

  it('does not replace a persisted prompt label with a later prompt', () => {
    service.recordUserMessage([{ text: '首条 prompt' }]);
    service.recordUserMessage([{ text: '第二条 prompt' }]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '首条 prompt',
      source: 'prompt',
    });
  });

  it('lets a later text prompt label a session whose first prompt was image-only', () => {
    service.recordUserMessage([
      { inlineData: { mimeType: 'image/png', data: 'AA==' } },
    ]);
    service.recordUserMessage([{ text: '第二轮的文本 prompt' }]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '第二轮的文本 prompt',
      source: 'prompt',
    });
  });

  it('seeds the first prompt of a long resumed session, not the sliding window head', () => {
    const messages: ChatRecord[] = Array.from({ length: 25 }, (_, index) => ({
      uuid: `resumed-${index}`,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: `prompt ${index + 1}` }] },
      systemPayload: { displayText: `prompt ${index + 1}` },
    }));
    resume(messages);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: 'prompt 1',
      source: 'prompt',
    });
  });

  it('seeds a resume prompt from its message text when no display text exists', () => {
    const prompt = '只有 message parts 的 prompt';
    const resumed: ChatRecord = {
      uuid: 'resumed-plain',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: prompt }] },
    };
    resume([resumed]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: prompt,
      source: 'prompt',
    });
  });

  it('keeps an astral prompt intact through truncation and validation', () => {
    service.recordUserMessage([{ text: '😀'.repeat(300) }]);

    const stored = readSessionTitleSidecar(sidecarPath);
    expect(Array.from(stored!.displayName)).toHaveLength(203);
    expect(stored!.displayName.endsWith('...')).toBe(true);
    expect(stored!.displayName.includes('\uFFFD')).toBe(false);
  });

  it('treats an explicitly empty projection as no label for that turn', () => {
    service.recordUserMessage([{ text: 'wire-only text' }], undefined, {
      displayText: '',
      hookContext: '',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();

    service.recordUserMessage([{ text: '后续的文本 prompt' }], undefined, {
      displayText: '后续的文本 prompt',
      hookContext: '',
    });
    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '后续的文本 prompt',
      source: 'prompt',
    });
  });

  it('writes the same label a resume seed derives for a Mod prompt', () => {
    const prompt = '检查这段代码';
    service.recordUserMessage([{ text: 'wire text' }], undefined, {
      displayText: prompt,
      hookContext: '',
      mod: 'lint',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: prompt,
      source: 'prompt',
    });

    rmSync(sidecarPath, { force: true });
    const resumed: ChatRecord = {
      uuid: 'resumed-mod',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      provenance: 'mod_prompt',
      message: { role: 'user', parts: [{ text: 'wire text' }] },
      systemPayload: { displayText: prompt, hookContext: '', mod: 'lint' },
    };
    resume([resumed]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: prompt,
      source: 'prompt',
    });
  });

  it('keeps an explicit sidecar name across a headless resume', () => {
    writeSessionTitleSidecar(sidecarPath, '手动名字', 'manual');
    const resumed: ChatRecord = {
      uuid: 'resumed-prompt-only',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: '首条 prompt' }] },
      systemPayload: { displayText: '首条 prompt', hookContext: '' },
    };
    resume([resumed]);

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '手动名字',
      source: 'manual',
    });
  });

  it('seeds an explicit title when the projected restore runs', () => {
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        uuid: 'tail',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: '投影标题', titleSource: 'manual' },
      }) + '\n',
    );
    newService(makeConfig(), {
      lastCompletedUuid: 'tail',
      turnParentUuids: [null],
      customTitle: '投影标题',
      titleSource: 'manual',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '投影标题',
      source: 'manual',
    });
  });

  it('does not seed a projected title without an active transcript', () => {
    newService(makeConfig(), {
      lastCompletedUuid: 'tail',
      turnParentUuids: [null],
      customTitle: 'No active transcript',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
  });

  it('does not label a resumed session from its first post-resume prompt', () => {
    const recorder = newService(makeConfig(), {
      lastCompletedUuid: 'tail',
      turnParentUuids: [null],
    });

    recorder.recordUserMessage([{ text: '继续看 CI' }], undefined, {
      displayText: '继续看 CI',
      hookContext: '',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
  });

  it('lets a later prompt label a resumed session whose first prompt had no text', () => {
    const imageOnly: ChatRecord = {
      uuid: 'resumed-image',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }],
      },
    };
    const resumed = resume([imageOnly]);
    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();

    resumed.recordUserMessage([{ text: '恢复后的文本 prompt' }], undefined, {
      displayText: '恢复后的文本 prompt',
      hookContext: '',
    });

    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '恢复后的文本 prompt',
      source: 'prompt',
    });
  });

  it('leaves a digest-only prompt-time sidecar intact when a recorder without prefix state appends', async () => {
    // The reader writes a chunk-digest-only sidecar after a chunk-only cold read.
    // Re-stamping it at the new size would keep a bloom covering only
    // [0, oldSize), hiding duplicate UUIDs in the gap, so the recorder must not
    // rewrite it. The append goes through a second recorder instance: one that
    // already hashed the prefix carries its own linear SHA and legitimately
    // rewrites, which would not exercise the guard.
    //
    // Witness scope, measured: deleting the guard alone does NOT change the
    // outcome, because catchUpPrefixStateFromSidecarAsync then throws on the
    // undefined expected SHA and the best-effort catch swallows it. The combined
    // mutation (guard removed AND catch-up tolerating an empty SHA) reproduces
    // the real hazard — catch-up returns `unverified`, execution falls through to
    // writeSessionPromptTimeSidecarAsync, and the digest is dropped at the new size.
    // This fixture is red under that combined mutation.
    service.recordUserMessage([{ text: 'first prompt' }]);
    await service.flush();
    const before = statSync(transcriptPath);
    const promptSidecarPath = sessionPromptTimeSidecarPath(
      path.join(projectDir, 'chats'),
      SESSION_ID,
    );
    expect(
      await writeSessionPromptTimeSidecarAsync(promptSidecarPath, {
        fileIdentity: { dev: before.dev, ino: before.ino },
        snapshotSize: before.size,
        lastUpdated: new Date(before.mtimeMs).toISOString(),
        lastUserPromptAt: null,
        leafUuid: 'leaf-1',
        firstRecordOwner: { sessionId: SESSION_ID, cwd: root },
        prefixChunkDigest: {
          chunkSize: 1024 * 1024,
          chunkRoot: 'a'.repeat(64),
          fullChunkHashes: '',
        },
        prefixUuidBloom: {
          bits: Buffer.alloc(256).toString('base64'),
          hashes: 7,
          count: 1,
        },
      }),
    ).toBe(true);

    const second = newService(
      makeConfig({ getSessionService: () => sessionService }),
    );
    second.recordUserMessage([{ text: 'second prompt' }]);
    await second.flush();

    expect(statSync(transcriptPath).size).toBeGreaterThan(before.size);
    const after = await readSessionPromptTimeSidecarAsync(promptSidecarPath);
    expect(after?.snapshotSize).toBe(before.size);
    expect(after?.prefixChunkDigest?.chunkRoot).toBe('a'.repeat(64));
  });
});
