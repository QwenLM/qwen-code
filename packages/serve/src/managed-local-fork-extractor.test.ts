/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  extractLocalSessionForkSummary,
  isValidForkSessionId,
  jsonSerializedByteLength,
  ManagedLocalForkError,
  matchManagedTargetWorkspace,
  redactHandoffText,
  truncateToSerializedBudget,
  type ManagedForkWorkspaceOption,
} from './managed-local-fork.js';

function jsonl(records: Array<Record<string, unknown>>): string {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function toolResultLineWithByteLength(byteLength: number): string {
  const empty = `${JSON.stringify({
    type: 'tool_result',
    message: { parts: [{ text: '' }] },
  })}\n`;
  const padding = byteLength - Buffer.byteLength(empty);
  if (padding < 0) throw new Error('toolResultLine byte length too small');
  return `${JSON.stringify({
    type: 'tool_result',
    message: { parts: [{ text: 'S'.repeat(padding) }] },
  })}\n`;
}

describe('managed-local-fork extractor', () => {
  let root: string;
  let chatsDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-fork-extract-'));
    chatsDir = path.join(root, 'chats');
    await mkdir(chatsDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('extracts turns read-only, strips tool outputs/thoughts/binary parts, and leaves source untouched', async () => {
    const sessionId = 'session-basic-001';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const content = jsonl([
      {
        uuid: 'u1',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: 'Refactor Auth Middleware' },
        gitBranch: 'feat/auth-cleanup',
        cwd: '/work/demo-app',
      },
      {
        uuid: 'u2',
        type: 'user',
        message: {
          parts: [
            { text: 'Please inspect the OAuth callback handler.' },
            { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgoAAA==' } },
          ],
        },
      },
      {
        uuid: 'u3',
        type: 'user',
        subtype: 'notification',
        message: { parts: [{ text: 'Internal cron notification noise' }] },
      },
      {
        uuid: 'u4',
        type: 'assistant',
        message: {
          parts: [
            {
              thought: true,
              text: 'Secret chain of thought should be dropped',
            },
            { text: 'I found the callback handler in auth.ts.' },
            {
              functionCall: {
                name: 'read_file',
                args: { path: '/huge/arg/payload'.repeat(50) },
              },
            },
          ],
        },
      },
      {
        uuid: 'u5',
        type: 'tool_result',
        message: {
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { output: 'HUGE_RAW_TOOL_STDOUT_CONTENT_99999' },
              },
            },
          ],
        },
      },
      {
        uuid: 'u6',
        type: 'user',
        message: {
          parts: [{ text: 'Great, now move this work into Managed.' }],
        },
      },
    ]);
    await writeFile(filePath, content, 'utf8');
    const beforeStat = await stat(filePath);
    const beforeHash = createHash('sha256')
      .update(await readFile(filePath))
      .digest('hex');

    const first = await extractLocalSessionForkSummary({ chatsDir, sessionId });
    const second = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
    });

    expect(first).toEqual(second);
    expect(first.suggestedTitle).toBe('Refactor Auth Middleware');
    expect(first.gitBranch).toBe('feat/auth-cleanup');
    expect(first.handoffPrompt).toContain(
      'Please inspect the OAuth callback handler.',
    );
    expect(first.handoffPrompt).toContain(
      'I found the callback handler in auth.ts.',
    );
    expect(first.handoffPrompt).toContain('[Used tools: read_file]');
    expect(first.handoffPrompt).toContain(
      'Great, now move this work into Managed.',
    );
    expect(first.handoffPrompt).not.toContain('Secret chain of thought');
    expect(first.handoffPrompt).not.toContain('HUGE_RAW_TOOL_STDOUT_CONTENT');
    expect(first.handoffPrompt).not.toContain(
      'Internal cron notification noise',
    );
    expect(first.handoffPrompt).not.toContain('iVBORw0KGgoAAA==');
    expect(first.stats.omittedToolResults).toBe(1);
    expect(first.stats.omittedBinaryParts).toBe(1);
    expect(first.stats.includedMessages).toBe(3);

    const afterStat = await stat(filePath);
    const afterHash = createHash('sha256')
      .update(await readFile(filePath))
      .digest('hex');
    expect(afterHash).toBe(beforeHash);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it('redacts credentials with positive [REDACTED] markers and strips ANSI/bidi controls', () => {
    const raw = [
      'Header Authorization: Bearer super-secret-jwt-token-123456',
      'OpenAI key sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'GitHub ghp_0123456789abcdefghijklmnopqrstuvwxyz',
      'AWS AKIAIOSFODNN7EXAMPLE',
      'URL https://alice:hunter2secret@git.example.com/org/repo.git',
      'ENV API_KEY="my-super-secret-value-999"',
      'JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----',
      '\u001b[31mred text\u001b[0m safe \u202ebidi\u2069 text',
    ].join('\n');

    const { text, redactedCount } = redactHandoffText(raw);

    expect(redactedCount).toBeGreaterThanOrEqual(8);
    expect(text).toContain('[REDACTED]');
    expect(text).toContain('https://[REDACTED]@git.example.com/org/repo.git');
    expect(text).toContain('API_KEY=[REDACTED]');
    expect(text).toContain('red text safe bidi text');
    expect(text).not.toContain('super-secret-jwt-token-123456');
    expect(text).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz');
    expect(text).not.toContain('ghp_0123456789');
    expect(text).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(text).not.toContain('hunter2secret');
    expect(text).not.toContain('my-super-secret-value-999');
    expect(text).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw');
    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('\u202e');
  });

  it('bounds redaction time for long scheme-like runs and repeated PEM markers', () => {
    const started = performance.now();
    const longRun = 'a'.repeat(64 * 1024);
    const letters = redactHandoffText(longRun);
    expect(letters.text).toBe(longRun);
    expect(letters.redactedCount).toBe(0);

    const pemNoise = '-----BEGIN PRIVATE KEY-----'.repeat(3000);
    const unclosedPem = redactHandoffText(`${longRun}\n${pemNoise}`);
    expect(unclosedPem.redactedCount).toBe(0);

    const block = `-----BEGIN PRIVATE KEY-----\n${'MIIE'.repeat(500)}\n-----END PRIVATE KEY-----`;
    const redactedPem = redactHandoffText(block);
    expect(redactedPem.redactedCount).toBe(1);
    expect(redactedPem.text).toBe('[REDACTED]');

    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('keeps multi-line prompt structure and counts intact when re-redacting handoff text', () => {
    const raw =
      '### User\nInvestigate with Authorization: Bearer topsecret123456\n\n### Assistant\nChecked stripe-webhook.ts';
    const once = redactHandoffText(raw);
    expect(once.redactedCount).toBe(1);
    expect(once.text).toBe(
      '### User\nInvestigate with Authorization: [REDACTED]\n\n### Assistant\nChecked stripe-webhook.ts',
    );

    const twice = redactHandoffText(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.redactedCount).toBe(0);
  });

  it('redacts credentials embedded in gitBranch across prompt header and extracted metadata', async () => {
    const sessionId = 'session-branch-secret';
    const secretBranch = 'fix/sk-proj-abcdefghijklmnopqrstuvwxyz012345';
    await writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      jsonl([
        {
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 'Branch Secret' },
          gitBranch: secretBranch,
        },
        {
          type: 'user',
          message: { parts: [{ text: 'continue branch work' }] },
        },
      ]),
      'utf8',
    );

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
    });

    expect(result.gitBranch).toBe('fix/[REDACTED]');
    expect(result.handoffPrompt).toContain('Source branch: fix/[REDACTED]');
    expect(result.handoffPrompt).not.toContain(secretBranch);
    expect(result.stats.redactedCount).toBeGreaterThanOrEqual(1);
  });

  it('redacts split-value credentials while preserving benign cross-line prose', () => {
    const secret = 'abcdef1234567890';
    const benign = [
      'The token:\nexpired yesterday but was renewed',
      'The password:\nMinimum length is eight characters',
      'The secret:\nExample values are masked',
      'Here is the cookie:\nchocolate chip recipe',
      'Set the Authorization:\nrequired headers for this request',
      'Set the Authorization: [REDACTED] for this request',
      'The scheme is Bearer\nand that is all',
    ];
    const result = redactHandoffText(
      [
        `PASSWORD:\n${secret}\nnext line`,
        `"client_secret":\n  "${secret}"`,
        `password:\n  ${secret}`,
        `Authorization: Bearer\n  ${secret}`,
        `PASSWORD:\n\n${secret}`,
        `Authorization:\nBearer\n${secret}`,
        `Authorization:\nBasic\n${secret}`,
        `Authorization:\nBearer \n${secret}`,
        `Proxy-Authorization: Bearer\n${secret}`,
        `X-API-Key:\n${secret}`,
        `export PASSWORD=\n${secret}`,
        `- password:\n  ${secret}`,
        `app.password:\n  ${secret}`,
        `app[ "password" ]:\n  ${secret}`,
        `PASSWORD:\n${secret} # prod db`,
        `PASSWORD:\n${secret};`,
        `Authorization: Basic\n${secret} # header`,
        `Authorization:\n${secret} # comment`,
        `"Authorization":\n  "Bearer"\n  "${secret}"`,
        `Authorization:\nBearer # hdr\n${secret}`,
        `Authorization: Bearer # hdr\n${secret}`,
        `## PASSWORD:\n${secret}`,
        `app [ "password" ]:\n  ${secret}`,
        `> password:\n  ${secret}`,
        `* password:\n  ${secret}`,
        `+ password:\n  ${secret}`,
        `1. password:\n  ${secret}`,
        `**PASSWORD**:\n  ${secret}`,
        `_client_secret_:\n  ${secret}`,
        ...benign,
      ].join('\n'),
    );

    expect(result.text).not.toContain(secret);
    expect(result.text).toContain('PASSWORD:\n[REDACTED]\nnext line');
    expect(result.text).toContain('"client_secret":\n  "[REDACTED]"');
    expect(result.text).toContain('password:\n  [REDACTED]');
    expect(result.text).toContain('Authorization: [REDACTED]');
    expect(result.text).toContain('PASSWORD:\n\n[REDACTED]');
    expect(result.text).toContain('Proxy-Authorization: [REDACTED]');
    expect(result.text).toContain('X-API-Key:\n[REDACTED]');
    expect(result.text).toContain('export PASSWORD=\n[REDACTED]');
    expect(result.text).toContain('- password:\n  [REDACTED]');
    expect(result.text).toContain('app.password:\n  [REDACTED]');
    expect(result.text).toContain('app[ "password" ]:\n  [REDACTED]');
    expect(result.text).toContain('PASSWORD:\n[REDACTED] # prod db');
    expect(result.text).toContain('PASSWORD:\n[REDACTED];');
    expect(result.text).toContain('"Authorization": [REDACTED]');
    expect(result.text).toContain('## PASSWORD:\n[REDACTED]');
    expect(result.text).toContain('app [ "password" ]:\n  [REDACTED]');
    expect(result.text).toContain('> password:\n  [REDACTED]');
    expect(result.text).toContain('* password:\n  [REDACTED]');
    expect(result.text).toContain('+ password:\n  [REDACTED]');
    expect(result.text).toContain('1. password:\n  [REDACTED]');
    expect(result.text).toContain('**PASSWORD**:\n  [REDACTED]');
    expect(result.text).toContain('_client_secret_:\n  [REDACTED]');
    for (const prose of benign) {
      expect(result.text).toContain(prose);
    }
    expect(result.redactedCount).toBe(29);

    const secondPass = redactHandoffText(result.text);
    expect(secondPass.text).toBe(result.text);
    expect(secondPass.redactedCount).toBe(0);
  });

  it('redacts quoted inline credential values containing spaces', () => {
    const result = redactHandoffText(
      [
        'PASSWORD="abcdefgh ijklmnop"',
        "PASSWORD='abcdefgh ijklmnop'",
        'password: "abcdefgh ijklmnop"',
        'Authorization: "Bearer abcdefgh ijklmnop"',
        'PASSWORD="abcdefgh ij\'klmnop"',
        "PASSWORD='abcdefgh ij\"klmnop'",
        'PASSWORD=`abcdefgh ijklmnop`',
        'Authorization: "Bearer abcdefgh ij\'klmnop"',
        'password: "abcdefgh ij\'klmnop"',
        'PASSWORD="abcdefgh \\"ijklmnop\\""',
      ].join('\n'),
    );

    expect(result.text).not.toContain('abcdefgh');
    expect(result.text).not.toContain('ijklmnop');
    expect(result.text).not.toContain('klmnop');
    expect(result.redactedCount).toBe(10);

    const secondPass = redactHandoffText(result.text);
    expect(secondPass.text).toBe(result.text);
    expect(secondPass.redactedCount).toBe(0);
  });

  it('redacts passphrase-like quoted credential values and heuristic boundaries', () => {
    const redactedCases = [
      'password: "correct horse"',
      'api_key: "my secret"',
      'password: "alpha bravo"',
      'password: "abcdefgh ijklmno"',
      'PASSWORD="abcdefg hjklmno"',
      'password: "alpha bravo car"',
      'password: "must be"',
      'password: "must be l0ng"',
      'password: "must be very long"',
    ];
    const result = redactHandoffText(redactedCases.join('\n'));

    for (const forbidden of [
      'correct horse',
      'my secret',
      'alpha bravo',
      'abcdefgh',
      'abcdefg',
      'must be',
    ]) {
      expect(result.text).not.toContain(forbidden);
    }
    expect(result.redactedCount).toBe(redactedCases.length);

    const secondPass = redactHandoffText(result.text);
    expect(secondPass.text).toBe(result.text);
    expect(secondPass.redactedCount).toBe(0);
  });

  it('preserves benign quoted prose after credential keys', () => {
    const source = [
      'password: "must be long"',
      "password: 'must be long'",
      'The password: "must be long"',
      'password: "MUST BE LONG"',
      'password: "Should be long"',
      'password: "use a long token"',
    ].join('\n');

    const result = redactHandoffText(source);
    expect(result.text).toBe(source);
    expect(result.redactedCount).toBe(0);
  });

  it('normalizes repeated decoration prefixes in linear time', () => {
    const started = performance.now();
    const result = redactHandoffText(
      `${'* '.repeat(60000)}PASSWORD:\nsecret123456`,
    );

    expect(result.text).not.toContain('secret123456');
    expect(result.redactedCount).toBe(1);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('bounds split-value redaction on hostile whitespace-gap inputs', () => {
    const started = performance.now();
    const newlineGap = `PASSWORD:${'\n '.repeat(40)}x`;
    const authGap = `Authorization:${'\n '.repeat(40)}x`;
    const spaceGap = `PASSWORD:${' '.repeat(20000)}x`;
    const spacedValue = `PASSWORD:${' '.repeat(20000)}\nsecret123456`;

    expect(redactHandoffText(newlineGap).redactedCount).toBe(0);
    expect(redactHandoffText(authGap).redactedCount).toBe(0);
    expect(redactHandoffText(spaceGap).redactedCount).toBe(0);
    const spaced = redactHandoffText(spacedValue);
    expect(spaced.text).toContain('[REDACTED]');
    expect(spaced.redactedCount).toBe(1);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('redacts credential-shaped sourceSessionId values in the handoff header and title fallback', async () => {
    const sessionId = 'sk-proj-abcdefghijklmnopqrstuvwxyz012345';
    await writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      jsonl([
        {
          type: 'tool_result',
          message: { parts: [{ text: 'No user message text here.' }] },
        },
      ]),
      'utf8',
    );

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
    });

    expect(result.handoffPrompt).not.toContain(sessionId);
    expect(result.handoffPrompt).toContain('local session [REDACTED].');
    expect(result.suggestedTitle).toBe('Fork of [REDACTED]');
    expect(result.handoffPrompt).toContain('Source title: Fork of [REDACTED]');
    expect(result.stats.redactedCount).toBe(1);
  });

  it('keeps the redacted marker intact in fallback titles for long credential session ids', async () => {
    const sessionId =
      'aaaaaaaaaaaaaaaaaaaa.sk-proj-abcdefghijklmnopqrstuvwxyz012345';
    await writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      jsonl([
        {
          type: 'tool_result',
          message: { parts: [{ text: 'No user message text here.' }] },
        },
      ]),
      'utf8',
    );

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
    });

    expect(result.suggestedTitle).toBe('Fork of aaaaaaaaaaaaaa[REDACTED]');
    expect(result.handoffPrompt).not.toContain('aaaaaaaaaaaaaaaaaaaa.sk-proj');
  });

  it('keeps serialized output within the 512-byte minimum handoff budget', async () => {
    const sessionId = 'session-min-budget';
    await writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      jsonl([
        {
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 'Min Budget' },
        },
        {
          type: 'user',
          message: { parts: [{ text: 'A'.repeat(4000) }] },
        },
      ]),
      'utf8',
    );

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxBytes: 512,
    });

    expect(result.stats.maxBytes).toBe(512);
    expect(result.stats.truncated).toBe(true);
    expect(result.stats.handoffSerializedBytes).toBeLessThanOrEqual(512);
    expect(jsonSerializedByteLength(result.handoffPrompt)).toBeLessThanOrEqual(
      512,
    );
  });

  it('clamps an oversized handoff header to the 512-byte serialized budget', async () => {
    const sessionId = 'session-long-header';
    await writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      jsonl([
        {
          type: 'user',
          gitBranch: 'b'.repeat(2000),
          message: { parts: [{ text: 'short' }] },
        },
      ]),
      'utf8',
    );

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxBytes: 512,
    });

    expect(result.stats.truncated).toBe(true);
    expect(result.stats.handoffSerializedBytes).toBeLessThanOrEqual(512);
    expect(jsonSerializedByteLength(result.handoffPrompt)).toBeLessThanOrEqual(
      512,
    );
  });

  it('handles oversized multi-MiB JSONL with oversized lines within strict serialized byte budgets', async () => {
    const sessionId = 'session-huge-002';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const fd = fs.openSync(filePath, 'w');
    try {
      fs.writeSync(
        fd,
        `${JSON.stringify({
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 'Massive Multi-MiB Investigation' },
          gitBranch: 'main',
        })}\n`,
      );
      fs.writeSync(
        fd,
        `${JSON.stringify({
          type: 'user',
          message: {
            parts: [{ text: 'Initial objective: migrate payment parser.' }],
          },
        })}\n`,
      );
      // Write ~5.5 MiB of filler tool_result lines to exceed the 2 MiB window.
      const filler = JSON.stringify({
        type: 'tool_result',
        message: { parts: [{ text: 'x'.repeat(30_000) }] },
      });
      for (let i = 0; i < 190; i += 1) {
        fs.writeSync(fd, `${filler}\n`);
      }
      // Write an oversized single line (> 300 KiB) inside the tail window.
      const hugeLine = JSON.stringify({
        type: 'user',
        message: { parts: [{ text: `OVERSIZED_BLOB_${'B'.repeat(320_000)}` }] },
      });
      fs.writeSync(fd, `${hugeLine}\n`);
      // Write recent tail turns including multibyte CJK and emoji.
      for (let i = 1; i <= 6; i += 1) {
        fs.writeSync(
          fd,
          `${JSON.stringify({
            type: i % 2 === 1 ? 'user' : 'assistant',
            message: {
              parts: [
                {
                  text: `近期对话轮次 #${i} 🚀：验证多字节与预算截断，token=ghp_0123456789abcdefghijklmnopqr ${'中文测试内容'.repeat(25)}`,
                },
              ],
            },
          })}\n`,
        );
      }
    } finally {
      fs.closeSync(fd);
    }

    const fileStat = await stat(filePath);
    expect(fileStat.size).toBeGreaterThan(5 * 1024 * 1024);

    const maxBytes = 2048;
    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxBytes,
    });

    expect(result.stats.sourceWindowed).toBe(true);
    expect(result.stats.truncated).toBe(true);
    expect(result.stats.skippedOversizedLines).toBeGreaterThanOrEqual(1);
    expect(result.stats.scannedBytes).toBeLessThan(fileStat.size);
    expect(result.stats.handoffBytes).toBeLessThanOrEqual(maxBytes);
    expect(result.stats.handoffSerializedBytes).toBeLessThanOrEqual(maxBytes);
    expect(jsonSerializedByteLength(result.handoffPrompt)).toBeLessThanOrEqual(
      maxBytes,
    );
    expect(result.suggestedTitle).toBe('Massive Multi-MiB Investigation');
    expect(result.handoffPrompt).toContain('近期对话轮次 #6');
    expect(result.handoffPrompt).toContain('[REDACTED]');
    expect(result.handoffPrompt).not.toContain('ghp_0123456789');
    expect(result.handoffPrompt).not.toContain('OVERSIZED_BLOB_');
    // No broken UTF-16 surrogate pairs left behind.
    expect(hasLoneSurrogate(result.handoffPrompt)).toBe(false);
  });

  it('does not duplicate a recent tail turn as initial goal when head window has no user message', async () => {
    const sessionId = 'session-windowed-no-head-user';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const lines: string[] = [
      `${JSON.stringify({
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: 'Windowed Metadata Test' },
      })}\n${JSON.stringify({
        type: 'tool_result',
        message: { parts: [{ text: 'A'.repeat(40_000) }] },
      })}\n${JSON.stringify({
        type: 'tool_result',
        message: { parts: [{ text: 'B'.repeat(30_000) }] },
      })}\n`,
    ];
    for (const record of [
      {
        type: 'user',
        message: { parts: [{ text: 'Tail-only recent user question' }] },
      },
      {
        type: 'assistant',
        message: { parts: [{ text: 'Tail-only recent assistant answer' }] },
      },
    ]) {
      lines.push(`${JSON.stringify(record)}\n`);
    }
    await writeFile(filePath, lines.join(''), 'utf8');

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxSourceReadBytes: 64 * 1024,
    });

    expect(result.stats.sourceWindowed).toBe(true);
    expect(result.handoffPrompt).toContain('Tail-only recent user question');
    expect(result.handoffPrompt).not.toContain('## Initial Goal');
  });

  it('keeps a complete tail line when the window start coincides with a line boundary', async () => {
    const sessionId = 'session-tail-line-boundary';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const head = [
      `${JSON.stringify({
        type: 'tool_result',
        message: { parts: [{ text: 'A'.repeat(40_000) }] },
      })}\n`,
      `${JSON.stringify({
        type: 'tool_result',
        message: { parts: [{ text: 'B'.repeat(8_000) }] },
      })}\n`,
    ].join('');
    const tailLines = [
      `${JSON.stringify({
        type: 'user',
        message: {
          parts: [{ text: `BOUNDARY_LEAD_USER ${'C'.repeat(5_000)}` }],
        },
      })}\n`,
      `${JSON.stringify({
        type: 'user',
        message: { parts: [{ text: 'SECOND_TAIL_TURN' }] },
      })}\n`,
    ];
    await writeFile(filePath, head + tailLines.join(''), 'utf8');
    const tailBytes = Buffer.byteLength(tailLines.join(''), 'utf8');
    expect(tailBytes).toBeGreaterThanOrEqual(4096);

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxSourceReadBytes: tailBytes,
    });

    expect(result.stats.sourceWindowed).toBe(true);
    expect(result.handoffPrompt).toContain('BOUNDARY_LEAD_USER');
    expect(result.handoffPrompt).toContain('SECOND_TAIL_TURN');
  });

  it('does not double-count stats when head and tail windows overlap', async () => {
    const sessionId = 'session-window-overlap';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const content = [
      `${JSON.stringify({
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: 'Overlap Stats' },
        gitBranch: 'main',
      })}\n`,
      `${JSON.stringify({
        type: 'tool_result',
        message: { parts: [{ text: 'F'.repeat(4_000) }] },
      })}\n`,
      `${JSON.stringify({
        type: 'user',
        message: {
          parts: [
            {
              text: 'Overlap user token=ghp_0123456789abcdefghijklmnopqr',
            },
          ],
        },
      })}\n`,
      '{"type":"user",\n',
    ].join('');
    await writeFile(filePath, content, 'utf8');
    const fileStat = await stat(filePath);
    expect(fileStat.size).toBeGreaterThan(4096);
    expect(fileStat.size).toBeLessThanOrEqual(4096 + 32 * 1024);

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxSourceReadBytes: 4096,
    });

    expect(result.stats.sourceWindowed).toBe(true);
    expect(result.stats.scannedBytes).toBe(fileStat.size);
    expect(result.stats.redactedCount).toBe(1);
    expect(result.stats.skippedMalformedLines).toBe(1);
    expect(result.stats.totalMessages).toBe(1);
    expect(result.handoffPrompt).toContain('Overlap user');
    expect(result.handoffPrompt).toContain('1 secrets redacted');
  });

  it('keeps a user line that straddles the tail seam parsed exactly once', async () => {
    const sessionId = 'session-seam-midline-user';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const titleLine = `${JSON.stringify({
      type: 'system',
      subtype: 'custom_title',
      systemPayload: { title: 'Seam User' },
    })}\n`;
    const previousLine = `${JSON.stringify({
      type: 'user',
      message: {
        parts: [
          {
            text: 'PREVIOUS_CONTENT token=ghp_9876543210zyxwvutsrqponmlkji',
          },
        ],
      },
    })}\n`;
    const prefix =
      titleLine +
      toolResultLineWithByteLength(
        3000 - Buffer.byteLength(titleLine) - Buffer.byteLength(previousLine),
      ) +
      previousLine;
    const userLine = `${JSON.stringify({
      type: 'user',
      message: {
        parts: [
          {
            text: `SEAM_USER token=ghp_0123456789abcdefghijklmnopqr ${'U'.repeat(160)}`,
          },
        ],
      },
    })}\n`;
    const suffix = toolResultLineWithByteLength(4000);
    const prefixBytes = Buffer.byteLength(prefix);
    const totalBytes =
      prefixBytes + Buffer.byteLength(userLine) + Buffer.byteLength(suffix);
    const seam = totalBytes - 4096;
    expect(seam).toBeGreaterThan(prefixBytes);
    expect(seam).toBeLessThan(prefixBytes + Buffer.byteLength(userLine));

    await writeFile(filePath, prefix + userLine + suffix, 'utf8');
    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxSourceReadBytes: 4096,
    });

    expect(result.stats.sourceWindowed).toBe(true);
    expect(result.stats.scannedBytes).toBe(totalBytes);
    expect(result.stats.redactedCount).toBe(2);
    expect(result.stats.totalMessages).toBe(1);
    expect(result.handoffPrompt).toContain('SEAM_USER');
    expect(result.handoffPrompt).toContain('[REDACTED]');
    expect(result.handoffPrompt).not.toContain('ghp_');

    const shortReadResult = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxSourceReadBytes: 4096,
      openFile: async (transcriptPath) => {
        const handle = await open(transcriptPath, 'r');
        return {
          read: (
            buffer: Buffer,
            offset: number,
            length: number,
            position: number | null,
          ) => handle.read(buffer, offset, Math.min(length, 97), position),
          stat: () => handle.stat(),
          close: () => handle.close(),
        } as unknown as Awaited<ReturnType<typeof open>>;
      },
    });
    expect(shortReadResult.stats.scannedBytes).toBe(totalBytes);
    expect(shortReadResult.stats.redactedCount).toBe(2);
    expect(shortReadResult.stats.totalMessages).toBe(1);
    expect(shortReadResult.handoffPrompt).toBe(result.handoffPrompt);
  });

  it('counts malformed and oversized seam lines once when the tail starts mid-line', async () => {
    const malformedLine = `{"type":"user",${'M'.repeat(200)}\n`;
    const malformedSessionId = 'session-seam-malformed';
    const malformedPrefix = toolResultLineWithByteLength(3000);
    const malformedSuffix = toolResultLineWithByteLength(4000);
    const malformedTotal =
      Buffer.byteLength(malformedPrefix) +
      Buffer.byteLength(malformedLine) +
      Buffer.byteLength(malformedSuffix);
    const malformedSeam = malformedTotal - 4096;
    expect(malformedSeam).toBeGreaterThan(3000);
    expect(malformedSeam).toBeLessThan(3000 + Buffer.byteLength(malformedLine));
    await writeFile(
      path.join(chatsDir, `${malformedSessionId}.jsonl`),
      malformedPrefix + malformedLine + malformedSuffix,
      'utf8',
    );
    const malformedResult = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId: malformedSessionId,
      maxSourceReadBytes: 4096,
    });
    expect(malformedResult.stats.scannedBytes).toBe(malformedTotal);
    expect(malformedResult.stats.skippedMalformedLines).toBe(1);

    const oversizedSessionId = 'session-seam-oversized';
    const emptyUser = JSON.stringify({
      type: 'user',
      message: { parts: [{ text: '' }] },
    });
    const oversizedLine = `${JSON.stringify({
      type: 'user',
      message: {
        parts: [
          {
            text: 'O'.repeat(1500 - Buffer.byteLength(emptyUser) - 1),
          },
        ],
      },
    })}\n`;
    expect(Buffer.byteLength(oversizedLine)).toBe(1500);
    const oversizedPrefix = toolResultLineWithByteLength(500).repeat(4);
    const oversizedSuffix = toolResultLineWithByteLength(500).repeat(6);
    const prefixBytes = Buffer.byteLength(oversizedPrefix);
    const oversizedTotal =
      prefixBytes +
      Buffer.byteLength(oversizedLine) +
      Buffer.byteLength(oversizedSuffix);
    const oversizedSeam = oversizedTotal - 4096;
    expect(oversizedSeam).toBeGreaterThan(prefixBytes);
    expect(oversizedSeam).toBeLessThan(
      prefixBytes + Buffer.byteLength(oversizedLine),
    );
    await writeFile(
      path.join(chatsDir, `${oversizedSessionId}.jsonl`),
      oversizedPrefix + oversizedLine + oversizedSuffix,
      'utf8',
    );
    const oversizedResult = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId: oversizedSessionId,
      maxSourceReadBytes: 4096,
      maxLineBytes: 1024,
    });
    expect(oversizedResult.stats.scannedBytes).toBe(oversizedTotal);
    expect(oversizedResult.stats.skippedOversizedLines).toBe(1);
  });

  it('rewinds a single-line transcript seam to offset zero', async () => {
    const sessionId = 'session-seam-single-line';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const content = `${JSON.stringify({
      type: 'user',
      message: { parts: [{ text: `SINGLE_LINE ${'L'.repeat(5000)}` }] },
    })}\n`;
    await writeFile(filePath, content, 'utf8');
    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      maxSourceReadBytes: 4096,
    });
    expect(result.stats.sourceWindowed).toBe(true);
    expect(result.stats.scannedBytes).toBe(Buffer.byteLength(content));
    expect(result.stats.totalMessages).toBe(1);
    expect(result.handoffPrompt).toContain('SINGLE_LINE');
  });

  it('keeps the default 2 MiB budget seam line intact when the tail starts mid-line', async () => {
    const sessionId = 'session-seam-default-budget';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    const titleLine = `${JSON.stringify({
      type: 'system',
      subtype: 'custom_title',
      systemPayload: { title: 'Default Budget Seam' },
    })}\n`;
    const prefix =
      titleLine +
      toolResultLineWithByteLength(3000 - Buffer.byteLength(titleLine));
    const userLine = `${JSON.stringify({
      type: 'user',
      message: {
        parts: [
          {
            text: 'SEAM_DEFAULT token=ghp_0123456789abcdefghijklmnopqr',
          },
        ],
      },
    })}\n`;
    const userBytes = Buffer.byteLength(userLine);
    let suffixBudget = 2 * 1024 * 1024 - Math.floor(userBytes / 2);
    const suffixLines: string[] = [];
    while (suffixBudget > 0) {
      const chunk = Math.min(suffixBudget, 100_000);
      suffixLines.push(toolResultLineWithByteLength(chunk));
      suffixBudget -= chunk;
    }
    const content = prefix + userLine + suffixLines.join('');
    const totalBytes = Buffer.byteLength(content);
    expect(totalBytes).toBeGreaterThan(2 * 1024 * 1024);
    await writeFile(filePath, content, 'utf8');

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
    });

    expect(result.stats.sourceWindowed).toBe(true);
    expect(result.stats.scannedBytes).toBe(totalBytes);
    expect(result.stats.redactedCount).toBe(1);
    expect(result.stats.totalMessages).toBe(1);
    expect(result.handoffPrompt).toContain('SEAM_DEFAULT');
    expect(result.handoffPrompt).toContain('[REDACTED]');
    expect(result.handoffPrompt).not.toContain('ghp_0123456789');
  });

  it('preserves UTF-16 surrogate boundaries when truncating emoji-heavy text', () => {
    const emojis = '🚀🔥✅'.repeat(80);
    const { text, truncated } = truncateToSerializedBudget(emojis, 96);
    expect(truncated).toBe(true);
    expect(jsonSerializedByteLength(text)).toBeLessThanOrEqual(96);
    expect(hasLoneSurrogate(text)).toBe(false);
  });

  it('does not split surrogate pairs when truncating suggestedTitle', async () => {
    const sessionId = 'session-title-surrogate';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    await writeFile(
      filePath,
      jsonl([
        {
          type: 'user',
          message: {
            parts: [{ text: `${'a'.repeat(68)}🚀tail-of-long-title` }],
          },
        },
      ]),
      'utf8',
    );

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
    });

    expect(result.suggestedTitle.endsWith('...')).toBe(true);
    expect(hasLoneSurrogate(result.suggestedTitle)).toBe(false);
  });

  it('refuses symlinked transcript files, symlinked chats dirs, and directories via O_NOFOLLOW', async () => {
    const secretFile = path.join(root, 'outside-secret.jsonl');
    await writeFile(
      secretFile,
      jsonl([{ type: 'user', message: { parts: [{ text: 'outside' }] } }]),
      'utf8',
    );
    const symlinkPath = path.join(chatsDir, 'symlink-session.jsonl');
    await symlink(secretFile, symlinkPath);

    await expect(
      extractLocalSessionForkSummary({
        chatsDir,
        sessionId: 'symlink-session',
      }),
    ).rejects.toMatchObject({
      code: 'invalid_source_session',
      status: 400,
    });

    const dirSession = path.join(chatsDir, 'dir-session.jsonl');
    await mkdir(dirSession);
    await expect(
      extractLocalSessionForkSummary({
        chatsDir,
        sessionId: 'dir-session',
      }),
    ).rejects.toMatchObject({
      code: 'invalid_source_session',
      status: 400,
    });

    const symlinkChatsDir = path.join(root, 'chats-link');
    await symlink(chatsDir, symlinkChatsDir);
    const realFile = path.join(chatsDir, 'real-session.jsonl');
    await writeFile(
      realFile,
      jsonl([{ type: 'user', message: { parts: [{ text: 'ok' }] } }]),
      'utf8',
    );
    await expect(
      extractLocalSessionForkSummary({
        chatsDir: symlinkChatsDir,
        sessionId: 'real-session',
      }),
    ).rejects.toMatchObject({
      code: 'invalid_source_session',
      status: 400,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'refuses both writerless and writer-fed FIFOs without hanging',
    async () => {
      const fifoPath = path.join(chatsDir, 'fifo-session.jsonl');
      execFileSync('mkfifo', [fifoPath]);

      // Writerless FIFO exercises non-blocking open.
      await expect(
        extractLocalSessionForkSummary({
          chatsDir,
          sessionId: 'fifo-session',
        }),
      ).rejects.toMatchObject({
        code: 'invalid_source_session',
        status: 400,
      });

      // Writer-fed FIFO opens cleanly with O_NONBLOCK and must be rejected by
      // the fstat().isFile() regular-file check.
      const writer = await open(
        fifoPath,
        fs.constants.O_RDWR | fs.constants.O_NONBLOCK,
      );
      try {
        await expect(
          extractLocalSessionForkSummary({
            chatsDir,
            sessionId: 'fifo-session',
          }),
        ).rejects.toMatchObject({
          code: 'invalid_source_session',
          status: 400,
        });
      } finally {
        await writer.close().catch(() => {});
      }
    },
  );

  it('rejects traversal session IDs before touching the filesystem', async () => {
    expect(isValidForkSessionId('a..b')).toBe(false);
    for (const badId of ['../escape', 'a/b', 'a\\b', '', 'bad\u0000id']) {
      await expect(
        extractLocalSessionForkSummary({ chatsDir, sessionId: badId }),
      ).rejects.toBeInstanceOf(ManagedLocalForkError);
    }
  });

  it('tolerates best-effort handle.close() rejection after a successful read', async () => {
    const sessionId = 'close-reject-session';
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    await writeFile(
      filePath,
      jsonl([{ type: 'user', message: { parts: [{ text: 'Keep working' }] } }]),
      'utf8',
    );

    const result = await extractLocalSessionForkSummary({
      chatsDir,
      sessionId,
      openFile: async (targetPath) => {
        const realHandle = await open(targetPath, fs.constants.O_RDONLY);
        return {
          stat: (...args: Parameters<typeof realHandle.stat>) =>
            realHandle.stat(...args),
          read: (...args: Parameters<typeof realHandle.read>) =>
            realHandle.read(...args),
          close: async () => {
            await realHandle.close();
            throw new Error('simulated close EIO');
          },
        } as unknown as Awaited<ReturnType<typeof open>>;
      },
    });

    expect(result.handoffPrompt).toContain('Keep working');
    expect(result.stats.includedMessages).toBe(1);
  });

  describe('matchManagedTargetWorkspace', () => {
    const ws = (
      overrides: Partial<ManagedForkWorkspaceOption> & {
        workspaceId: string;
        displayName: string;
      },
    ): ManagedForkWorkspaceOption => ({
      state: 'active',
      canCreateSession: true,
      defaultCwdRelative: '.',
      canSelectDirectory: true,
      ...overrides,
    });

    it('prefers exact normalized path match over display name and default', () => {
      const result = matchManagedTargetWorkspace(
        '/work/apps/my-repo',
        [
          ws({ workspaceId: 'ws-default', displayName: 'my-repo' }),
          ws({
            workspaceId: 'ws-path',
            displayName: 'different-name',
            localPath: '/work/apps/my-repo/',
          }),
        ],
        'ws-default',
      );
      expect(result).toEqual({
        matchedWorkspaceId: 'ws-path',
        recommendedWorkspaceId: 'ws-path',
        matchReason: 'exact_path',
      });
    });

    it('matches unique display name when host paths are omitted', () => {
      const result = matchManagedTargetWorkspace(
        '/work/apps/qwen-code',
        [
          ws({ workspaceId: 'ws-a', displayName: 'other' }),
          ws({ workspaceId: 'ws-b', displayName: 'Qwen-Code' }),
        ],
        'ws-a',
      );
      expect(result).toEqual({
        matchedWorkspaceId: 'ws-b',
        recommendedWorkspaceId: 'ws-b',
        matchReason: 'display_name',
      });
    });

    it('falls back to defaultWorkspace without claiming a match when names are ambiguous', () => {
      const result = matchManagedTargetWorkspace(
        '/work/apps/shared',
        [
          ws({ workspaceId: 'ws-1', displayName: 'shared' }),
          ws({ workspaceId: 'ws-2', displayName: 'shared' }),
          ws({ workspaceId: 'ws-def', displayName: 'primary' }),
        ],
        'ws-def',
      );
      expect(result).toEqual({
        matchedWorkspaceId: null,
        recommendedWorkspaceId: 'ws-def',
        matchReason: 'default',
      });
    });

    it('returns null recommendation when no creatable active workspace exists', () => {
      const result = matchManagedTargetWorkspace(
        '/work/apps/demo',
        [
          ws({
            workspaceId: 'ws-ro',
            displayName: 'demo',
            canCreateSession: false,
          }),
          ws({
            workspaceId: 'ws-arch',
            displayName: 'demo',
            state: 'archived',
          }),
        ],
        'ws-ro',
      );
      expect(result).toEqual({
        matchedWorkspaceId: null,
        recommendedWorkspaceId: null,
        matchReason: 'none',
      });
    });
  });
});
