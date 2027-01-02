/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  HARNESS_SESSION_FILE_PATTERN,
  extractHarnessSessionIdFromFilename,
  isHarnessSessionFilename,
  parseHarnessTranscriptJsonl,
  projectHarnessTranscript,
  sanitizeHarnessPath,
  sniffTranscriptFormatFromText,
} from './index.js';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

describe('harness-paths', () => {
  it('preserves case and replaces non-alphanumeric chars with hyphens', () => {
    expect(sanitizeHarnessPath('/Users/Alice/My_Project')).toBe(
      '-Users-Alice-My-Project',
    );
    expect(sanitizeHarnessPath('C:\\Users\\Alice\\Repo')).toBe(
      'C--Users-Alice-Repo',
    );
  });

  it('truncates paths over 200 chars with a deterministic base36 djb2 suffix', () => {
    const longPath = '/Users/alice/' + 'segment-'.repeat(35) + 'leaf';
    const sanitized = sanitizeHarnessPath(longPath);
    expect(sanitized.length).toBeGreaterThan(200);
    expect(sanitized.length).toBeLessThanOrEqual(212);
    expect(sanitized.slice(0, 200)).toBe(
      longPath.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200),
    );
    expect(sanitized[200]).toBe('-');
    // Deterministic across invocations and distinct for different suffixes
    expect(sanitizeHarnessPath(longPath)).toBe(sanitized);
    expect(sanitizeHarnessPath(longPath + '2')).not.toBe(sanitized);
  });

  it('pins the exact 200-char vs 201-char truncation boundary', () => {
    const exact200 = 'a'.repeat(200);
    expect(sanitizeHarnessPath(exact200)).toBe(exact200);
    expect(sanitizeHarnessPath(exact200).length).toBe(200);

    const len201 = 'a'.repeat(201);
    const truncated = sanitizeHarnessPath(len201);
    expect(truncated.startsWith(`${exact200}-`)).toBe(true);
    expect(truncated.length).toBeGreaterThan(201);
  });

  it('matches UUID JSONL filenames and extracts session IDs', () => {
    expect(HARNESS_SESSION_FILE_PATTERN.test(`${SESSION_ID}.jsonl`)).toBe(true);
    expect(isHarnessSessionFilename(`${SESSION_ID}.jsonl`)).toBe(true);
    expect(isHarnessSessionFilename('not-a-uuid.jsonl')).toBe(false);
    expect(isHarnessSessionFilename(`${SESSION_ID}.title.json`)).toBe(false);
    expect(extractHarnessSessionIdFromFilename(`${SESSION_ID}.jsonl`)).toBe(
      SESSION_ID,
    );
    expect(
      extractHarnessSessionIdFromFilename(`${SESSION_ID}.ledger.jsonl`),
    ).toBeUndefined();
  });
});

