/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeProgramResumeMac,
  formatClearProgramResume,
  formatProgramResume,
  PROGRAM_RESUME_MAX_ARGV,
  PROGRAM_RESUME_MAX_ARGV_BYTES,
  PROGRAM_RESUME_MAX_CWD_BYTES,
} from './programResume.js';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

describe('formatProgramResume', () => {
  it('encodes pid, time, base64 argv, and sha256 mac with ST terminator', () => {
    const token = 'secret-token-123';
    const seq = formatProgramResume({
      argv: ['qodercli', '--resume', 'abc123'],
      token,
      pid: 4242,
      time: 1795543200,
    });

    const expectedBody = `pid=4242:time=1795543200:argv=${b64('qodercli')},${b64('--resume')},${b64('abc123')}`;
    const expectedMac = sha256(`${expectedBody}:${token}`);

    expect(seq).toBe(`\x1b]7577;${expectedBody}:mac=${expectedMac}\x1b\\`);
    expect(expectedMac).toMatch(/^[0-9a-f]{64}$/);
  });

  it('includes base64-encoded cwd when provided and signs it in the mac', () => {
    const token = 'tok-xyz';
    const cwd = '/Users/alice/项目 dir/repo:1';
    const seq = formatProgramResume({
      argv: ['qodercli', '--resume', 'sess-1'],
      cwd,
      token,
      pid: 100,
      time: 1700000000,
    });

    const expectedBody =
      `pid=100:time=1700000000:argv=${b64('qodercli')},${b64('--resume')},${b64('sess-1')}:cwd=${b64(cwd)}`;
    const expectedMac = computeProgramResumeMac(expectedBody, token);

    expect(seq).toBe(`\x1b]7577;${expectedBody}:mac=${expectedMac}\x1b\\`);
  });

  it('omits cwd containing control characters or exceeding byte cap while keeping the argv report', () => {
    const withControl = formatProgramResume({
      argv: ['qodercli'],
      cwd: '/tmp/bad\x1bpath',
      token: 'tok',
      pid: 1,
      time: 10,
    });
    expect(withControl).toBeDefined();
    expect(withControl).not.toContain(':cwd=');

    const oversizedCwd = '/' + 'a'.repeat(PROGRAM_RESUME_MAX_CWD_BYTES);
    const withOversizedCwd = formatProgramResume({
      argv: ['qodercli'],
      cwd: oversizedCwd,
      token: 'tok',
      pid: 1,
      time: 10,
    });
    expect(withOversizedCwd).toBeDefined();
    expect(withOversizedCwd).not.toContain(':cwd=');
  });

  it('returns undefined for invalid token, empty argv, or control chars in argv', () => {
    expect(formatProgramResume({ argv: ['qodercli'], token: '' })).toBeUndefined();
    expect(formatProgramResume({ argv: [], token: 'tok' })).toBeUndefined();
    expect(formatProgramResume({ argv: [''], token: 'tok' })).toBeUndefined();
    expect(
      formatProgramResume({ argv: ['qodercli', 'bad\narg'], token: 'tok' }),
    ).toBeUndefined();
    expect(
      formatProgramResume({ argv: ['qodercli', 'bad\x1barg'], token: 'tok' }),
    ).toBeUndefined();
  });

  it('enforces protocol argv count and encoded byte limits', () => {
    const tooManyArgs = Array.from(
      { length: PROGRAM_RESUME_MAX_ARGV + 1 },
      (_, i) => `a${i}`,
    );
    expect(
      formatProgramResume({ argv: tooManyArgs, token: 'tok' }),
    ).toBeUndefined();

    const oversizedArg = 'x'.repeat(PROGRAM_RESUME_MAX_ARGV_BYTES);
    expect(
      formatProgramResume({ argv: ['qodercli', oversizedArg], token: 'tok' }),
    ).toBeUndefined();
  });
});

describe('formatClearProgramResume', () => {
  it('encodes clear=1 with pid, time, and sha256 mac', () => {
    const token = 'secret-token-123';
    const seq = formatClearProgramResume({
      token,
      pid: 4242,
      time: 1795543299,
    });

    const expectedBody = 'pid=4242:time=1795543299:clear=1';
    const expectedMac = sha256(`${expectedBody}:${token}`);

    expect(seq).toBe(`\x1b]7577;${expectedBody}:mac=${expectedMac}\x1b\\`);
  });

  it('returns undefined when token is empty', () => {
    expect(formatClearProgramResume({ token: '' })).toBeUndefined();
  });
});
