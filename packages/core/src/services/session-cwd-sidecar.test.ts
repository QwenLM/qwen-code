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
  copySessionCwdSidecar,
  cwdSidecarMatchesProject,
  MAX_SESSION_CWD_SIDECAR_BYTES,
  moveSessionCwdSidecar,
  readSessionCwdSidecar,
  removeSessionCwdSidecar,
  sessionCwdSidecarPath,
  sessionCwdSidecarPathForTranscript,
  writeSessionCwdSidecar,
} from './session-cwd-sidecar.js';
import { getProjectHash } from '../utils/paths.js';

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

  it('round-trips optional projectRoot, preserves it on copy, and clears it on rewrite', () => {
    const filePath = sessionCwdSidecarPath(dir, sessionId);
    const subCwd = '/workspace/demo/sessions/s1';
    expect(writeSessionCwdSidecar(filePath, subCwd, cwd)).toBe(true);
    expect(readSessionCwdSidecar(filePath)).toEqual({
      version: 1,
      cwd: subCwd,
      projectRoot: cwd,
    });

    // Equal projectRoot is omitted so plain sessions stay compact.
    expect(writeSessionCwdSidecar(filePath, cwd, cwd)).toBe(true);
    expect(readSessionCwdSidecar(filePath)).toEqual({ version: 1, cwd });

    // Malformed projectRoot is rejected fail-closed on write and read.
    expect(writeSessionCwdSidecar(filePath, subCwd, 'relative/root')).toBe(
      false,
    );
    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, cwd: subCwd, projectRoot: 'relative' }),
      'utf8',
    );
    expect(readSessionCwdSidecar(filePath)).toBeUndefined();

    // Copy preserves projectRoot; move with rewriteCwd clears it.
    expect(writeSessionCwdSidecar(filePath, subCwd, cwd)).toBe(true);
    const copyId = '660e8400-e29b-41d4-a716-446655440000';
    expect(copySessionCwdSidecar(dir, sessionId, copyId)).toBe(true);
    expect(readSessionCwdSidecar(sessionCwdSidecarPath(dir, copyId))).toEqual({
      version: 1,
      cwd: subCwd,
      projectRoot: cwd,
    });
    const moved = sessionCwdSidecarPath(dir, 'moved');
    moveSessionCwdSidecar(filePath, moved, '/workspace/other');
    expect(readSessionCwdSidecar(moved)).toEqual({
      version: 1,
      cwd: '/workspace/other',
    });
  });

  it('matches subdirectory and relocated cwd against projectRoot while rejecting other projects', () => {
    const projectRoot = path.join(dir, 'ws');
    const subA = path.join(projectRoot, 'sessions', 'a');
    const subB = path.join(projectRoot, 'sessions', 'b');
    const sibling = path.join(dir, 'ws-other', 'sessions', 'a');
    const projectHash = getProjectHash(projectRoot);

    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: subA, projectRoot },
        subA,
        projectHash,
        getProjectHash,
      ),
    ).toBe(true);
    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: subB, projectRoot },
        subA,
        projectHash,
        getProjectHash,
      ),
    ).toBe(true);
    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: subA, projectRoot },
        sibling,
        projectHash,
        getProjectHash,
      ),
    ).toBe(false);
    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: subA, projectRoot: path.join(dir, 'other') },
        subA,
        projectHash,
        getProjectHash,
      ),
    ).toBe(false);
    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: subA },
        subA,
        projectHash,
        getProjectHash,
      ),
    ).toBe(false);

    // Compact root sidecar (e.g. after `/cd` back to projectRoot) still anchors
    // subdirectory transcripts while rejecting sibling workspaces.
    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: projectRoot },
        subA,
        projectHash,
        getProjectHash,
      ),
    ).toBe(true);
    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: projectRoot },
        sibling,
        projectHash,
        getProjectHash,
      ),
    ).toBe(false);

    // Exact match on sidecar.cwd outside projectRoot is accepted when anchored;
    // relative recordCwd is rejected.
    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: sibling, projectRoot },
        sibling,
        projectHash,
        getProjectHash,
      ),
    ).toBe(true);
    expect(
      cwdSidecarMatchesProject(
        { version: 1, cwd: subB, projectRoot },
        'sessions/a',
        projectHash,
        getProjectHash,
      ),
    ).toBe(false);

    // Symlinked projectRoot resolves via realpathSync so transcripts recorded
    // under the canonical target directory still match.
    const realRoot = path.join(dir, 'real-ws');
    const linkRoot = path.join(dir, 'link-ws');
    mkdirSync(path.join(realRoot, 'sessions', 'a'), { recursive: true });
    symlinkSync(realRoot, linkRoot, 'junction');
    const realSubA = path.join(fs.realpathSync(realRoot), 'sessions', 'a');
    expect(
      cwdSidecarMatchesProject(
        {
          version: 1,
          cwd: path.join(linkRoot, 'sessions', 'b'),
          projectRoot: linkRoot,
        },
        realSubA,
        getProjectHash(linkRoot),
        getProjectHash,
      ),
    ).toBe(true);
    expect(
      cwdSidecarMatchesProject(
        {
          version: 1,
          cwd: path.join(linkRoot, 'sessions', 'b'),
          projectRoot: linkRoot,
        },
        sibling,
        getProjectHash(linkRoot),
        getProjectHash,
      ),
    ).toBe(false);
  });
});