describe('sniffTranscriptFormatFromText', () => {
  it('distinguishes managed, harness, legacy, and unknown JSONL', () => {
    const managedHeader = JSON.stringify({
      uuid: 'm-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-04-01T00:00:00.000Z',
      type: 'system',
      subtype: 'managed_session_header_v1',
      cwd: '/repo',
      version: '0.32.0',
    });
    expect(sniffTranscriptFormatFromText(managedHeader)).toBe('managed');

    const managedEngine = JSON.stringify({
      uuid: 'm-2',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-04-01T00:00:00.000Z',
      type: 'system',
      subtype: 'session_execution_engine',
      cwd: '/repo',
      version: '0.32.0',
      systemPayload: { version: 1, engine: 'managed' },
    });
    expect(sniffTranscriptFormatFromText(managedEngine)).toBe('managed');

    const harnessUser = JSON.stringify({
      uuid: 'h-1',
      parentUuid: null,
      isSidechain: false,
      userType: 'external',
      cwd: '/repo',
      sessionId: SESSION_ID,
      version: '1.0.0',
      timestamp: '2026-04-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', content: 'hello harness' },
    });
    expect(sniffTranscriptFormatFromText(harnessUser)).toBe('harness');

    const harnessMetaFirst = [
      JSON.stringify({
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'qwen3-coder',
        timestamp: 1700000000000,
      }),
      harnessUser,
    ].join('\n');
    expect(sniffTranscriptFormatFromText(harnessMetaFirst)).toBe('harness');

    const legacyUser = JSON.stringify({
      uuid: 'l-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-04-01T00:00:00.000Z',
      type: 'user',
      cwd: '/repo',
      version: '0.32.0',
      message: { role: 'user', parts: [{ text: 'hello legacy' }] },
    });
    expect(sniffTranscriptFormatFromText(legacyUser)).toBe('legacy');

    expect(sniffTranscriptFormatFromText('')).toBe('unknown');
    expect(sniffTranscriptFormatFromText('not json')).toBe('unknown');
  });

  it('never misclassifies a managed transcript even if later lines contain harness-like entries', () => {
    const mixed = [
      JSON.stringify({
        uuid: 'm-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: '2026-04-01T00:00:00.000Z',
        type: 'system',
        subtype: 'managed_session_header_v1',
        cwd: '/repo',
        version: '0.32.0',
      }),
      JSON.stringify({
        type: 'custom-title',
        sessionId: SESSION_ID,
        customTitle: 'Managed Title',
      }),
    ].join('\n');
    expect(sniffTranscriptFormatFromText(mixed)).toBe('managed');
  });

  it('scans past unrecognized leading metadata lines within the multi-line sniff window', () => {
    const futureMetaFirst = [
      JSON.stringify({
        type: 'future-harness-meta-v2',
        sessionId: SESSION_ID,
        payload: { ok: true },
      }),
      JSON.stringify({
        uuid: 'h-1',
        parentUuid: null,
        isSidechain: false,
        userType: 'external',
        cwd: '/repo',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', content: 'after unknown line' },
      }),
    ].join('\n');
    expect(sniffTranscriptFormatFromText(futureMetaFirst)).toBe('harness');
  });
});

