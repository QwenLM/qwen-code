/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DwsClient, DwsCommandError, type DwsImMessage } from './dws-client.js';
import {
  DWS_MAX_IM_DELIVERY_CONTENT_CHARS,
  createDwsSendFailure,
  deriveDwsAccountId,
  deriveDwsChunkIdempotencyKey,
  isDefinitiveDwsSendFailure,
  splitDwsImText,
  validateDwsProfile,
} from './dws-protocol.js';
import {
  createManagedDwsDeps,
  createManagedDwsSender,
} from './managed-dws-deps.js';

describe('dws-protocol helpers', () => {
  it('validates profiles and derives control-free accountIds', () => {
    expect(validateDwsProfile(undefined)).toBeUndefined();
    expect(validateDwsProfile(' corp-a ')).toBe('corp-a');
    expect(() => validateDwsProfile('')).toThrow(/exactly one login profile/);
    expect(() => validateDwsProfile('a,b')).toThrow(
      /exactly one login profile/,
    );
    expect(() => validateDwsProfile('a\rb')).toThrow(
      /exactly one login profile/,
    );

    expect(deriveDwsAccountId({ profile: 'corp-auth' }, 'corp-cfg')).toBe(
      'corp-auth',
    );
    expect(deriveDwsAccountId({}, 'corp-cfg')).toBe('corp-cfg');
    expect(deriveDwsAccountId(undefined, undefined)).toBe('default');
    expect(deriveDwsAccountId({ profile: 'bad\n\r\tcorp' }, undefined)).toBe(
      'badcorp',
    );
  });

  it('splits long text without cutting UTF-16 surrogate pairs', () => {
    // 5 ASCII chars + emoji (2 UTF-16 units) with limit 6: must back off before high surrogate.
    const text = `abcde😀fghij`;
    const chunks = splitDwsImText(text, 6);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(6);
      const last = chunk.charCodeAt(chunk.length - 1);
      const first = chunk.charCodeAt(0);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    }
    expect(splitDwsImText('', 10)).toEqual([]);
    expect(splitDwsImText('hello', Number.NaN)).toEqual(['hello']);
  });

  it('prefers newline boundaries only in the second half of a chunk window', () => {
    const limit = 10;
    const minPreferred = Math.floor(limit / 2);
    const cases = [
      {
        name: '0.75·limit newline is preferred',
        newlineAt: 7,
        expectedFirstLen: 8,
        endsWithNewline: true,
      },
      {
        name: 'newline exactly at minPreferred is preferred',
        newlineAt: minPreferred,
        expectedFirstLen: minPreferred + 1,
        endsWithNewline: true,
      },
      {
        name: '0.25·limit newline is not preferred',
        newlineAt: 2,
        expectedFirstLen: limit,
        endsWithNewline: false,
      },
    ];
    for (const c of cases) {
      const text = `${'a'.repeat(c.newlineAt)}\n${'b'.repeat(20)}`;
      const chunks = splitDwsImText(text, limit);
      expect(chunks[0]!.length, c.name).toBe(c.expectedFirstLen);
      expect(chunks[0]!.endsWith('\n'), c.name).toBe(c.endsWithNewline);
      expect(chunks.join(''), c.name).toBe(text);
    }
  });

  it('never classifies DwsCommandError as definitive', () => {
    expect(
      isDefinitiveDwsSendFailure(new DwsCommandError('ENOENT', 'not_sent')),
    ).toBe(false);
    expect(
      isDefinitiveDwsSendFailure(new DwsCommandError('exit 1', 'unknown')),
    ).toBe(false);
    expect(isDefinitiveDwsSendFailure(new Error('429 rate limit'))).toBe(false);
    expect(
      isDefinitiveDwsSendFailure(createDwsSendFailure('transient', false)),
    ).toBe(false);
    expect(
      isDefinitiveDwsSendFailure(createDwsSendFailure('invalid target', true)),
    ).toBe(true);
  });
});

