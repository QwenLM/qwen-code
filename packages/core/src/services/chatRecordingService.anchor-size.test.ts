/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { estimateJsonUtf8Bytes } from '../utils/json-utf8-size.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import type { SessionWriterLease } from './session-writer-lease.js';

vi.mock('../utils/jsonl-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/jsonl-utils.js')>();
  return {
    ...actual,
    writeLine: vi.fn().mockResolvedValue(undefined),
  };
});

describe('estimateJsonUtf8Bytes', () => {
  it('matches Buffer.byteLength(JSON.stringify(value)) for plain records, CJK, and emoji', () => {
    const samples: unknown[] = [
      null,
      true,
      false,
      0,
      -12345.678,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '',
      'hello world',
      '中文内容 🚀',
      [1, undefined, () => {}, 'a', null],
      {
        uuid: 'u-1',
        skipped: undefined,
        fn: () => {},
        sym: Symbol('s'),
        nested: { text: '汉'.repeat(200), count: 42 },
        when: new Date('2026-12-17T00:00:00.000Z'),
      },
    ];

    for (const sample of samples) {
      expect(estimateJsonUtf8Bytes(sample)).toBe(
        Buffer.byteLength(JSON.stringify(sample), 'utf8'),
      );
    }
  });

  it('handles shared non-cyclic object references without treating them as cycles', () => {
    const shared = { label: 'shared-leaf', value: 7 };
    const dag = { first: shared, second: [shared, shared] };
    expect(estimateJsonUtf8Bytes(dag)).toBe(
      Buffer.byteLength(JSON.stringify(dag), 'utf8'),
    );
  });

  it('returns null for circular references, BigInt, throwing getters/toJSON, and excessive nesting', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(estimateJsonUtf8Bytes(circular)).toBeNull();

    expect(estimateJsonUtf8Bytes({ big: 10n })).toBeNull();

    const throwingGetter = {};
    Object.defineProperty(throwingGetter, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter failed');
      },
    });
    expect(estimateJsonUtf8Bytes(throwingGetter)).toBeNull();

    const throwingToJson = {
      toJSON() {
        throw new Error('toJSON failed');
      },
    };
    expect(estimateJsonUtf8Bytes(throwingToJson)).toBeNull();

    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 150; i++) {
      deep = { child: deep };
    }
    expect(estimateJsonUtf8Bytes(deep)).toBe(
      Buffer.byteLength(JSON.stringify(deep), 'utf8'),
    );
  });

  it('matches JSON.stringify for boxed primitives, single-shot toJSON chains, and patched BigInt.prototype', () => {
    const fnWithToJson = () => {};
    (fnWithToJson as { toJSON?: () => string }).toJSON = () => 'abc';
    const selfToJson: Record<string, unknown> = {};
    selfToJson['toJSON'] = () => selfToJson;

    const cases: Array<[string, unknown]> = [
      ['boxed-nan', Object(NaN)],
      ['boxed-false', new Boolean(false)],
      ['boxed-string', new String('abc')],
      ['boxed-number', new Number(42)],
      ['boxed-bigint', Object(1n)],
      ['function-tojson', fnWithToJson],
      ['double-tojson-under', { toJSON: () => ({ toJSON: () => 'x' }) }],
      [
        'double-tojson-over',
        { toJSON: () => ({ toJSON: () => 'z'.repeat(500) }) },
      ],
      ['self-tojson', selfToJson],
    ];
    const rows = cases.map(([name, value]) => {
      let expected: number | null;
      try {
        const serialized = JSON.stringify(value);
        expected =
          serialized === undefined
            ? null
            : Buffer.byteLength(serialized, 'utf8');
      } catch {
        expected = null;
      }
      return { name, expected, actual: estimateJsonUtf8Bytes(value) };
    });
    expect(rows.map(({ name, actual }) => ({ name, actual }))).toEqual(
      rows.map(({ name, expected }) => ({ name, actual: expected })),
    );

    // A process-wide `BigInt.prototype.toJSON` makes BigInt serializable.
    (BigInt.prototype as { toJSON?: () => string }).toJSON = function (
      this: bigint,
    ) {
      return this.toString();
    };
    try {
      const value = { n: 123n };
      expect(estimateJsonUtf8Bytes(value)).toBe(
        Buffer.byteLength(JSON.stringify(value), 'utf8'),
      );
    } finally {
      delete (BigInt.prototype as { toJSON?: () => string }).toJSON;
    }
  });
});

