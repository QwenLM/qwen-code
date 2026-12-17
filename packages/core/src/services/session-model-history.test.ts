import { describe, expect, it } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import {
  appendModelHistory,
  filterModelHistoryForRewind,
  isValidSessionModelPayload,
  type ModelHistoryEntry,
} from './session-model-history.js';

function record(overrides: Partial<ChatRecord>): ChatRecord {
  return {
    uuid: 'r1',
    parentUuid: null,
    sessionId: 's',
    timestamp: '2026-12-15T00:00:00.000Z',
    type: 'system',
    subtype: 'session_model',
    cwd: '/w',
    version: '1.0.0',
    modelHistoryTurnCount: 1,
    ...overrides,
  };
}

describe('session model history projection', () => {
  it('keeps the previous route with the first change and no invented start time', () => {
    const history: ModelHistoryEntry[] = [];
    const first = {
      modelId: 'same',
      authType: 'openai',
      baseUrl: 'https://one.test',
    };
    const second = {
      modelId: 'same',
      authType: 'openai',
      baseUrl: 'https://two.test',
    };
    appendModelHistory(
      history,
      record({
        uuid: 'r1',
        previousSessionModel: first,
        systemPayload: second,
      }),
    );
    expect(history).toMatchObject([
      { ...first, at: undefined, recordUuid: 'r1', turnCount: 1 },
      { ...second, at: expect.any(String), recordUuid: 'r1', turnCount: 1 },
    ]);
  });

  it('deduplicates consecutive bindings and caps history at 20', () => {
    const history: ModelHistoryEntry[] = [];
    for (let index = 0; index < 25; index += 1) {
      const payload = { modelId: `model-${index}`, authType: 'openai' };
      appendModelHistory(
        history,
        record({ uuid: `r${index}`, systemPayload: payload }),
      );
      appendModelHistory(
        history,
        record({ uuid: `dup-${index}`, systemPayload: payload }),
      );
    }
    expect(history).toHaveLength(20);
    expect(history[0]?.modelId).toBe('model-5');
    expect(history.at(-1)?.modelId).toBe('model-24');
  });

  it('rejects malformed optional payload fields', () => {
    expect(
      isValidSessionModelPayload({
        modelId: 'qwen3-coder-plus',
        authType: 'openai',
      }),
    ).toBe(true);
    expect(
      isValidSessionModelPayload({
        modelId: 'qwen3-coder-plus',
        authType: 'openai',
        isRuntime: 'false',
      }),
    ).toBe(false);
    expect(
      isValidSessionModelPayload({
        modelId: 'qwen3-coder-plus',
        authType: 'openai',
        baseUrl: 1,
      }),
    ).toBe(false);
    expect(
      isValidSessionModelPayload({
        modelId: 'qwen3-coder-plus',
        authType: 'openai',
        baseUrl: 'https://one.test',
        isRuntime: true,
      }),
    ).toBe(true);
  });

  it('filters rewind bindings by turn count or known dropped record uuids', () => {
    const history: ModelHistoryEntry[] = [
      { modelId: 'a', authType: 'openai', turnCount: 1, recordUuid: 'ra' },
      { modelId: 'b', authType: 'openai', turnCount: 2, recordUuid: 'rb' },
      { modelId: 'legacy', authType: 'openai', recordUuid: 'rc' },
    ];
    const activeBranchRecords = [
      { uuid: 'ra' },
      { uuid: 'rb' },
      { uuid: 'rc' },
    ] as unknown as ChatRecord[];
    expect(
      filterModelHistoryForRewind(
        history,
        1,
        [null, 'rb'],
        activeBranchRecords,
      ).map((entry) => entry.modelId),
    ).toEqual(['a']);
    expect(
      filterModelHistoryForRewind(history, 1, [null, 'rb'], []).map(
        (entry) => entry.modelId,
      ),
    ).toEqual(['a']);
  });
});
