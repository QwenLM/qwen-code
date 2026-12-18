/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs, {
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SESSION_CWD_SIDECAR_BYTES,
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

  it('rejects a symlink to a valid marker without following it', () => {
    const filePath = sessionCwdSidecarPath(dir, sessionId);
    const linkPath = sessionCwdSidecarPath(dir, 'link');
    writeSessionCwdSidecar(filePath, cwd);
    symlinkSync(filePath, linkPath);
    expect(readSessionCwdSidecar(linkPath)).toBeUndefined();
  });

  it('rejects an oversized marker before parsing it', () => {
    const filePath = sessionCwdSidecarPath(dir, sessionId);
    writeFileSync(
      filePath,
      `${JSON.stringify({ version: 1, cwd })}${' '.repeat(
        MAX_SESSION_CWD_SIDECAR_BYTES,
      )}`,
    );
    expect(readSessionCwdSidecar(filePath)).toBeUndefined();
  });

  it('replaces a planted symlink instead of writing through it', () => {
    const filePath = sessionCwdSidecarPath(dir, sessionId);
    const victim = path.join(dir, 'victim.json');
    writeFileSync(victim, 'victim');
    symlinkSync(victim, filePath);
    expect(writeSessionCwdSidecar(filePath, cwd)).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('victim');
    expect(fs.lstatSync(filePath).isFile()).toBe(true);
    expect(readSessionCwdSidecar(filePath)).toEqual({ version: 1, cwd });
  });

  it('rejects a FIFO with a buffered payload without blocking or parsing it', () => {
    if (process.platform === 'win32') return;
    const fifoPath = path.join(dir, `${sessionId}.cwd.json`);
    execFileSync('mkfifo', [fifoPath]);
    const readerFd = openSync(
      fifoPath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
    );
    try {
      const writerFd = openSync(
        fifoPath,
        fsConstants.O_WRONLY | fsConstants.O_NONBLOCK,
      );
      try {
        writeSync(writerFd, JSON.stringify({ version: 1, cwd }));
      } finally {
        closeSync(writerFd);
      }
      expect(readSessionCwdSidecar(fifoPath)).toBeUndefined();
    } finally {
      closeSync(readerFd);
    }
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
    expect(readSessionCwdSidecar(to)).toEqual({ version: 1, cwd });
    moveSessionCwdSidecar(from, to, '/workspace/rewritten');
    expect(readSessionCwdSidecar(to)).toEqual({
      version: 1,
      cwd: '/workspace/rewritten',
    });
    removeSessionCwdSidecar(to);
    expect(existsSync(to)).toBe(false);
    removeSessionCwdSidecar(to);
  });

  it('copies a regular marker across devices and removes the source', () => {
    const from = sessionCwdSidecarPath(dir, sessionId);
    const to = sessionCwdSidecarPath(path.join(dir, 'archived'), sessionId);
    writeSessionCwdSidecar(from, cwd);
    let attempted = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      attempted = true;
      const error = new Error('cross-device') as NodeJS.ErrnoException;
      error.code = 'EXDEV';
      throw error;
    });
    try {
      moveSessionCwdSidecar(from, to);
    } finally {
      rename.mockRestore();
    }
    expect(attempted).toBe(true);
    expect(existsSync(from)).toBe(false);
    expect(readSessionCwdSidecar(to)).toEqual({ version: 1, cwd });
  });

  it('does not move or copy through a planted symlink even on EXDEV', () => {
    const from = sessionCwdSidecarPath(dir, sessionId);
    const to = sessionCwdSidecarPath(path.join(dir, 'archived'), sessionId);
    const victim = path.join(dir, 'victim.json');
    writeFileSync(victim, 'victim');
    symlinkSync(victim, from);
    let renameCalled = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      renameCalled = true;
      const error = new Error('cross-device') as NodeJS.ErrnoException;
      error.code = 'EXDEV';
      throw error;
    });
    try {
      moveSessionCwdSidecar(from, to);
    } finally {
      rename.mockRestore();
    }
    expect(renameCalled).toBe(false);
    expect(existsSync(to)).toBe(false);
    expect(readFileSync(victim, 'utf8')).toBe('victim');
  });
});
