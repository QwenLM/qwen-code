/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs';
import * as realPath from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, it, expect, vi, describe } from 'vitest';
import { SessionService } from './sessionService.js';
import { SessionTranscriptReader } from './session-transcript-reader.js';
import { setSessionTranscriptMaxIndexBytesForTest } from './session-transcript-compactor.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { isToolResultDisplayEnvelope } from '../utils/tool-result-display-envelope.js';

describe('forking a session near the snapshot cap', () => {
  let cwd: string;
  const oldId = randomUUID();
  const newId = randomUUID();
  const transcriptPath = (id: string) =>
    new SessionTranscriptReader(cwd, undefined, cwd).getSessionFilePath(id);
  const fork = () =>
    new SessionService(cwd, { runtimeBaseDir: cwd }).forkSession(oldId, newId);
  beforeEach(() => {
    cwd = fs.mkdtempSync(realPath.join(tmpdir(), 'fork-window-'));
    vi.spyOn(jsonl, 'read');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setSessionTranscriptMaxIndexBytesForTest(undefined);
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  function msg(
    uuid: string,
    parentUuid: string | null,
    type: 'user' | 'assistant',
    seconds: number,
    text: string,
  ) {
    return {
      uuid,
      parentUuid,
      sessionId: oldId,
      type,
      cwd,
      version: '1.0.0',
      timestamp: new Date(1000 * seconds).toISOString(),
      message: { role: type === 'user' ? 'user' : 'model', parts: [{ text }] },
    };
  }
  function seedSession(extra: object[] = []) {
    const file = transcriptPath(oldId);
    fs.mkdirSync(realPath.dirname(file), { recursive: true });
    const lines = [
      msg('u1', null, 'user', 0, 'hi'),
      msg('u2', 'u1', 'assistant', 1, 'hello'),
      ...extra,
    ];
    fs.writeFileSync(file, lines.map((r) => JSON.stringify(r) + '\n').join(''));
    return { file };
  }
  function readJsonl(file: string): Array<Record<string, unknown>> {
    return fs
      .readFileSync(file, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
  }
  const isTmpOf = (id: string) => (name: string) =>
    name.startsWith('.' + id + '.') && name.endsWith('.tmp');
  it('rejects a windowed source before reading any fork records', async () => {
    const { file } = seedSession();
    const source = fs.readFileSync(file, 'utf8');
    const size = Buffer.byteLength(source);
    vi.mocked(jsonl.read).mockClear();
    setSessionTranscriptMaxIndexBytesForTest(size - 1);
    try {
      await expect(fork()).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
        sessionId: oldId,
        snapshotSize: size,
        maxBytes: size - 1,
      });
      expect(jsonl.read).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe(source);
      expect(fs.existsSync(transcriptPath(newId))).toBe(false);

      setSessionTranscriptMaxIndexBytesForTest(size);
      await expect(fork()).resolves.toMatchObject({ copiedCount: 2 });
      expect(jsonl.read).toHaveBeenCalledWith(file, { snapshotSize: size });
    } finally {
      setSessionTranscriptMaxIndexBytesForTest(undefined);
    }
  });

  it('forks without fitting the entire transcript into one string', async () => {
    const firstText = 'a'.repeat(1024);
    const lastText = 'é'.repeat(1024);
    seedSession([
      msg('u3', 'u2', 'user', 2, firstText),
      msg('u4', 'u3', 'assistant', 3, lastText),
    ]);
    const openFile = fs.promises.open;
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(async (...args) => {
        const handle = await openFile(...args);
        if (isTmpOf(newId)(realPath.basename(String(args[0])))) {
          const writeFile = handle.writeFile.bind(handle);
          vi.spyOn(handle, 'writeFile').mockImplementation((data, options) => {
            if (typeof data === 'string' && data.length > 1536) {
              throw new RangeError('test string length limit');
            }
            return writeFile(data, options);
          });
        }
        return handle;
      });

    try {
      const result = await fork();
      expect(result.copiedCount).toBe(4);
      const raw = fs.readFileSync(result.filePath, 'utf8');
      expect(raw.endsWith('\n')).toBe(true);
      expect(
        readJsonl(result.filePath).map((record) => record['uuid']),
      ).toEqual(['u1', 'u2', 'u3', 'u4']);
      expect(raw).toContain(firstText);
      expect(raw).toContain(lastText);
    } finally {
      open.mockRestore();
    }
  });

  it('preserves display slimming while writing individual records', async () => {
    seedSession([
      {
        ...msg('u3', 'u2', 'assistant', 2, 'tool output'),
        type: 'tool_result',
        toolCallResult: {
          status: 'success',
          resultDisplay: 'output'.repeat(4096),
        },
      },
    ]);
    const result = await fork();
    const last = readJsonl(result.filePath).at(-1);
    const tool = last?.['toolCallResult'] as { resultDisplay: unknown };
    expect(isToolResultDisplayEnvelope(tool.resultDisplay)).toBe(true);
  });
});
