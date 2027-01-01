/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { buildRuntimeSnapshotId } from '../utils/runtimeModelPrefix.js';
import type { SessionWriterLease } from './session-writer-lease.js';
import {
  ChatRecordingService,
  normalizeSessionModelPayload,
  sessionModelPayloadsEqual,
  type ChatRecord,
} from './chatRecordingService.js';

describe('SessionModelRecordPayload transition normalization', () => {
  it('preserves transition metadata while keeping binding equality independent of it', () => {
    const withTransition = normalizeSessionModelPayload({
      modelId: 'model-b',
      authType: 'openai',
      reasoningEffort: 'high',
      previousModelId: buildRuntimeSnapshotId('openai', 'model-a'),
      previousReasoningEffort: 'medium',
      nextReasoningEffort: 'high',
    });
    const bindingOnly = normalizeSessionModelPayload({
      modelId: 'model-b',
      authType: 'openai',
      reasoningEffort: 'high',
    });

    expect(withTransition.previousModelId).toBe('model-a');
    expect(withTransition.previousReasoningEffort).toBe('medium');
    expect(withTransition.nextReasoningEffort).toBe('high');
    expect(sessionModelPayloadsEqual(withTransition, bindingOnly)).toBe(true);
  });

  it('drops invalid reasoning transition values during normalization', () => {
    const normalized = normalizeSessionModelPayload({
      modelId: 'model-b',
      authType: 'openai',
      previousReasoningEffort: 'invalid' as never,
      nextReasoningEffort: 'high',
    });
    expect(normalized.previousReasoningEffort).toBeUndefined();
    expect(normalized.nextReasoningEffort).toBe('high');
  });
});

describe('ChatRecordingService runtime-snapshot sessionModelId normalization', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createService(sessionModel: string): {
    svc: ChatRecordingService;
    readRecords: () => Promise<ChatRecord[]>;
  } {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-model-id-'),
    );
    tempDirs.push(tmpDir);
    const records: ChatRecord[] = [];
    const config = {
      getSessionId: () => 'session-runtime-prefix',
      getProjectRoot: () => tmpDir,
      getTargetDir: () => tmpDir,
      getModel: () => sessionModel,
      getCliVersion: () => '0.0.0-test',
      getDebugMode: () => false,
      getContentGeneratorConfig: () => ({}),
      getResumedSessionData: () => undefined,
      getChatRecordingEnabled: () => true,
      storage: {
        getProjectDir: () => tmpDir,
        getProjectTempDir: () => tmpDir,
      },
    } as unknown as Config;
    const lease = {
      sessionId: 'session-runtime-prefix',
      ownerId: 'owner-1',
      appendJsonLine: vi.fn(async (record: unknown) => {
        records.push(record as ChatRecord);
      }),
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
      sealForHandoff: vi.fn().mockResolvedValue(undefined),
    } as unknown as SessionWriterLease;
    const svc = new ChatRecordingService(config);
    svc.activate(lease);
    return {
      svc,
      readRecords: async () => {
        await svc.flush();
        return records;
      },
    };
  }

  it('omits sessionModelId when runtime-prefixed session model matches bare serving model', async () => {
    const { svc, readRecords } = createService(
      buildRuntimeSnapshotId('openai', 'model-a'),
    );
    svc.recordAssistantTurn({
      model: 'model-a',
      message: [{ text: 'same model reply' }],
    });

    const records = await readRecords();
    const assistant = records.find((record) => record.type === 'assistant');
    expect(assistant?.model).toBe('model-a');
    expect(assistant?.sessionModelId).toBeUndefined();
  });

  it('records stripped bare sessionModelId when runtime-prefixed session model differs from fallback serving model', async () => {
    const { svc, readRecords } = createService(
      buildRuntimeSnapshotId('openai', 'model-a'),
    );
    svc.recordAssistantTurn({
      model: 'fallback-model',
      message: [{ text: 'fallback reply' }],
    });

    const records = await readRecords();
    const assistant = records.find((record) => record.type === 'assistant');
    expect(assistant?.model).toBe('fallback-model');
    expect(assistant?.sessionModelId).toBe('model-a');
  });
});
