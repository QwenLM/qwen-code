/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initializeSessionRecency,
  stageSessionRecency,
  stageTranscriptRecency,
  captureTranscriptIdentity,
  readSessionRecency,
  readSessionRecencyAsync,
  readSessionRecencyOutcomeAsync,
  recordSessionRecency,
  sessionRecencyPath,
} from './session-recency.js';
import * as runtimeInfo from '../utils/runtime-info.js';
import * as recencyModule from './session-recency.js';
import { SessionService } from './sessionService.js';
import { Storage } from '../config/storage.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const CREATED = '2026-01-01T00:00:00.000Z';
const PROMPT = '2026-01-02T00:00:00.000Z';

describe('session recency', () => {
  let root: string;
  let file: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-recency-'));
    file = sessionRecencyPath(root, SESSION_ID);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('initializes once and never overwrites a newer writer stamp', () => {
    expect(initializeSessionRecency(file, CREATED)).toBe(CREATED);
    expect(initializeSessionRecency(file, PROMPT)).toBe(CREATED);
    expect(recordSessionRecency(file, 'turn-1', Date.parse(PROMPT))).toBe(
      PROMPT,
    );
    expect(initializeSessionRecency(file, CREATED)).toBe(PROMPT);
    expect(fs.readdirSync(root)).toEqual([`${SESSION_ID}.recency.json`]);
  });

  it('publishes only after flushing and lets a concurrent turn win', async () => {
    const result = await stageSessionRecency(file, CREATED, (commit) => {
      expect(fs.existsSync(file)).toBe(false);
      recordSessionRecency(file, 'turn', Date.parse(PROMPT));
      return commit();
    });
    expect(result).toBe(PROMPT);
    expect(readSessionRecency(file)).toBe(PROMPT);
    expect(fs.readdirSync(root)).toEqual([`${SESSION_ID}.recency.json`]);
  });

  it('removes a staged stamp if the archive fence rejects publication', async () => {
    expect(
      await stageSessionRecency(file, CREATED, () => undefined),
    ).toBeUndefined();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('publishes a staged transcript stamp while the transcript only grows', async () => {
    const transcript = path.join(root, `${SESSION_ID}.jsonl`);
    fs.writeFileSync(transcript, '{"turn":1}\n');
    const observed = await captureTranscriptIdentity(transcript);
    fs.appendFileSync(transcript, '{"turn":2}\n');
    expect(
      await stageTranscriptRecency(
        file,
        CREATED,
        transcript,
        transcript,
        observed,
      ),
    ).toBe(CREATED);
    expect(readSessionRecency(file)).toBe(CREATED);
    expect(fs.readdirSync(root).sort()).toEqual([
      `${SESSION_ID}.jsonl`,
      `${SESSION_ID}.recency.json`,
    ]);
  });

  it('refuses a staged stamp when the transcript was replaced before staging began', async () => {
    const transcript = path.join(root, `${SESSION_ID}.jsonl`);
    fs.writeFileSync(transcript, '{"turn":1}\n');
    const observed = await captureTranscriptIdentity(transcript);
    // Renamed over the path, the way archive maintenance replaces a
    // transcript; rm+create can hand back the very inode that was freed.
    const replacement = path.join(root, 'replacement.jsonl');
    fs.writeFileSync(replacement, '{"turn":2}\n');
    fs.renameSync(replacement, transcript);
    expect(
      await stageTranscriptRecency(
        file,
        CREATED,
        transcript,
        transcript,
        observed,
      ),
    ).toBeUndefined();
    expect(fs.readdirSync(root)).toEqual([`${SESSION_ID}.jsonl`]);
  });

  it('refuses a staged stamp for a transcript with no captured identity', async () => {
    const transcript = path.join(root, `${SESSION_ID}.jsonl`);
    expect(await captureTranscriptIdentity(transcript)).toBeUndefined();
    expect(
      await stageTranscriptRecency(
        file,
        CREATED,
        transcript,
        transcript,
        undefined,
      ),
    ).toBeUndefined();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('deduplicates the same turn and advances new turns despite a backwards clock', () => {
    expect(recordSessionRecency(file, 'one', Date.parse(PROMPT))).toBe(PROMPT);
    expect(recordSessionRecency(file, 'one', Date.parse(PROMPT) + 5000)).toBe(
      PROMPT,
    );
    expect(recordSessionRecency(file, 'two', Date.parse(CREATED))).toBe(
      '2026-01-02T00:00:00.001Z',
    );
  });

  it.each([
    '+275760-09-13T00:00:00.000Z',
    '+010000-01-01T00:00:00.000Z',
    '-000001-01-01T00:00:00.000Z',
    'not-a-date',
  ])(
    'ignores an out-of-contract sidecar and repairs it on a new turn: %s',
    (recencyAt) => {
      fs.writeFileSync(
        file,
        JSON.stringify({ version: 1, recencyAt, turnId: 'old' }),
      );
      expect(readSessionRecency(file)).toBeUndefined();
      expect(initializeSessionRecency(file, CREATED)).toBeUndefined();
      expect(recordSessionRecency(file, 'new', Date.parse(PROMPT))).toBe(
        PROMPT,
      );
      expect(readSessionRecency(file)).toBe(PROMPT);
      expect(recordSessionRecency(file, 'next', Date.parse(PROMPT))).toBe(
        '2026-01-02T00:00:00.001Z',
      );
    },
  );

  it.each([
    Number.MAX_VALUE,
    Number.NaN,
    Infinity,
    Date.parse('+010000-01-01T00:00:00.000Z'),
  ])(
    'rejects an invalid current time without throwing or touching the existing stamp: %s',
    (now) => {
      expect(initializeSessionRecency(file, CREATED)).toBe(CREATED);
      expect(recordSessionRecency(file, 'new', now)).toBeUndefined();
      expect(readSessionRecency(file)).toBe(CREATED);
    },
  );

  it('recovers when the previous timestamp has no successor in the storage range', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        recencyAt: '9999-12-31T23:59:59.999Z',
        turnId: 'old',
      }),
    );
    expect(recordSessionRecency(file, 'new', Date.parse(PROMPT))).toBe(PROMPT);
    expect(readSessionRecency(file)).toBe(PROMPT);
  });

  it('does not initialize an expanded-year timestamp', () => {
    expect(
      initializeSessionRecency(file, '+275760-09-13T00:00:00.000Z'),
    ).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('never follows a sidecar symlink when reading or writing', async () => {
    const outside = path.join(root, 'outside');
    fs.writeFileSync(outside, 'untouched');
    fs.symlinkSync(outside, file);
    expect(readSessionRecency(file)).toBeUndefined();
    await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
    expect(initializeSessionRecency(file, CREATED)).toBeUndefined();
    expect(recordSessionRecency(file, 'one', Date.parse(PROMPT))).toBe(PROMPT);
    await expect(readSessionRecencyAsync(file)).resolves.toBe(PROMPT);
    expect(fs.readFileSync(outside, 'utf8')).toBe('untouched');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
  });

  it('rejects malformed, oversized, and non-regular sidecars in both readers', async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, recencyAt: 'no' }));
    expect(readSessionRecency(file)).toBeUndefined();
    await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        recencyAt: PROMPT,
        turnId: 'x'.repeat(4096),
      }),
    );
    expect(readSessionRecency(file)).toBeUndefined();
    await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
    fs.rmSync(file);
    fs.mkdirSync(file);
    await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
  });

  it('accepts an exact 4096-byte sidecar and rejects a 4097-byte sidecar', async () => {
    const base = JSON.stringify({
      version: 1,
      recencyAt: PROMPT,
      turnId: '',
    });
    const padLength = 4096 - Buffer.byteLength(base);
    const exact = JSON.stringify({
      version: 1,
      recencyAt: PROMPT,
      turnId: 'a'.repeat(padLength),
    });
    expect(Buffer.byteLength(exact)).toBe(4096);
    fs.writeFileSync(file, exact);
    expect(readSessionRecency(file)).toBe(PROMPT);
    await expect(readSessionRecencyAsync(file)).resolves.toBe(PROMPT);

    const overByOne = JSON.stringify({
      version: 1,
      recencyAt: PROMPT,
      turnId: 'a'.repeat(padLength + 1),
    });
    expect(Buffer.byteLength(overByOne)).toBe(4097);
    fs.writeFileSync(file, overByOne);
    expect(readSessionRecency(file)).toBeUndefined();
    await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
  });

  it('rejects a prefilled FIFO without reading its valid recency payload', async () => {
    if (process.platform === 'win32') return;
    fs.rmSync(file, { force: true });
    execFileSync('mkfifo', [file]);
    const pipe = fs.openSync(file, fs.constants.O_RDWR);
    try {
      fs.writeSync(
        pipe,
        JSON.stringify({ version: 1, recencyAt: PROMPT, turnId: 'piped' }),
      );
      await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
    } finally {
      fs.closeSync(pipe);
    }
  });

  it('settles quickly on a writer-less FIFO (non-blocking open)', async () => {
    if (process.platform === 'win32') return;
    fs.rmSync(file, { force: true });
    execFileSync('mkfifo', [file]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        readSessionRecencyAsync(file).then(() => 'settled'),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('hung'), 1_500);
        }),
      ]);
      expect(outcome).toBe('settled');
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  it('assembles a successful read across multiple handle.read chunks', async () => {
    const raw = JSON.stringify({
      version: 1,
      recencyAt: PROMPT,
      turnId: 'x'.repeat(120),
    });
    fs.writeFileSync(file, raw);
    const realOpen = fs.promises.open.bind(fs.promises);
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(
        async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await realOpen(...args);
          vi.spyOn(handle, 'read').mockImplementation((async (opts: {
            buffer: Buffer;
            offset: number;
            length: number;
            position: number;
          }) => {
            const chunk = Math.min(10, opts.length);
            const slice = Buffer.from(raw).subarray(
              opts.position,
              opts.position + chunk,
            );
            slice.copy(opts.buffer, opts.offset);
            return { bytesRead: slice.length, buffer: opts.buffer };
          }) as unknown as typeof handle.read);
          return handle;
        },
      );
    try {
      await expect(readSessionRecencyAsync(file)).resolves.toBe(PROMPT);
    } finally {
      open.mockRestore();
    }
  });

  it('rejects valid payload from a non-regular descriptor before reading it', async () => {
    const raw = JSON.stringify({ version: 1, recencyAt: PROMPT });
    fs.writeFileSync(file, raw);
    const realOpen = fs.promises.open.bind(fs.promises);
    let readCalled = false;
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(
        async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await realOpen(...args);
          const stat = await handle.stat();
          vi.spyOn(handle, 'stat').mockResolvedValue({
            ...stat,
            isFile: () => false,
          });
          vi.spyOn(handle, 'read').mockImplementation(async () => {
            readCalled = true;
            return { bytesRead: 0, buffer: Buffer.alloc(0) };
          });
          return handle;
        },
      );
    try {
      await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
      expect(readCalled).toBe(false);
    } finally {
      open.mockRestore();
    }
  });

  it('rejects a file that grows past the 4096-byte cap after stat without reading unbounded data', async () => {
    // Valid JSON followed by trailing whitespace stays valid JSON even when
    // truncated to 4097 bytes, so only the post-read byte-cap check rejects it.
    const oversized =
      JSON.stringify({ version: 1, recencyAt: PROMPT }) + ' '.repeat(5000);
    fs.writeFileSync(file, oversized);
    const realOpen = fs.promises.open.bind(fs.promises);
    let maxRequestedLength = 0;
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(
        async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await realOpen(...args);
          const stat = await handle.stat();
          vi.spyOn(handle, 'stat').mockResolvedValue({
            ...stat,
            isFile: () => true,
            size: 64,
          });
          const realRead = handle.read.bind(handle);
          vi.spyOn(handle, 'read').mockImplementation((async (opts: {
            length?: number;
          }) => {
            if (typeof opts.length === 'number') {
              maxRequestedLength = Math.max(maxRequestedLength, opts.length);
            }
            return realRead(opts as Parameters<typeof realRead>[0]);
          }) as typeof handle.read);
          return handle;
        },
      );
    try {
      await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
      expect(maxRequestedLength).toBe(4097);
    } finally {
      open.mockRestore();
    }
  });

  it('skips reading a 0-byte sidecar file', async () => {
    fs.writeFileSync(file, '');
    const realOpen = fs.promises.open.bind(fs.promises);
    let readCalled = false;
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(
        async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await realOpen(...args);
          vi.spyOn(handle, 'read').mockImplementation(async () => {
            readCalled = true;
            return { bytesRead: 0, buffer: Buffer.alloc(0) };
          });
          return handle;
        },
      );
    try {
      await expect(readSessionRecencyAsync(file)).resolves.toBeUndefined();
      expect(readCalled).toBe(false);
    } finally {
      open.mockRestore();
    }
  });

  it('rejects an abort that lands inside handle.read without issuing another read', async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, recencyAt: PROMPT }));
    const controller = new AbortController();
    const reason = new Error('stop inside read');
    const realOpen = fs.promises.open.bind(fs.promises);
    let readCalls = 0;
    let close: ReturnType<typeof vi.spyOn> | undefined;
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(
        async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await realOpen(...args);
          const stat = await handle.stat();
          vi.spyOn(handle, 'stat').mockResolvedValue({
            ...stat,
            isFile: () => true,
            size: 100,
          });
          close = vi.spyOn(handle, 'close');
          vi.spyOn(handle, 'read').mockImplementation(async () => {
            readCalls += 1;
            if (readCalls === 1) {
              controller.abort(reason);
              return { bytesRead: 10, buffer: Buffer.alloc(10) };
            }
            return { bytesRead: 90, buffer: Buffer.alloc(90) };
          });
          return handle;
        },
      );
    try {
      await expect(
        readSessionRecencyAsync(file, { signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(readCalls).toBe(1);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
    }
  });

  it('rejects an abort that lands during JSON parsing after the read completed', async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, recencyAt: PROMPT }));
    const controller = new AbortController();
    const reason = new Error('stop during parse');
    const realOpen = fs.promises.open.bind(fs.promises);
    const realParse = JSON.parse.bind(JSON);
    let close: ReturnType<typeof vi.spyOn> | undefined;
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(
        async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await realOpen(...args);
          close = vi.spyOn(handle, 'close');
          return handle;
        },
      );
    const parse = vi.spyOn(JSON, 'parse').mockImplementation(((
      text: string,
    ) => {
      if (typeof text === 'string' && text.includes('"recencyAt"')) {
        controller.abort(reason);
      }
      return realParse(text);
    }) as typeof JSON.parse);
    try {
      await expect(
        readSessionRecencyAsync(file, { signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      parse.mockRestore();
      open.mockRestore();
    }
  });

  it('rejects promptly when abort lands during a stalled read', async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, recencyAt: PROMPT }));
    const controller = new AbortController();
    const reason = new Error('stop during stalled read');
    const realOpen = fs.promises.open.bind(fs.promises);
    let close: ReturnType<typeof vi.spyOn> | undefined;
    let readStarted = false;
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(
        async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await realOpen(...args);
          close = vi.spyOn(handle, 'close');
          // A wedged read that never settles and ignores any signal: only the
          // reader's own abort race can reject before the I/O lands.
          vi.spyOn(handle, 'read').mockImplementation((() => {
            readStarted = true;
            return new Promise<{ bytesRead: number; buffer: Buffer }>(() => {});
          }) as unknown as typeof handle.read);
          return handle;
        },
      );
    try {
      const pending = readSessionRecencyAsync(file, {
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(readStarted).toBe(true));
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
    }
  });

  it('keeps abort observable and closes an async handle opened before cancellation', async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, recencyAt: PROMPT }));
    const controller = new AbortController();
    const reason = new Error('stop recency read');
    const realOpen = fs.promises.open.bind(fs.promises);
    let close: ReturnType<typeof vi.spyOn> | undefined;
    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementationOnce(
        async (...args: Parameters<typeof fs.promises.open>) => {
          const handle = await realOpen(...args);
          close = vi.spyOn(handle, 'close');
          controller.abort(reason);
          return handle;
        },
      );
    try {
      await expect(
        readSessionRecencyAsync(file, { signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
    }

    const alreadyAborted = new AbortController();
    alreadyAborted.abort(reason);
    await expect(
      readSessionRecencyAsync(file, { signal: alreadyAborted.signal }),
    ).rejects.toBe(reason);
  });

  function setupTranscript() {
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace);
    const runtime = path.join(root, 'runtime');
    const chats = path.join(
      new Storage(workspace, runtime).getProjectDir(),
      'chats',
    );
    fs.mkdirSync(chats, { recursive: true });
    const transcript = path.join(chats, `${SESSION_ID}.jsonl`);
    const record = (
      uuid: string,
      timestamp: string,
      type: string,
      parentUuid: string | null,
    ) => ({
      uuid,
      timestamp,
      type,
      parentUuid,
      sessionId: SESSION_ID,
      cwd: workspace,
      version: 'test',
      ...(type === 'user'
        ? {
            provenance: 'real_user',
            message: { role: 'user', parts: [{ text: 'hello' }] },
          }
        : { subtype: 'session_source', systemPayload: { sourceType: 'cli' } }),
    });
    fs.writeFileSync(
      transcript,
      [
        record('source', CREATED, 'system', null),
        record('user', PROMPT, 'user', 'source'),
      ]
        .map((value) => JSON.stringify(value))
        .join('\n') + '\n',
    );
    return {
      service: new SessionService(workspace, { runtimeBaseDir: runtime }),
      chats,
      transcript,
      record,
    };
  }

  it('initializes a missing Bun stamp from the validated head without loading display metadata', async () => {
    const { service, chats } = setupTranscript();
    const bun = vi.spyOn(runtimeInfo, 'isBunRuntime').mockReturnValue(true);
    const full = vi.spyOn(service, 'getSessionListItem');
    try {
      expect(await service.getSessionRecencyAt(SESSION_ID)).toBe(PROMPT);
      expect(full).not.toHaveBeenCalled();
      expect(readSessionRecency(sessionRecencyPath(chats, SESSION_ID))).toBe(
        PROMPT,
      );
    } finally {
      full.mockRestore();
      bun.mockRestore();
    }
  });

  it('uses async reads and reports only fallback sidecar initialization', async () => {
    const { service } = setupTranscript();
    const onSidecarWrite = vi.fn();
    await expect(
      service.getSessionRecencyAt(SESSION_ID, 'active', { onSidecarWrite }),
    ).resolves.toBe(PROMPT);
    expect(onSidecarWrite).toHaveBeenCalledOnce();
    const syncRead = vi.spyOn(recencyModule, 'readSessionRecency');
    await expect(
      service.getSessionRecencyAt(SESSION_ID, 'active', { onSidecarWrite }),
    ).resolves.toBe(PROMPT);
    expect(syncRead).not.toHaveBeenCalled();
    expect(onSidecarWrite).toHaveBeenCalledOnce();
  });

  it('checkpoints canonical old prompt time and ignores later internal writes across restarts', async () => {
    const { service, transcript, record } = setupTranscript();
    expect(await service.getSessionRecencyAt(SESSION_ID)).toBe(PROMPT);
    fs.appendFileSync(
      transcript,
      JSON.stringify(
        record('maintenance', '2026-02-01T00:00:00.000Z', 'system', 'user'),
      ) + '\n',
    );
    expect(await service.getSessionRecencyAt(SESSION_ID)).toBe(PROMPT);
    expect(service.readSessionRecencyAt(SESSION_ID)).toBe(PROMPT);
  });

  it('falls back to canonical history for a poisoned sidecar without replacing the file during a read', async () => {
    const { service, chats } = setupTranscript();
    const sidecar = sessionRecencyPath(chats, SESSION_ID);
    const poisoned = JSON.stringify({
      version: 1,
      recencyAt: '+275760-09-13T00:00:00.000Z',
      turnId: 'old',
    });
    fs.writeFileSync(sidecar, poisoned);
    expect(await service.getSessionRecencyAt(SESSION_ID)).toBe(PROMPT);
    expect(fs.readFileSync(sidecar, 'utf8')).toBe(poisoned);
    expect(
      recordSessionRecency(sidecar, 'new', Date.parse(PROMPT) + 1000),
    ).toBe('2026-01-02T00:00:01.000Z');
    expect(await service.getSessionRecencyAt(SESSION_ID)).toBe(
      '2026-01-02T00:00:01.000Z',
    );
  });

  it('does not write checkpoints on read-only requests or for unknown sessions', async () => {
    const { service, chats } = setupTranscript();
    expect(
      await service.getSessionRecencyAt(SESSION_ID, 'active', {
        allowSidecarWrite: false,
      }),
    ).toBe(PROMPT);
    expect(fs.existsSync(sessionRecencyPath(chats, SESSION_ID))).toBe(false);
    expect(await service.getSessionRecencyAt('../escape')).toBeUndefined();
    expect(await service.getSessionRecencyAt('missing')).toBeUndefined();
  });
  it('preserves recency across archive/unarchive and deletes its sidecar with the session', async () => {
    const { service, chats } = setupTranscript();
    expect(await service.getSessionRecencyAt(SESSION_ID)).toBe(PROMPT);
    expect((await service.archiveSessions([SESSION_ID])).archived).toEqual([
      SESSION_ID,
    ]);
    expect(await service.getSessionRecencyAt(SESSION_ID, 'archived')).toBe(
      PROMPT,
    );
    expect(fs.existsSync(sessionRecencyPath(chats, SESSION_ID))).toBe(false);
    expect((await service.unarchiveSessions([SESSION_ID])).unarchived).toEqual([
      SESSION_ID,
    ]);
    expect(service.readSessionRecencyAt(SESSION_ID)).toBe(PROMPT);
    await service.removeSession(SESSION_ID);
    expect(service.readSessionRecencyAt(SESSION_ID)).toBeUndefined();
  });

  it('initializes a fork at its own creation instead of copied prompt time', async () => {
    const { service } = setupTranscript();
    const forkId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const before = Date.now();
    await service.forkSession(SESSION_ID, forkId);
    const recency = await service.getSessionRecencyAt(forkId);
    expect(Date.parse(recency!)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(recency!)).toBeLessThanOrEqual(Date.now());
  });

  it('refuses path and opaque identifiers before creating any sidecar', () => {
    const { service, chats } = setupTranscript();
    for (const sessionId of ['../escaped', 'opaque-id', 'nested/session', '']) {
      const decoy = path.join(chats, `${sessionId}.jsonl`);
      fs.mkdirSync(path.dirname(decoy), { recursive: true });
      fs.writeFileSync(decoy, '{}\n');
      expect(
        service.initializeSessionRecencyAt(sessionId, CREATED),
      ).toBeUndefined();
    }
    expect(fs.existsSync(sessionRecencyPath(chats, 'opaque-id'))).toBe(false);
    expect(fs.existsSync(sessionRecencyPath(chats, 'nested/session'))).toBe(
      false,
    );
    expect(
      fs.existsSync(path.join(path.dirname(chats), 'escaped.recency.json')),
    ).toBe(false);
  });

  it('keeps memory-only session initialization off disk', () => {
    const { service, chats } = setupTranscript();
    const emptyId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    expect(
      service.initializeSessionRecencyAt(emptyId, CREATED),
    ).toBeUndefined();
    expect(fs.existsSync(sessionRecencyPath(chats, emptyId))).toBe(false);
    expect(service.initializeSessionRecencyAt(SESSION_ID, CREATED)).toBe(
      CREATED,
    );
  });

  it('does not initialize after an aborted legacy read', async () => {
    const { service, chats } = setupTranscript();
    const controller = new AbortController();
    const read = vi
      .spyOn(service, 'getLastUserPromptAt')
      .mockImplementationOnce(async () => {
        controller.abort();
        return PROMPT;
      });
    await expect(
      service.getSessionRecencyAt(SESSION_ID, 'active', {
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(read).toHaveBeenCalledOnce();
    expect(fs.existsSync(sessionRecencyPath(chats, SESSION_ID))).toBe(false);
  });

  it('classifies missing, unreadable, valid, and transient-error outcomes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-recency-outcome-'));
    try {
      const target = sessionRecencyPath(dir, SESSION_ID);
      await expect(readSessionRecencyOutcomeAsync(target)).resolves.toEqual({
        kind: 'missing',
      });

      fs.writeFileSync(target, '');
      await expect(readSessionRecencyOutcomeAsync(target)).resolves.toEqual({
        kind: 'unreadable',
      });

      fs.writeFileSync(target, '{broken');
      await expect(readSessionRecencyOutcomeAsync(target)).resolves.toEqual({
        kind: 'unreadable',
      });

      fs.writeFileSync(
        target,
        JSON.stringify({ version: 1, recencyAt: PROMPT }),
      );
      await expect(readSessionRecencyOutcomeAsync(target)).resolves.toEqual({
        kind: 'valid',
        value: PROMPT,
      });

      const emfile = Object.assign(new Error('too many open files'), {
        code: 'EMFILE',
      });
      const openSpy = vi
        .spyOn(fs.promises, 'open')
        .mockRejectedValueOnce(emfile);
      try {
        await expect(readSessionRecencyOutcomeAsync(target)).resolves.toEqual({
          kind: 'error',
        });
      } finally {
        openSpy.mockRestore();
      }

      if (process.platform !== 'win32') {
        const linked = sessionRecencyPath(
          dir,
          '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
        );
        fs.symlinkSync(target, linked);
        await expect(readSessionRecencyOutcomeAsync(linked)).resolves.toEqual({
          kind: 'unreadable',
        });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports unreadable sidecars without invoking sync initialization', async () => {
    const { service, chats } = setupTranscript();
    const sidecar = sessionRecencyPath(chats, SESSION_ID);
    const initSpy = vi.spyOn(service, 'initializeSessionRecencyAt');
    for (const payload of ['', '{malformed']) {
      fs.writeFileSync(sidecar, payload);
      const onSidecarRead = vi.fn();
      const onSidecarWrite = vi.fn();
      const onSidecarUnreadable = vi.fn();
      const onTransientReadError = vi.fn();
      await expect(
        service.getSessionRecencyAt(SESSION_ID, 'active', {
          onSidecarRead,
          onSidecarWrite,
          onSidecarUnreadable,
          onTransientReadError,
        }),
      ).resolves.toBe(PROMPT);
      expect(onSidecarUnreadable).toHaveBeenCalledOnce();
      expect(onSidecarRead).not.toHaveBeenCalled();
      expect(onSidecarWrite).not.toHaveBeenCalled();
      expect(onTransientReadError).not.toHaveBeenCalled();
    }
    expect(initSpy).not.toHaveBeenCalled();
  });

  it('reports transient read errors instead of marking the sidecar unreadable', async () => {
    const { service, chats } = setupTranscript();
    const sidecar = sessionRecencyPath(chats, SESSION_ID);
    fs.writeFileSync(
      sidecar,
      JSON.stringify({ version: 1, recencyAt: '2026-06-01T00:00:00.000Z' }),
    );
    const emfile = Object.assign(new Error('too many open files'), {
      code: 'EMFILE',
    });
    const openSpy = vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(emfile);
    const onSidecarUnreadable = vi.fn();
    const onTransientReadError = vi.fn();
    try {
      await expect(
        service.getSessionRecencyAt(SESSION_ID, 'active', {
          allowSidecarWrite: false,
          onSidecarUnreadable,
          onTransientReadError,
        }),
      ).resolves.toBe(PROMPT);
      expect(onTransientReadError).toHaveBeenCalledOnce();
      expect(onSidecarUnreadable).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('classifies ELOOP as transient error when O_NOFOLLOW is unavailable (atomic replace race)', async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-recency-no-nofollow-'),
    );
    const target = sessionRecencyPath(dir, SESSION_ID);
    const replacement = `${target}.replacement`;
    const NEXT_PROMPT = '2026-01-03T00:00:00.000Z';
    fs.writeFileSync(target, JSON.stringify({ version: 1, recencyAt: PROMPT }));
    fs.writeFileSync(
      replacement,
      JSON.stringify({ version: 1, recencyAt: NEXT_PROMPT }),
    );

    const openFlags: number[] = [];
    let swapBeforeNextOpen: (() => void) | undefined;
    const realO_NOFOLLOW = fs.constants?.O_NOFOLLOW;
    const realO_NONBLOCK = fs.constants?.O_NONBLOCK;

    vi.resetModules();
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      const promises = {
        ...actual.promises,
        open: vi.fn(
          async (
            filePath: fs.PathLike,
            flags?: string | number,
            mode?: fs.Mode,
          ) => {
            if (typeof flags === 'number') openFlags.push(flags);
            const swap = swapBeforeNextOpen;
            swapBeforeNextOpen = undefined;
            swap?.();
            return actual.promises.open(filePath, flags, mode);
          },
        ),
      };
      const modified = {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
        promises,
      };
      return { ...modified, default: modified };
    });

    try {
      const { readSessionRecencyOutcomeAsync: readWithoutNoFollow } =
        await import('./session-recency.js');

      // Positive control: the fallback arm reads a valid regular sidecar cleanly
      // without O_NOFOLLOW (and preserves O_NONBLOCK where available).
      await expect(readWithoutNoFollow(target)).resolves.toEqual({
        kind: 'valid',
        value: PROMPT,
      });
      expect(openFlags).toHaveLength(1);
      if (typeof realO_NOFOLLOW === 'number') {
        expect(openFlags[0]! & realO_NOFOLLOW).toBe(0);
      }
      if (typeof realO_NONBLOCK === 'number') {
        expect(openFlags[0]! & realO_NONBLOCK).toBe(realO_NONBLOCK);
      }

      // Concurrent atomic replace between pre-open lstat and open causes
      // openNoFollow's identity check to throw ELOOP. Without native O_NOFOLLOW
      // this must classify as transient 'error' rather than pinning 'unreadable'.
      swapBeforeNextOpen = () => fs.renameSync(replacement, target);
      await expect(readWithoutNoFollow(target)).resolves.toEqual({
        kind: 'error',
      });

      // Subsequent lookup reads the replacement sidecar cleanly.
      await expect(readWithoutNoFollow(target)).resolves.toEqual({
        kind: 'valid',
        value: NEXT_PROMPT,
      });
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
