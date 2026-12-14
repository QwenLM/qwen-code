/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  moveSessionCwdSidecar,
  readSessionCwdSidecar,
  removeSessionCwdSidecar,
  sessionCwdSidecarPath,
  sessionCwdSidecarPathForTranscript,
  writeSessionCwdSidecar,
} from './session-cwd-sidecar.js';

describe('session cwd sidecar', () => {
  let dir: string;
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';
  const cwd = '/workspace/demo';

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'qwen-cwd-sidecar-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips the recorded cwd and derives its path from the transcript', () => {
    const filePath = sessionCwdSidecarPath(dir, sessionId);
    expect(writeSessionCwdSidecar(filePath, `  ${cwd}  `)).toBe(true);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      version: 1,
      cwd,
    });
    expect(readSessionCwdSidecar(filePath)).toEqual({ version: 1, cwd });
    expect(
      sessionCwdSidecarPathForTranscript(path.join(dir, `${sessionId}.jsonl`)),
    ).toBe(filePath);
  });

  it('rejects a relative or empty cwd and a missing or malformed file', () => {
    const filePath = sessionCwdSidecarPath(dir, sessionId);
    expect(writeSessionCwdSidecar(filePath, '   ')).toBe(false);
    expect(writeSessionCwdSidecar(filePath, 'relative/path')).toBe(false);
    expect(readSessionCwdSidecar(filePath)).toBeUndefined();
    expect(
      readSessionCwdSidecar(path.join(dir, 'absent.cwd.json')),
    ).toBeUndefined();
  });

  it('rejects malformed JSON, a wrong version, and a non-absolute cwd', () => {
    const filePath = sessionCwdSidecarPath(dir, sessionId);
    writeFileSync(filePath, '{not json', 'utf8');
    expect(readSessionCwdSidecar(filePath)).toBeUndefined();
    writeFileSync(filePath, JSON.stringify({ version: 2, cwd }), 'utf8');
    expect(readSessionCwdSidecar(filePath)).toBeUndefined();
    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, cwd: 'relative/path' }),
      'utf8',
    );
    expect(readSessionCwdSidecar(filePath)).toBeUndefined();
  });

  it('moves across archive states and removes best-effort', () => {
    const from = sessionCwdSidecarPath(dir, sessionId);
    const archivedDir = path.join(dir, 'archived');
    mkdirSync(archivedDir, { recursive: true });
    const to = sessionCwdSidecarPath(archivedDir, sessionId);
    writeSessionCwdSidecar(from, cwd);
    moveSessionCwdSidecar(from, to);
    expect(existsSync(from)).toBe(false);
    expect(readSessionCwdSidecar(to)).toEqual({ version: 1, cwd });
    moveSessionCwdSidecar(from, to);
    removeSessionCwdSidecar(to);
    expect(existsSync(to)).toBe(false);
    removeSessionCwdSidecar(to);
  });
});