describe('createManagedDwsDeps & createManagedDwsSender against real fake dws subprocess', () => {
  let tmpDir: string;
  let fakeDwsPath: string;
  let logPath: string;
  let failOnCallFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dws-real-cli-'));
    fakeDwsPath = join(tmpDir, 'fake-dws.mjs');
    logPath = join(tmpDir, 'calls.jsonl');
    failOnCallFile = join(tmpDir, 'fail-mode.json');

    const script = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const logPath = ${JSON.stringify(logPath)};
const failFile = ${JSON.stringify(failOnCallFile)};
const args = process.argv.slice(2);
appendFileSync(logPath, JSON.stringify({ args }) + '\\n');

function stripProfile(argv) {
  if (argv[0] === '--profile') return argv.slice(2);
  return argv;
}

const cmd = stripProfile(args);
if (cmd[0] === 'version') {
  process.stdout.write(JSON.stringify({ version: '1.0.57' }));
  process.exit(0);
} else if (cmd[0] === 'profile' && cmd[1] === 'list') {
  process.stdout.write(JSON.stringify([{ profile: 'corp-a', isCurrent: true }]));
  process.exit(0);
} else if (cmd[0] === 'auth' && cmd[1] === 'status') {
  process.stdout.write(JSON.stringify({ authenticated: true, openDingTalkId: 'ding-bot-self' }));
  process.exit(0);
} else if (cmd[0] === 'event' && cmd[1] === 'consume') {
  process.stderr.write('[event] ready\\n');
  process.stdout.write(JSON.stringify({
    type: 'user_im_message_receive_o2o_all',
    event_id: 'evt-real-1',
    message_id: 'msg-real-1',
    conversation_id: 'cid-real-1',
    sender_open_dingtalk_id: 'ding-alice',
    sender_name: 'Alice',
    content: 'hello from real subprocess'
  }) + '\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
} else if (cmd[0] === 'chat' && cmd[1] === 'message' && cmd[2] === 'send') {
  if (existsSync(failFile)) {
    const mode = JSON.parse(readFileSync(failFile, 'utf8'));
    if (mode.kind === 'exit_nonzero') {
      process.stderr.write(mode.stderr || '429 rate limited');
      process.exit(1);
    }
    if (mode.kind === 'success_false') {
      process.stdout.write(JSON.stringify({ success: false, message: 'not authenticated' }));
      process.exit(0);
    }
    if (mode.kind === 'fail_second_send') {
      const lines = readFileSync(logPath, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
      const sends = lines.filter((l) => l.args.includes('send'));
      if (sends.length >= 2) {
        process.stderr.write('transient mid-stream failure');
        process.exit(1);
      }
    }
  }
  process.stdout.write(JSON.stringify({ success: true }));
  process.exit(0);
} else {
  process.stderr.write('unexpected command: ' + args.join(' '));
  process.exit(2);
}
`;
    writeFileSync(fakeDwsPath, script, { mode: 0o755 });
    chmodSync(fakeDwsPath, 0o755);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('spawns fake dws CLI for compatibility, auth, live NDJSON stream, and single/multi-chunk sends with idempotency keys', async () => {
    const deps = createManagedDwsDeps({
      executable: fakeDwsPath,
      profile: 'corp-a',
    });
    const client = deps.createClient({
      executable: fakeDwsPath,
      profile: 'corp-a',
      pollInterval: 2000,
    });

    await client.assertCompatible?.();
    const identity = await client.assertAuthenticated();
    expect(identity).toEqual({
      profile: 'corp-a',
      selfSenderIds: ['ding-bot-self'],
    });

    const received: DwsImMessage[] = [];
    let resolveReceived!: () => void;
    const gotMessage = new Promise<void>((resolve) => {
      resolveReceived = resolve;
    });
    const sub = await client.subscribeToIm(
      { kind: 'direct' },
      (msg) => {
        received.push(msg);
        resolveReceived();
      },
      () => {},
    );
    await gotMessage;
    sub.stop();
    await sub.closed;

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      eventId: 'evt-real-1',
      messageId: 'msg-real-1',
      conversationId: 'cid-real-1',
      senderId: 'ding-alice',
      content: 'hello from real subprocess',
    });

    const target = {
      conversationId: 'cid-real-1',
      senderId: 'ding-alice',
      accountId: 'corp-a',
    };
    await deps.sendMessage(target, 'short reply', 'uuid-single-1');

    // Multi-chunk send crossing DWS_MAX_IM_DELIVERY_CONTENT_CHARS with emoji at boundary
    const longText = `${'a'.repeat(DWS_MAX_IM_DELIVERY_CONTENT_CHARS - 1)}😀${'b'.repeat(200)}`;
    await deps.sendMessage(target, longText, 'uuid-multi-1');

    const calls = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { args: string[] }).args);
    const sendCalls = calls.filter(
      (a) => a.includes('chat') && a.includes('send'),
    );
    expect(sendCalls).toHaveLength(3);

    const uuidOf = (args: string[]) => args[args.indexOf('--uuid') + 1];
    const textOf = (args: string[]) => args[args.indexOf('--text') + 1];

    expect(uuidOf(sendCalls[0]!)).toBe('uuid-single-1');
    expect(textOf(sendCalls[0]!)).toBe('short reply');

    expect(uuidOf(sendCalls[1]!)).toBe(
      deriveDwsChunkIdempotencyKey('uuid-multi-1', 0),
    );
    expect(uuidOf(sendCalls[2]!)).toBe(
      deriveDwsChunkIdempotencyKey('uuid-multi-1', 1),
    );
    expect(uuidOf(sendCalls[1]!)).not.toBe(uuidOf(sendCalls[2]!));
    expect(`${textOf(sendCalls[1]!)}${textOf(sendCalls[2]!)}`).toBe(longText);
  });

  it('keeps ENOENT, non-zero exit, success:false, and chunk > 0 failures non-definitive (unknown) while rejecting blank text definitively', async () => {
    const target = {
      conversationId: 'cid-1',
      senderId: 'ding-alice',
      accountId: 'corp-a',
    };

    // Blank text and invalid target are rejected definitively without spawning
    const sender = createManagedDwsSender(
      new DwsClient({ executable: fakeDwsPath, profile: 'corp-a' }),
    );
    await expect(sender(target, '   \n\t ', 'id-blank')).rejects.toMatchObject({
      definitive: true,
    });
    await expect(
      sender({ ...target, senderId: 'bad\nid' }, 'hello', 'id-bad-target'),
    ).rejects.toMatchObject({ definitive: true });

    // Missing executable -> DwsCommandError('not_sent') -> MUST stay definitive: false
    const missingSender = createManagedDwsSender(
      new DwsClient({
        executable: join(tmpDir, 'does-not-exist-dws'),
        profile: 'corp-a',
      }),
    );
    await expect(
      missingSender(target, 'hello', 'id-enoent'),
    ).rejects.toMatchObject({ definitive: false });

    // Non-zero exit (e.g. 429 / unauthenticated) -> definitive: false
    writeFileSync(failOnCallFile, JSON.stringify({ kind: 'exit_nonzero' }));
    await expect(sender(target, 'hello', 'id-exit1')).rejects.toMatchObject({
      definitive: false,
      message: expect.stringContaining('DWS command failed (1)'),
    });

    // JSON { success: false } -> definitive: false (distinct error message proves branch hit)
    writeFileSync(failOnCallFile, JSON.stringify({ kind: 'success_false' }));
    await expect(sender(target, 'hello', 'id-sfalse')).rejects.toMatchObject({
      definitive: false,
      message: 'DWS request failed.',
    });

    // Multi-chunk failure on chunkIndex > 0 -> downgraded to definitive: false
    rmSync(logPath, { force: true });
    writeFileSync(failOnCallFile, JSON.stringify({ kind: 'fail_second_send' }));
    const longText = `${'x'.repeat(DWS_MAX_IM_DELIVERY_CONTENT_CHARS)}${'y'.repeat(50)}`;
    await expect(sender(target, longText, 'id-chunk1')).rejects.toMatchObject({
      definitive: false,
    });
    const partialCalls = readFileSync(logPath, 'utf8').trim().split('\n');
    expect(partialCalls).toHaveLength(2);

    // Even if an injected client throws definitive:true on chunk > 0, sender downgrades to false
    let callCount = 0;
    const partialDefSender = createManagedDwsSender({
      sendImMessage: async () => {
        callCount += 1;
        if (callCount > 1) {
          throw createDwsSendFailure('late refusal', true);
        }
      },
    });
    await expect(
      partialDefSender(target, longText, 'id-partial-downgrade'),
    ).rejects.toMatchObject({ definitive: false });

    // Pre-aborted signal stops dispatch before chunk 0 with definitive: false
    const preAborted = new AbortController();
    preAborted.abort();
    let preCalls = 0;
    const abortableSender = createManagedDwsSender({
      sendImMessage: async () => {
        preCalls += 1;
      },
    });
    await expect(
      abortableSender(target, 'hello', 'id-pre-abort', preAborted.signal),
    ).rejects.toMatchObject({ definitive: false });
    expect(preCalls).toBe(0);

    // Mid-send abort after chunk 0 stops chunks 1 and 2 and returns definitive: false
    const midAbort = new AbortController();
    const sentLengths: number[] = [];
    const midSender = createManagedDwsSender({
      sendImMessage: async (_t, content) => {
        sentLengths.push(content.length);
        if (sentLengths.length === 1) midAbort.abort();
      },
    });
    await expect(
      midSender(target, 'x'.repeat(24_010), 'id-mid-abort', midAbort.signal),
    ).rejects.toMatchObject({ definitive: false });
    expect(sentLengths).toEqual([12_000]);
  });
});