describe('ChatRecordingService anchor tracking avoids duplicate JSON.stringify', () => {
  let tempDir: string;
  let svc: ChatRecordingService;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-rec-anchor-size-'));
    const mockConfig = {
      getSessionId: vi.fn().mockReturnValue('test-anchor-session'),
      getProjectRoot: vi.fn().mockReturnValue(tempDir),
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      getModel: vi.fn().mockReturnValue('test-model'),
      getAuthType: vi.fn().mockReturnValue(undefined),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getFastModel: vi.fn().mockReturnValue(undefined),
      isInteractive: vi.fn().mockReturnValue(false),
      getDebugMode: vi.fn().mockReturnValue(false),
      getResumedSessionData: vi.fn().mockReturnValue(undefined),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn().mockReturnValue(undefined),
      }),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue(path.join(tempDir, 'tmp')),
        getProjectDir: vi.fn().mockReturnValue(tempDir),
      },
    } as unknown as Config;
    vi.mocked(jsonl.writeLine).mockResolvedValue(undefined);
    const mockLease = {
      sessionId: 'test-anchor-session',
      ownerId: 'test-owner-id',
      appendJsonLine: vi.fn((record: unknown) =>
        jsonl.writeLine(path.join(tempDir, 'session.jsonl'), record),
      ),
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as SessionWriterLease;
    svc = new ChatRecordingService(mockConfig);
    svc.activate(mockLease, undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('does not call JSON.stringify in updateMetadataAnchorTracking while still re-anchoring at threshold', async () => {
    await svc.recordCustomTitle('anchor-test-title');
    await svc.flush();
    vi.mocked(jsonl.writeLine).mockClear();

    const stringifySpy = vi.spyOn(JSON, 'stringify');

    const chunk = '汉'.repeat(1500);
    for (let i = 0; i < 12; i++) {
      svc.recordUserMessage([{ text: chunk }]);
    }
    await svc.flush();

    // Mocked writeLine does not serialize; anchor tracking must not call
    // JSON.stringify on its own.
    expect(stringifySpy).not.toHaveBeenCalled();

    const titleReanchors = vi
      .mocked(jsonl.writeLine)
      .mock.calls.filter(([, record]) => {
        const r = record as ChatRecord;
        return r.type === 'system' && r.subtype === 'custom_title';
      });
    expect(titleReanchors.length).toBeGreaterThanOrEqual(1);
  });

  it('serializes a record only once when the writer performs JSON.stringify', async () => {
    await svc.recordCustomTitle('single-stringify-title');
    await svc.flush();
    vi.mocked(jsonl.writeLine).mockImplementation(async (_file, data) => {
      JSON.stringify(data);
    });

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    svc.recordUserMessage([{ text: 'single pass message' }]);
    await svc.flush();

    expect(stringifySpy).toHaveBeenCalledTimes(1);
  });

  it('leaves circular serialization errors to the writer chain without preempting', async () => {
    await svc.recordCustomTitle('circular-error-title');
    await svc.flush();
    vi.mocked(jsonl.writeLine).mockClear();
    vi.mocked(jsonl.writeLine).mockImplementation(async () => {
      throw new TypeError('writer failure');
    });

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const payload = {
      version: 1,
      eventId: 'evt-1',
      timestamp: '2026-12-17T00:00:00.000Z',
      changes: [
        { action: 'upsert', artifactId: 'artifact-1', artifact: circular },
      ],
    } as unknown as Parameters<
      ChatRecordingService['recordSessionArtifactEvent']
    >[0];

    await expect(svc.recordSessionArtifactEvent(payload)).rejects.toThrow(
      'writer failure',
    );
    expect(jsonl.writeLine).toHaveBeenCalledTimes(1);
  });

  it('matches exact JSON.stringify UTF-8 byte length across deeply nested (>128) objects', () => {
    let nested: Record<string, unknown> = { leaf: 'deep\u0000value' };
    for (let i = 0; i < 160; i++) {
      nested = { child: nested };
    }
    const actual = Buffer.byteLength(JSON.stringify(nested), 'utf8');
    expect(estimateJsonUtf8Bytes(nested)).toBe(actual);
  });

  it('matches exact JSON.stringify UTF-8 byte length across escape-heavy strings, control chars, lone surrogates, and keys', () => {
    const cases: unknown[] = [
      '',
      'plain ascii',
      'quote"and\\backslash',
      'tabs\tnewlines\ncr\rbs\bff\f',
      '\x00\x01\x1b[31mred\x1b[0m\x1f',
      '\u0000'.repeat(6000),
      '中文🚀emoji🎉',
      'lone-high:\uD800-and-low:\uDC00-pair:\uD83D\uDE80',
      {
        customKey: {
          toJSON(key: string) {
            return `serialized:${key}`;
          },
        },
        arr: [
          {
            toJSON(key: string) {
              return `idx:${key}`;
            },
          },
        ],
      },
      {
        'key"with\\escapes\n\x00\x1b': 'val"\x00\x1b[32mok\x1b[0m',
        nested: ['\u0007', { a: 1, b: true, c: null, d: undefined }],
      },
    ];
    for (const sample of cases) {
      const actual = Buffer.byteLength(JSON.stringify(sample), 'utf8');
      expect(estimateJsonUtf8Bytes(sample)).toBe(actual);
    }
  });

  it('re-anchors within the 64 KiB tail window when records are dominated by 6x-escaped control characters', async () => {
    await svc.recordCustomTitle('nul-escape-title');
    await svc.flush();
    vi.mocked(jsonl.writeLine).mockClear();

    const writtenLines: string[] = [];
    vi.mocked(jsonl.writeLine).mockImplementation(async (_file, data) => {
      writtenLines.push(`${JSON.stringify(data)}\n`);
    });

    // Five records with 6,000 NUL chars each serialize to ~36 KiB per record
    // (~180 KiB total), so each must trigger a custom_title re-anchor and keep
    // the newest anchor well inside the 64 KiB tail read window.
    const nulPayload = '\u0000'.repeat(6000);
    for (let i = 0; i < 5; i++) {
      svc.recordUserMessage([{ text: nulPayload }]);
    }
    await svc.flush();

    let totalBytes = 0;
    let lastAnchorEndBytes = 0;
    let anchorCount = 0;
    for (const line of writtenLines) {
      totalBytes += Buffer.byteLength(line, 'utf8');
      const parsed = JSON.parse(line) as ChatRecord;
      if (parsed.type === 'system' && parsed.subtype === 'custom_title') {
        anchorCount += 1;
        lastAnchorEndBytes = totalBytes;
      }
    }

    expect(anchorCount).toBe(5);
    expect(totalBytes - lastAnchorEndBytes).toBeLessThan(64 * 1024);
  });

  it('counts the writer newline so a record one byte under the threshold still re-anchors', async () => {
    const threshold = 32 * 1024;
    const target = threshold - 1;
    const probeLines: string[] = [];
    vi.mocked(jsonl.writeLine).mockImplementation(async (_file, data) => {
      probeLines.push(JSON.stringify(data));
    });

    // Anchor tracking is inert until a title exists, so these calibration
    // records accrue nothing. Later records share the first probe's shape
    // (uuid parent, fixed-width timestamp), so the padding converges.
    let padding = threshold;
    let measured = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      svc.recordUserMessage([{ text: 'a'.repeat(padding) }]);
      await svc.flush();
      measured = Buffer.byteLength(probeLines.at(-1)!, 'utf8');
      if (measured === target) break;
      padding += target - measured;
    }
    expect(measured).toBe(target);

    await svc.recordCustomTitle('newline-byte-title');
    await svc.flush();
    vi.mocked(jsonl.writeLine).mockClear();
    const lines: string[] = [];
    vi.mocked(jsonl.writeLine).mockImplementation(async (_file, data) => {
      lines.push(JSON.stringify(data));
    });

    svc.recordUserMessage([{ text: 'a'.repeat(padding) }]);
    await svc.flush();

    const userLine = lines.find(
      (line) => (JSON.parse(line) as ChatRecord).type === 'user',
    )!;
    expect(Buffer.byteLength(userLine, 'utf8')).toBe(target);
    const anchors = lines.filter((line) => {
      const record = JSON.parse(line) as ChatRecord;
      return record.type === 'system' && record.subtype === 'custom_title';
    });
    expect(anchors).toHaveLength(1);
  });

  it('never accrues anchor bytes from unserializable records', async () => {
    await svc.recordCustomTitle('unserializable-title');
    await svc.flush();
    vi.mocked(jsonl.writeLine).mockClear();

    let anchors = 0;
    vi.mocked(jsonl.writeLine).mockImplementation(async (_file, data) => {
      const record = data as ChatRecord;
      if (record.type === 'system' && record.subtype === 'custom_title') {
        anchors += 1;
      }
    });

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    // A `null` estimate must contribute nothing: counting it as even one byte
    // per update would cross the 32 KiB threshold and write a spurious anchor.
    for (let i = 0; i < 33_000; i++) {
      await svc.recordSessionArtifactEvent({
        version: 1,
        eventId: `evt-${i}`,
        timestamp: '2026-12-18T00:00:00.000Z',
        changes: [
          { action: 'upsert', artifactId: 'artifact-1', artifact: circular },
        ],
      } as unknown as Parameters<
        ChatRecordingService['recordSessionArtifactEvent']
      >[0]);
    }
    await svc.flush();

    expect(anchors).toBe(0);
  });
});
