import { describe, expect, it } from 'vitest';
import {
  deleteTranscriptMessageGroups,
  getTranscriptMessageGroups,
} from '../utils/message-group-deletion.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  appendModelHistory,
  filterModelHistoryForRewind,
  isValidSessionModelPayload,
  type ModelHistoryEntry,
  rebuildModelHistoryFromRecords,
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

  it('filters rewind bindings by known active branch and falls back to turn count', () => {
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
        [null, 'ra'],
        activeBranchRecords,
      ).map((entry) => entry.modelId),
    ).toEqual(['a']);
    // After deleting an earlier turn, a surviving record on the active prefix
    // can carry a higher original turnCount and must still be kept.
    expect(
      filterModelHistoryForRewind(
        history,
        1,
        [null, 'rb'],
        activeBranchRecords,
      ).map((entry) => entry.modelId),
    ).toEqual(['a', 'b']);
    // Even without activeBranchRecords (projected restore), a surviving
    // turnParentUuid anchor is kept while entries beyond targetTurnIndex drop.
    expect(
      filterModelHistoryForRewind(history, 1, [null, 'ra'], []).map(
        (entry) => entry.modelId,
      ),
    ).toEqual(['a']);
    expect(
      filterModelHistoryForRewind(history, 1, [null, 'rb'], []).map(
        (entry) => entry.modelId,
      ),
    ).toEqual(['a', 'b']);

    // Deleting an earlier turn rewrites surviving session_model turn counts so
    // live, TS-restored, and Rust-restored rewind all agree.
    const base = {
      sessionId: 's1',
      timestamp: '2026-12-20T00:00:00.000Z',
      cwd: '/tmp',
      version: '1',
    };
    const transcript = [
      {
        ...base,
        uuid: 'u0',
        parentUuid: null,
        type: 'user',
        promptId: 'p0',
        message: { role: 'user', parts: [{ text: 't0' }] },
      },
      {
        ...base,
        uuid: 'a0',
        parentUuid: 'u0',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'r0' }] },
      },
      {
        ...base,
        uuid: 'cmd',
        parentUuid: 'a0',
        type: 'system',
        subtype: 'slash_command',
        promptId: 'p0',
        systemPayload: {
          phase: 'result',
          rawCommand: '/goal',
          sentToModel: false,
        },
      },
      {
        ...base,
        uuid: 'm1',
        parentUuid: 'cmd',
        type: 'system',
        subtype: 'session_model',
        modelHistoryTurnCount: 1,
        systemPayload: { modelId: 'm1', authType: 'openai' },
      },
      {
        ...base,
        uuid: 'u1',
        parentUuid: 'm1',
        type: 'user',
        promptId: 'p1',
        message: { role: 'user', parts: [{ text: 't1' }] },
      },
      {
        ...base,
        uuid: 'a1',
        parentUuid: 'u1',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'r1' }] },
      },
      {
        ...base,
        uuid: 'm2',
        parentUuid: 'a1',
        type: 'system',
        subtype: 'session_model',
        modelHistoryTurnCount: 2,
        systemPayload: { modelId: 'm2', authType: 'openai' },
      },
    ] as ChatRecord[];
    const [firstGroup] = getTranscriptMessageGroups(transcript);
    const deleted = deleteTranscriptMessageGroups(transcript, [firstGroup.id], {
      ...base,
      uuid: 'del-anchor',
      parentUuid: null,
      type: 'system',
      subtype: 'message_group_deletion',
    } as unknown as ChatRecord);
    const rebuilt = rebuildModelHistoryFromRecords(deleted.records);
    expect(rebuilt.map((entry) => entry.turnCount)).toEqual([0, 1]);
    expect(
      filterModelHistoryForRewind(rebuilt, 0, ['m1', 'm2'], []).map(
        (entry) => entry.modelId,
      ),
    ).toEqual(['m1']);
  });
});