describe('projectHarnessTranscript', () => {
  it('projects user text/images, assistant thinking/text/tool_use, parallel tool_results, usage, and metadata', () => {
    const entries: Array<Record<string, unknown>> = [
      {
        type: 'runtime-config',
        sessionId: SESSION_ID,
        model: 'qwen3-coder-plus',
        timestamp: 1711929600000,
      },
      {
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        isSidechain: false,
        userType: 'external',
        cwd: '/Users/dev/project',
        sessionId: SESSION_ID,
        version: '1.0.0',
        gitBranch: 'main',
        timestamp: '2026-04-01T10:00:00.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect README and run tests' },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'iVBORw0KGgo=',
              },
            },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'u-1',
        isSidechain: false,
        userType: 'external',
        cwd: '/Users/dev/project',
        sessionId: SESSION_ID,
        version: '1.0.0',
        gitBranch: 'main',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'qwen3-coder-plus',
          stop_reason: 'tool_use',
          stop_sequence: null,
          content: [
            {
              type: 'thinking',
              thinking: 'Let me read the file',
              signature: '',
            },
            { type: 'text', text: 'Checking files now.' },
            {
              type: 'tool_use',
              id: 'call_1',
              name: 'Read',
              input: { file_path: 'README.md' },
            },
            {
              type: 'tool_use',
              id: 'call_2',
              name: 'Bash',
              input: { command: 'npm test' },
            },
          ],
          usage: {
            input_tokens: 120,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 40,
            output_tokens: 30,
          },
        },
      },
      {
        type: 'user',
        uuid: 'tr-1',
        parentUuid: 'a-1',
        isSidechain: false,
        userType: 'external',
        cwd: '/Users/dev/project',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:03.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_1',
              content: '# README',
            },
            {
              type: 'tool_result',
              tool_use_id: 'call_2',
              content: [{ type: 'text', text: 'Test failed' }],
              is_error: true,
            },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-2',
        parentUuid: 'tr-1',
        isSidechain: false,
        userType: 'external',
        cwd: '/Users/dev/project',
        sessionId: SESSION_ID,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:05.000Z',
        message: {
          id: 'msg_2',
          type: 'message',
          role: 'assistant',
          model: 'qwen3-coder-plus',
          stop_reason: 'end_turn',
          stop_sequence: null,
          content: [{ type: 'text', text: 'Done!' }],
          usage: {
            input_tokens: 200,
            output_tokens: 10,
          },
        },
      },
      {
        type: 'file-history-snapshot',
        messageId: 'u-1',
        snapshot: { messageId: 'u-1', trackedFileBackups: {} },
        isSnapshotUpdate: false,
      },
      {
        type: 'ai-title',
        sessionId: SESSION_ID,
        aiTitle: 'Auto Title',
      },
      {
        type: 'custom-title',
        sessionId: SESSION_ID,
        customTitle: 'Custom Session Title',
      },
      {
        type: 'last-prompt',
        sessionId: SESSION_ID,
        lastPrompt: 'Inspect README and run tests',
      },
    ];

    const result = projectHarnessTranscript(entries);
    expect(result.complete).toBe(true);
    expect(result.metadata).toMatchObject({
      sessionId: SESSION_ID,
      cwd: '/Users/dev/project',
      gitBranch: 'main',
      startTime: '2026-04-01T10:00:00.000Z',
      firstPrompt: 'Inspect README and run tests',
      lastPrompt: 'Inspect README and run tests',
      lastUserPromptAt: '2026-04-01T10:00:00.000Z',
      title: 'Custom Session Title',
      titleSource: 'manual',
      model: 'qwen3-coder-plus',
      leafUuid: 'a-2',
    });

    // u-1, a-1, tr-1 (call_1), tr-1:tool_result:1 (call_2), a-2
    expect(result.records).toHaveLength(5);
    expect(result.records[0]).toMatchObject({
      uuid: 'u-1',
      parentUuid: null,
      type: 'user',
      message: {
        role: 'user',
        parts: [
          { text: 'Inspect README and run tests' },
          { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
        ],
      },
    });
    expect(result.records[1]).toMatchObject({
      uuid: 'a-1',
      parentUuid: 'u-1',
      type: 'assistant',
      model: 'qwen3-coder-plus',
      usageMetadata: {
        promptTokenCount: 120,
        candidatesTokenCount: 30,
        cachedContentTokenCount: 40,
        totalTokenCount: 150,
      },
      message: {
        role: 'model',
        parts: [
          { text: 'Let me read the file', thought: true },
          { text: 'Checking files now.' },
          {
            functionCall: {
              id: 'call_1',
              name: 'Read',
              args: { file_path: 'README.md' },
            },
          },
          {
            functionCall: {
              id: 'call_2',
              name: 'Bash',
              args: { command: 'npm test' },
            },
          },
        ],
      },
    });
    expect(result.records[2]).toMatchObject({
      uuid: 'tr-1',
      parentUuid: 'a-1',
      type: 'tool_result',
      toolCallResult: {
        callId: 'call_1',
        status: 'success',
        resultDisplay: '# README',
      },
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_1',
              name: 'Read',
              response: { output: '# README' },
            },
          },
        ],
      },
    });
    expect(result.records[3]).toMatchObject({
      uuid: 'tr-1:tool_result:1',
      parentUuid: 'tr-1',
      type: 'tool_result',
      toolCallResult: {
        callId: 'call_2',
        status: 'error',
        resultDisplay: 'Test failed',
        error: { message: 'Test failed' },
      },
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_2',
              name: 'Bash',
              response: { error: 'Test failed' },
            },
          },
        ],
      },
    });
    expect(result.records[4]).toMatchObject({
      uuid: 'a-2',
      parentUuid: 'tr-1:tool_result:1',
      type: 'assistant',
    });
  });

  it('follows active-leaf for rewind, null rewind, and post-rewind continuation', () => {
    const base = {
      isSidechain: false,
      userType: 'external',
      cwd: '/repo',
      sessionId: SESSION_ID,
      version: '1.0.0',
    };
    const u1 = {
      ...base,
      type: 'user',
      uuid: 'u-1',
      parentUuid: null,
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: 'First' },
    };
    const a1 = {
      ...base,
      type: 'assistant',
      uuid: 'a-1',
      parentUuid: 'u-1',
      timestamp: '2026-04-01T10:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'R1' }] },
    };
    const u2 = {
      ...base,
      type: 'user',
      uuid: 'u-2',
      parentUuid: 'a-1',
      timestamp: '2026-04-01T10:00:02.000Z',
      message: { role: 'user', content: 'Second (rewound away)' },
    };
    const rewindToA1 = {
      type: 'active-leaf',
      sessionId: SESSION_ID,
      leafUuid: 'a-1',
      explicit: true,
      rewound: true,
      timestamp: 1711929605000,
    };

    // Rewound to a-1: u-2 is excluded
    const rewound = projectHarnessTranscript([u1, a1, u2, rewindToA1]);
    expect(rewound.records.map((r) => r.uuid)).toEqual(['u-1', 'a-1']);
    expect(rewound.metadata.leafUuid).toBe('a-1');

    // Rewound to null: active chain is empty
    const rewoundNull = projectHarnessTranscript([
      u1,
      a1,
      { ...rewindToA1, leafUuid: null },
    ]);
    expect(rewoundNull.records).toEqual([]);
    expect(rewoundNull.metadata.leafUuid).toBeNull();

    // New branch appended after active-leaf becomes the new active chain
    const u2New = {
      ...base,
      type: 'user',
      uuid: 'u-2-new',
      parentUuid: 'a-1',
      timestamp: '2026-04-01T10:00:10.000Z',
      message: { role: 'user', content: 'New second turn' },
    };
    const continued = projectHarnessTranscript([u1, a1, u2, rewindToA1, u2New]);
    expect(continued.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'u-2-new',
    ]);
    expect(continued.metadata.lastUserPromptAt).toBe(
      '2026-04-01T10:00:10.000Z',
    );
  });

  it('tracks ai-title source, skips isMeta prompts, and handles compact_boundary logicalParentUuid', () => {
    const base = {
      isSidechain: false,
      userType: 'external',
      cwd: '/repo',
      sessionId: SESSION_ID,
      version: '1.0.0',
    };
    const jsonl = [
      JSON.stringify({
        ...base,
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'Original prompt' },
      }),
      JSON.stringify({
        ...base,
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'c-1',
        parentUuid: null,
        logicalParentUuid: 'u-1',
        content: 'Conversation compacted',
        level: 'info',
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 200 },
        timestamp: '2026-04-01T10:01:00.000Z',
      }),
      JSON.stringify({
        ...base,
        type: 'user',
        uuid: 'm-1',
        parentUuid: 'c-1',
        isMeta: true,
        timestamp: '2026-04-01T10:02:00.000Z',
        message: { role: 'user', content: 'Injected meta instruction' },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        uuid: 'a-2',
        parentUuid: 'm-1',
        timestamp: '2026-04-01T10:03:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
      }),
      JSON.stringify({
        type: 'ai-title',
        sessionId: SESSION_ID,
        aiTitle: 'Auto Generated Title',
      }),
    ].join('\n');

    const result = parseHarnessTranscriptJsonl(jsonl);
    expect(result.complete).toBe(true);
    expect(result.metadata.title).toBe('Auto Generated Title');
    expect(result.metadata.titleSource).toBe('auto');
    expect(result.metadata.firstPrompt).toBe('Original prompt');
    expect(result.metadata.lastUserPromptAt).toBe('2026-04-01T10:00:00.000Z');
    // m-1 (isMeta) is omitted; u-1 -> c-1 -> a-2 stays connected
    expect(result.records.map((r) => r.uuid)).toEqual(['u-1', 'c-1', 'a-2']);
    expect(result.records[2]?.parentUuid).toBe('c-1');
  });

  it('traverses attachment DAG entries between user and assistant without dropping earlier turns', () => {
    const base = {
      isSidechain: false,
      userType: 'external',
      cwd: '/repo',
      sessionId: SESSION_ID,
      version: '1.0.0',
    };
    const result = projectHarnessTranscript([
      {
        ...base,
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Read hello.txt' }],
        },
      },
      {
        ...base,
        type: 'attachment',
        uuid: 'att-1',
        parentUuid: 'u-1',
        timestamp: '2026-04-01T10:00:00.100Z',
        attachment: { type: 'system_context' },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'att-1',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Reading now.' }],
        },
      },
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: false,
        timestamp: 1711929601000,
      },
    ]);
    expect(result.records.map((r) => r.uuid)).toEqual(['u-1', 'a-1']);
    expect(result.records[1]?.parentUuid).toBe('u-1');
    expect(result.metadata.firstPrompt).toBe('Read hello.txt');
  });

  it('marks incomplete JSONL when a trailing line is truncated', () => {
    const line1 = JSON.stringify({
      type: 'user',
      uuid: 'u-1',
      parentUuid: null,
      isSidechain: false,
      userType: 'external',
      cwd: '/repo',
      sessionId: SESSION_ID,
      version: '1.0.0',
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: 'Hello' },
    });
    const parsed = parseHarnessTranscriptJsonl(
      `${line1}\n{"type":"assistant","uuid":`,
    );
    expect(parsed.complete).toBe(false);
    expect(parsed.records).toHaveLength(1);
  });

  it('preserves file-declared sessionId/cwd on metadata even when fallback options are provided', () => {
    const otherId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const result = projectHarnessTranscript(
      [
        {
          type: 'user',
          uuid: 'u-1',
          parentUuid: null,
          isSidechain: false,
          userType: 'external',
          cwd: '/actual/cwd',
          sessionId: otherId,
          version: '1.0.0',
          timestamp: '2026-04-01T10:00:00.000Z',
          message: { role: 'user', content: 'Hello' },
        },
      ],
      {
        fallbackSessionId: SESSION_ID,
        fallbackCwd: '/fallback/cwd',
      },
    );
    expect(result.metadata.sessionId).toBe(otherId);
    expect(result.metadata.cwd).toBe('/actual/cwd');

    // When entries omit sessionId/cwd, metadata leaves them undefined instead
    // of spoofing them with fallback options.
    const emptyMeta = projectHarnessTranscript(
      [
        {
          type: 'file-history-snapshot',
          messageId: 'u-1',
          snapshot: { messageId: 'u-1', trackedFileBackups: {} },
          isSnapshotUpdate: false,
        },
      ],
      { fallbackSessionId: SESSION_ID, fallbackCwd: '/fallback/cwd' },
    );
    expect(emptyMeta.metadata.sessionId).toBeUndefined();
    expect(emptyMeta.metadata.cwd).toBeUndefined();
  });

  it('does not let trailing non-conversation system or attachment entries override active chain or rewind', () => {
    const base = {
      isSidechain: false,
      userType: 'external',
      cwd: '/repo',
      sessionId: SESSION_ID,
      version: '1.0.0',
    };
    const u1 = {
      ...base,
      type: 'user',
      uuid: 'u-1',
      parentUuid: null,
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: 'Turn 1' },
    };
    const a1 = {
      ...base,
      type: 'assistant',
      uuid: 'a-1',
      parentUuid: 'u-1',
      timestamp: '2026-04-01T10:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'R1' }] },
    };
    const u2 = {
      ...base,
      type: 'user',
      uuid: 'u-2',
      parentUuid: 'a-1',
      timestamp: '2026-04-01T10:00:02.000Z',
      message: { role: 'user', content: 'Turn 2 (rewound)' },
    };
    const trailingSystem = {
      ...base,
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'sys-1',
      parentUuid: null,
      content: '1000ms',
      level: 'info',
      timestamp: '2026-04-01T10:00:03.000Z',
    };
    const trailingAttachment = {
      ...base,
      type: 'attachment',
      uuid: 'att-after-rewind',
      parentUuid: 'u-2',
      timestamp: '2026-04-01T10:00:04.000Z',
      attachment: { type: 'system_context' },
    };

    // Without active-leaf, a trailing parentless system entry must not drop u-1 -> a-1
    const withTrailingSystem = projectHarnessTranscript([
      u1,
      a1,
      trailingSystem,
    ]);
    expect(withTrailingSystem.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
    ]);

    // After an explicit active-leaf rewind to a-1, a subsequent attachment must not resurrect u-2
    const withPostRewindAttachment = projectHarnessTranscript([
      u1,
      a1,
      u2,
      {
        type: 'active-leaf',
        sessionId: SESSION_ID,
        leafUuid: 'a-1',
        explicit: true,
        rewound: true,
        timestamp: 1711929603000,
      },
      trailingAttachment,
    ]);
    expect(withPostRewindAttachment.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
    ]);
  });

  it('folds isCompactSummary into chat_compression.systemPayload.compressedHistory', () => {
    const base = {
      isSidechain: false,
      userType: 'external',
      cwd: '/repo',
      sessionId: SESSION_ID,
      version: '1.0.0',
    };
    const result = projectHarnessTranscript([
      {
        ...base,
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'Old pre-compact question' },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'u-1',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Old pre-compact answer' }],
        },
      },
      {
        ...base,
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'c-1',
        parentUuid: null,
        logicalParentUuid: 'a-1',
        content: 'Conversation compacted',
        level: 'info',
        compactMetadata: { trigger: 'auto', preTokens: 4000, postTokens: 600 },
        timestamp: '2026-04-01T10:01:00.000Z',
      },
      {
        ...base,
        type: 'user',
        uuid: 'sum-1',
        parentUuid: 'c-1',
        isCompactSummary: true,
        timestamp: '2026-04-01T10:01:01.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Compacted summary of prior work' }],
        },
      },
      {
        ...base,
        type: 'user',
        uuid: 'u-2',
        parentUuid: 'sum-1',
        timestamp: '2026-04-01T10:02:00.000Z',
        message: { role: 'user', content: 'Post-compact follow-up' },
      },
    ]);

    // sum-1 is folded into c-1's compressedHistory and not emitted as a standalone user turn
    expect(result.records.map((r) => r.uuid)).toEqual([
      'u-1',
      'a-1',
      'c-1',
      'u-2',
    ]);
    const compressionRecord = result.records[2];
    expect(compressionRecord?.subtype).toBe('chat_compression');
    expect(compressionRecord?.systemPayload).toMatchObject({
      info: {
        originalTokenCount: 4000,
        newTokenCount: 600,
        compressionStatus: 1,
        triggerReason: 'token_limit',
      },
      compressedHistory: [
        {
          role: 'user',
          parts: [{ text: 'Compacted summary of prior work' }],
        },
        {
          role: 'model',
          parts: [{ text: 'Got it. Thanks for the additional context!' }],
        },
      ],
    });
    expect(result.records[3]?.parentUuid).toBe('c-1');
  });

  it('populates daemonPromptId on projected user turns from message uuid even when Harness internal promptId differs', () => {
    const result = projectHarnessTranscript([
      {
        type: 'user',
        uuid: 'prompt-from-message-id',
        parentUuid: null,
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'First prompt' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'prompt-from-message-id',
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Reply' }],
        },
      },
      {
        type: 'user',
        uuid: 'daemon-prompt-2',
        promptId: 'harness-internal-turn-uuid',
        parentUuid: 'a-1',
        sessionId: SESSION_ID,
        cwd: '/repo',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: { role: 'user', content: 'Second prompt' },
      },
    ]);

    expect(result.records[0]?.type).toBe('user');
    expect(result.records[0]?.daemonPromptId).toBe('prompt-from-message-id');
    expect(result.records[1]?.type).toBe('assistant');
    expect(result.records[1]?.daemonPromptId).toBeUndefined();
    expect(result.records[2]?.type).toBe('user');
    expect(result.records[2]?.daemonPromptId).toBe('daemon-prompt-2');
    expect(result.records[2]?.promptId).toBe('harness-internal-turn-uuid');
  });

  it('preserves fileDiff and filePath from single and grouped toolUseResult entries', () => {
    const hunkA = '@@ -1,1 +1,1 @@\n-oldA\n+newA\n';
    const hunkB = '@@ -1,1 +1,1 @@\n-oldB\n+newB\n';
    const base = {
      sessionId: SESSION_ID,
      cwd: '/repo',
      version: '1.0.0',
    };
    const result = projectHarnessTranscript([
      {
        ...base,
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call-single',
              name: 'Edit',
              input: {
                file_path: '/repo/a.txt',
                old_string: 'oldA',
                new_string: 'newA',
              },
            },
          ],
        },
      },
      {
        ...base,
        type: 'user',
        uuid: 'u-res-1',
        parentUuid: 'a-1',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-single',
              content: 'Successfully modified file: /repo/a.txt',
            },
          ],
        },
        toolUseResult: {
          success: true,
          file_path: '/repo/a.txt',
          diff: hunkA,
          additions: 1,
          deletions: 1,
        },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a-2',
        parentUuid: 'u-res-1',
        timestamp: '2026-04-01T10:00:03.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call-write',
              name: 'Write',
              input: { file_path: '/repo/new.txt', content: 'hi\n' },
            },
            {
              type: 'tool_use',
              id: 'call-edit-b',
              name: 'Edit',
              input: {
                file_path: '/repo/b.txt',
                old_string: 'oldB',
                new_string: 'newB',
              },
            },
          ],
        },
      },
      {
        ...base,
        type: 'user',
        uuid: 'u-res-2',
        parentUuid: 'a-2',
        timestamp: '2026-04-01T10:00:04.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-write',
              content: 'File created successfully at: /repo/new.txt',
            },
            {
              type: 'tool_result',
              tool_use_id: 'call-edit-b',
              content: 'Successfully modified file: /repo/b.txt',
            },
          ],
        },
        toolUseResult: [
          { success: true, file_path: '/repo/new.txt', bytesWritten: 3 },
          {
            success: true,
            file_path: '/repo/b.txt',
            diff: hunkB,
            additions: 1,
            deletions: 1,
          },
        ],
      },
    ]);

    const toolResults = result.records.filter((r) => r.type === 'tool_result');
    expect(toolResults).toHaveLength(3);
    expect(toolResults[0]?.toolCallResult).toMatchObject({
      callId: 'call-single',
      fileDiff: hunkA,
      filePath: '/repo/a.txt',
    });
    expect(toolResults[1]?.toolCallResult).toMatchObject({
      callId: 'call-write',
      filePath: '/repo/new.txt',
    });
    expect(toolResults[1]?.toolCallResult?.fileDiff).toBeUndefined();
    expect(toolResults[2]?.toolCallResult).toMatchObject({
      callId: 'call-edit-b',
      fileDiff: hunkB,
      filePath: '/repo/b.txt',
    });
  });

  it('aligns grouped toolUseResult entries by every tool_result block', () => {
    const hunkA = '@@ -1,1 +1,1 @@\n-oldA\n+newA\n';
    const hunkB = '@@ -1,1 +1,1 @@\n-oldB\n+newB\n';
    const base = {
      sessionId: SESSION_ID,
      cwd: '/repo',
      version: '1.0.0',
    };
    const result = projectHarnessTranscript([
      {
        ...base,
        type: 'assistant',
        uuid: 'a-orphan',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call-a',
              name: 'Edit',
              input: {
                file_path: '/repo/a.txt',
                old_string: 'oldA',
                new_string: 'newA',
              },
            },
            {
              type: 'tool_use',
              id: 'call-b',
              name: 'Edit',
              input: {
                file_path: '/repo/b.txt',
                old_string: 'oldB',
                new_string: 'newB',
              },
            },
          ],
        },
      },
      {
        ...base,
        type: 'user',
        uuid: 'u-orphan',
        parentUuid: 'a-orphan',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              content: 'orphan block without tool_use_id',
            },
            {
              type: 'tool_result',
              tool_use_id: 'call-a',
              content: 'Successfully modified file: /repo/a.txt',
            },
            {
              type: 'tool_result',
              tool_use_id: 'call-b',
              content: 'Successfully modified file: /repo/b.txt',
            },
          ],
        },
        toolUseResult: [
          { success: true, file_path: '/repo/orphan.txt' },
          {
            success: true,
            file_path: '/repo/a.txt',
            diff: hunkA,
            additions: 1,
            deletions: 1,
          },
          {
            success: true,
            file_path: '/repo/b.txt',
            diff: hunkB,
            additions: 1,
            deletions: 1,
          },
        ],
      },
    ]);

    const toolResults = result.records.filter((r) => r.type === 'tool_result');
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]?.toolCallResult).toMatchObject({
      callId: 'call-a',
      fileDiff: hunkA,
      filePath: '/repo/a.txt',
    });
    expect(toolResults[1]?.toolCallResult).toMatchObject({
      callId: 'call-b',
      fileDiff: hunkB,
      filePath: '/repo/b.txt',
    });
  });
});
