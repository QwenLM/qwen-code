import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { SessionService } from './sessionService.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440301';

describe('session model history recording', () => {
  let root: string;
  let runtimeBaseDir: string;
  let chatsDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-model-history-'));
    runtimeBaseDir = path.join(root, '.qwen');
    chatsDir = path.join(
      new Storage(root, runtimeBaseDir).getProjectDir(),
      'chats',
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeConfig(): Config {
    const storage = new Storage(root, runtimeBaseDir);
    return {
      getSessionId: () => SESSION_ID,
      getProjectRoot: () => root,
      getCliVersion: () => '1.0.0',
      storage,
      getModel: () => 'qwen3-coder-plus',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFastModel: () => undefined,
      isInteractive: () => false,
      getExperimentalZedIntegration: () => false,
      getDebugMode: () => false,
      getToolRegistry: () => ({ getTool: () => undefined }),
      getResumedSessionData: () => undefined,
      getSessionService: () => new SessionService(root, { runtimeBaseDir }),
    } as unknown as Config;
  }

  it('restores model history from a full-record resume payload', () => {
    const config = makeConfig();
    config.getResumedSessionData = () =>
      ({
        conversation: {
          messages: [
            {
              uuid: 'model-1',
              parentUuid: null,
              sessionId: SESSION_ID,
              timestamp: '2026-06-27T00:00:00.000Z',
              type: 'system',
              subtype: 'session_model',
              cwd: root,
              version: '1.0.0',
              systemPayload: {
                modelId: 'qwen3-coder-plus',
                authType: 'openai',
              },
            },
          ],
        },
        lastCompletedUuid: 'model-1',
      }) as unknown as ReturnType<Config['getResumedSessionData']>;
    const recorder = new ChatRecordingService(config, undefined, false);
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'qwen3-coder-plus',
    ]);
  });

  it('drops abandoned model-history bindings and reattaches the live model on tool branch restore', async () => {
    const config = makeConfig();
    const recorder = new ChatRecordingService(config, undefined, false);
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    const args = { file_path: '/repo/a.ts' };
    recorder.recordUserMessage([{ text: 'ask' }]);
    await recorder.recordSessionModel({
      modelId: 'model-a',
      authType: 'openai',
    });
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ functionCall: { id: 'call-1', name: 'edit', args } }],
    });
    await recorder.recordSessionModel({
      modelId: 'model-b',
      authType: 'openai',
    });
    await recorder.recordSessionModel({
      modelId: 'model-c',
      authType: 'openai',
    });
    await recorder.flush();
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-a',
      'model-b',
      'model-c',
    ]);

    const restored = await recorder.restoreToolBranch({
      sessionId: SESSION_ID,
      originalCallId: 'call-1',
      name: 'edit',
      args,
      execution: { callId: 'call-2', name: 'edit', args },
      responseParts: [
        {
          functionResponse: {
            id: 'call-2',
            name: 'edit',
            response: { output: 'new' },
          },
        },
      ],
      toolCallResult: {
        callId: 'call-2',
        status: 'success',
        resultDisplay: 'updated',
      },
      truncatedCount: 1,
      survivingFileHistorySnapshots: [],
      isCurrent: () => true,
    });
    expect(restored).toBe(true);
    await recorder.flush();
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-a',
      'model-c',
    ]);
    const records = fs
      .readFileSync(transcriptPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    const modelRecords = records.filter(
      (record) => record.subtype === 'session_model',
    );
    expect(modelRecords).toHaveLength(4);
    expect(typeof modelRecords.at(-1)?.parentUuid).toBe('string');
    expect(modelRecords.at(-1)?.systemPayload).toEqual({
      modelId: 'model-c',
      authType: 'openai',
    });
  });

  it('refreshes the reattached session_model turn count after restoring an earlier turn', async () => {
    const config = makeConfig();
    const recorder = new ChatRecordingService(config, undefined, false);
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    const args = { file_path: '/repo/a.ts' };
    recorder.recordUserMessage([{ text: 'first' }]);
    await recorder.recordSessionModel({
      modelId: 'model-a',
      authType: 'openai',
    });
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ functionCall: { id: 'call-1', name: 'edit', args } }],
    });
    await recorder.recordSessionModel({
      modelId: 'model-b',
      authType: 'openai',
    });
    recorder.recordUserMessage([{ text: 'second' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ text: 'second reply' }],
    });
    await recorder.recordSessionModel({
      modelId: 'model-c',
      authType: 'openai',
    });
    await recorder.flush();
    expect(recorder.getModelHistory().at(-1)?.turnCount).toBe(2);

    const restored = await recorder.restoreToolBranch({
      sessionId: SESSION_ID,
      originalCallId: 'call-1',
      name: 'edit',
      args,
      execution: { callId: 'call-2', name: 'edit', args },
      responseParts: [
        {
          functionResponse: {
            id: 'call-2',
            name: 'edit',
            response: { output: 'new' },
          },
        },
      ],
      toolCallResult: {
        callId: 'call-2',
        status: 'success',
        resultDisplay: 'updated',
      },
      truncatedCount: 1,
      survivingFileHistorySnapshots: [],
      isCurrent: () => true,
    });
    expect(restored).toBe(true);
    await recorder.flush();
    const records = fs
      .readFileSync(transcriptPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    const modelRecords = records.filter(
      (record) => record.subtype === 'session_model',
    );
    expect(modelRecords.at(-1)?.modelHistoryTurnCount).toBe(1);
    expect(recorder.getModelHistory().at(-1)?.turnCount).toBe(1);
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-a',
      'model-c',
    ]);
  });

  it('does not resurrect a dropped previous binding when reattaching session_model metadata', async () => {
    const config = makeConfig();
    const recorder = new ChatRecordingService(config, undefined, false);
    const args = { file_path: '/repo/a.ts' };
    recorder.recordUserMessage([{ text: 'ask' }]);
    recorder.recordAssistantTurn({
      model: 'qwen3-coder-plus',
      message: [{ functionCall: { id: 'call-1', name: 'edit', args } }],
    });
    await recorder.recordSessionModel(
      { modelId: 'model-b', authType: 'openai' },
      { modelId: 'model-a', authType: 'openai' },
    );
    await recorder.flush();
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-a',
      'model-b',
    ]);

    const restored = await recorder.restoreToolBranch({
      sessionId: SESSION_ID,
      originalCallId: 'call-1',
      name: 'edit',
      args,
      execution: { callId: 'call-2', name: 'edit', args },
      responseParts: [
        {
          functionResponse: {
            id: 'call-2',
            name: 'edit',
            response: { output: 'new' },
          },
        },
      ],
      toolCallResult: {
        callId: 'call-2',
        status: 'success',
        resultDisplay: 'updated',
      },
      truncatedCount: 1,
      survivingFileHistorySnapshots: [],
      isCurrent: () => true,
    });
    expect(restored).toBe(true);
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-b',
    ]);
  });

  it('rolls back model history when a first switch write fails', async () => {
    const config = makeConfig();
    const recorder = new ChatRecordingService(config, undefined, false);
    const append = vi.spyOn(
      recorder as unknown as {
        appendRecordStrict: (...args: unknown[]) => Promise<void>;
      },
      'appendRecordStrict',
    );
    append.mockRejectedValueOnce(new Error('disk full'));
    await expect(
      recorder.recordSessionModel(
        { modelId: 'model-b', authType: 'openai' },
        { modelId: 'model-a', authType: 'openai' },
      ),
    ).resolves.toBe(false);
    expect(recorder.getModelHistory()).toEqual([]);
    await expect(
      recorder.recordSessionModel(
        { modelId: 'model-b', authType: 'openai' },
        { modelId: 'model-a', authType: 'openai' },
      ),
    ).resolves.toBe(true);
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-a',
      'model-b',
    ]);
  });

  it('re-anchors history when the live predecessor differs from the recorded tail', async () => {
    const config = makeConfig();
    const recorder = new ChatRecordingService(config, undefined, false);
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    await recorder.recordSessionModel({
      modelId: 'model-a',
      authType: 'openai',
    });
    await recorder.recordSessionModel({
      modelId: 'model-b',
      authType: 'openai',
    });
    await recorder.recordSessionModel(
      { modelId: 'model-c', authType: 'openai' },
      { modelId: 'model-a', authType: 'openai' },
    );
    await recorder.flush();
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-a',
      'model-b',
      'model-a',
      'model-c',
    ]);
    const records = fs
      .readFileSync(transcriptPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    expect(
      records.filter((record) => record.subtype === 'session_model').at(-1)
        ?.previousSessionModel,
    ).toEqual({ modelId: 'model-a', authType: 'openai' });
  });

  it('re-anchors when the live predecessor differs and the recorded tail already equals the target', async () => {
    const config = makeConfig();
    const recorder = new ChatRecordingService(config, undefined, false);
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    await recorder.recordSessionModel({
      modelId: 'model-a',
      authType: 'openai',
    });
    await recorder.recordSessionModel({
      modelId: 'model-b',
      authType: 'openai',
    });
    await recorder.recordSessionModel(
      { modelId: 'model-b', authType: 'openai' },
      { modelId: 'model-a', authType: 'openai' },
    );
    await recorder.flush();
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-a',
      'model-b',
      'model-a',
      'model-b',
    ]);
    const records = fs
      .readFileSync(transcriptPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    expect(
      records.filter((record) => record.subtype === 'session_model').at(-1)
        ?.previousSessionModel,
    ).toEqual({ modelId: 'model-a', authType: 'openai' });
  });

  it('does not persist a self-referential previous binding', async () => {
    const config = makeConfig();
    const recorder = new ChatRecordingService(config, undefined, false);
    const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    await recorder.recordSessionModel(
      { modelId: 'model-a', authType: 'openai' },
      { modelId: 'model-a', authType: 'openai' },
    );
    await recorder.flush();
    expect(recorder.getModelHistory().map((row) => row.modelId)).toEqual([
      'model-a',
    ]);
    expect(recorder.getModelHistory()[0]?.at).toBeTypeOf('string');
    const records = fs
      .readFileSync(transcriptPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ChatRecord);
    expect(
      records.filter((record) => record.subtype === 'session_model').at(-1)
        ?.previousSessionModel,
    ).toBeUndefined();
  });
});
