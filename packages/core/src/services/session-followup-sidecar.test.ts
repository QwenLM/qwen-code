/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_FOLLOWUP_SUGGESTION_TEXT_LENGTH,
  MAX_SESSION_FOLLOWUP_SIDECAR_BYTES,
  moveSessionFollowupSidecar,
  parseSessionFollowupSidecar,
  readSessionFollowupSidecar,
  removeSessionFollowupSidecar,
  sessionFollowupSidecarPath,
  sessionFollowupSidecarPathForTranscript,
  writeSessionFollowupSidecar,
} from './session-followup-sidecar.js';

describe('session-followup-sidecar', () => {
  const dirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-followup-sidecar-'),
    );
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('derives sidecar paths beside the transcript', () => {
    expect(sessionFollowupSidecarPath('/chats', 's1')).toBe(
      path.join('/chats', 's1.followup.json'),
    );
    expect(sessionFollowupSidecarPathForTranscript('/chats/s1.jsonl')).toBe(
      '/chats/s1.followup.json',
    );
  });

  it('round-trips single ghost text and multi-chip suggestions atomically', () => {
    const dir = makeDir();
    const file = sessionFollowupSidecarPath(dir, 'sess-1');

    expect(
      writeSessionFollowupSidecar(file, {
        sessionId: 'sess-1',
        promptId: 'sess-1########2',
        daemonPromptId: 'dp-2',
        suggestion: 'Run the unit tests',
        suggestions: [],
        updatedAt: 1700000000000,
      }),
    ).toBe(true);
    expect(readSessionFollowupSidecar(file)).toEqual({
      version: 1,
      sessionId: 'sess-1',
      promptId: 'sess-1########2',
      daemonPromptId: 'dp-2',
      suggestion: 'Run the unit tests',
      suggestions: [],
      updatedAt: 1700000000000,
    });

    expect(
      writeSessionFollowupSidecar(file, {
        sessionId: 'sess-1',
        promptId: 'sess-1########3',
        daemonPromptId: 'dp-3',
        suggestion: '',
        suggestions: ['Add tests', 'Open PR'],
        updatedAt: 1700000005000,
      }),
    ).toBe(true);
    expect(readSessionFollowupSidecar(file)).toEqual({
      version: 1,
      sessionId: 'sess-1',
      promptId: 'sess-1########3',
      daemonPromptId: 'dp-3',
      suggestion: '',
      suggestions: ['Add tests', 'Open PR'],
      updatedAt: 1700000005000,
    });
  });

  it('rejects malformed, empty, oversized, or symlink sidecars', () => {
    const dir = makeDir();
    const file = sessionFollowupSidecarPath(dir, 'bad');

    expect(
      parseSessionFollowupSidecar({
        version: 2,
        sessionId: 's',
        promptId: 'p',
        suggestion: 'hi',
        suggestions: [],
        updatedAt: 1,
      }),
    ).toBeUndefined();
    expect(
      parseSessionFollowupSidecar({
        version: 1,
        sessionId: 's',
        promptId: 'p',
        suggestion: '',
        suggestions: [],
        updatedAt: 1,
      }),
    ).toBeUndefined();
    expect(
      parseSessionFollowupSidecar({
        version: 1,
        sessionId: 's',
        promptId: 'p',
        suggestion: '',
        suggestions: ['a', 'b', 'c', 'd'],
        updatedAt: 1,
      }),
    ).toBeUndefined();
    expect(
      parseSessionFollowupSidecar({
        version: 1,
        sessionId: 's',
        promptId: 'p',
        suggestion: 'x'.repeat(MAX_FOLLOWUP_SUGGESTION_TEXT_LENGTH + 1),
        suggestions: [],
        updatedAt: 1,
      }),
    ).toBeUndefined();

    fs.writeFileSync(file, '{not-json');
    expect(readSessionFollowupSidecar(file)).toBeUndefined();

    const oversizedValid = JSON.stringify({
      version: 1,
      sessionId: 's',
      promptId: 'p',
      suggestion: 'ok',
      suggestions: [],
      updatedAt: 1,
    });
    fs.writeFileSync(
      file,
      `${oversizedValid.slice(0, -1)}${' '.repeat(MAX_SESSION_FOLLOWUP_SIDECAR_BYTES)}}`,
    );
    expect(
      parseSessionFollowupSidecar(JSON.parse(fs.readFileSync(file, 'utf8'))),
    ).toBeDefined();
    expect(readSessionFollowupSidecar(file)).toBeUndefined();

    const target = path.join(dir, 'target.json');
    const link = path.join(dir, 'link.followup.json');
    writeSessionFollowupSidecar(target, {
      sessionId: 's',
      promptId: 'p',
      suggestion: 'ok',
      suggestions: [],
      updatedAt: 1,
    });
    fs.symlinkSync(target, link);
    expect(readSessionFollowupSidecar(link)).toBeUndefined();
  });

  it('refuses to write a payload the bounded reader would reject', () => {
    const dir = makeDir();
    const file = sessionFollowupSidecarPath(dir, 's1');
    const cjk = '测'.repeat(MAX_FOLLOWUP_SUGGESTION_TEXT_LENGTH);

    expect(
      writeSessionFollowupSidecar(file, {
        sessionId: 's1',
        promptId: 's1########1',
        suggestion: '',
        suggestions: [cjk, cjk],
        updatedAt: 1,
      }),
    ).toBe(false);
    expect(fs.existsSync(file)).toBe(false);

    expect(
      writeSessionFollowupSidecar(file, {
        sessionId: 's1',
        promptId: 's1########1',
        suggestion: '',
        suggestions: [cjk],
        updatedAt: 1,
      }),
    ).toBe(true);
    expect(fs.statSync(file).size).toBeLessThanOrEqual(
      MAX_SESSION_FOLLOWUP_SIDECAR_BYTES,
    );
    expect(readSessionFollowupSidecar(file)?.suggestions).toEqual([cjk]);
  });

  it('removes and moves sidecars cleanly', () => {
    const dir = makeDir();
    const from = sessionFollowupSidecarPath(dir, 's1');
    const to = path.join(dir, 'archived', 's1.followup.json');

    removeSessionFollowupSidecar(from);
    moveSessionFollowupSidecar(from, to);
    expect(fs.existsSync(to)).toBe(false);

    writeSessionFollowupSidecar(from, {
      sessionId: 's1',
      promptId: 's1########1',
      suggestion: 'Check logs',
      suggestions: [],
      updatedAt: 100,
    });
    moveSessionFollowupSidecar(from, to);
    expect(fs.existsSync(from)).toBe(false);
    expect(readSessionFollowupSidecar(to)?.suggestion).toBe('Check logs');

    removeSessionFollowupSidecar(to);
    expect(fs.existsSync(to)).toBe(false);
  });

  function exdevMoveFixture() {
    const dir = makeDir();
    const from = sessionFollowupSidecarPath(dir, 's1');
    const to = path.join(dir, 'archived', 's1.followup.json');
    writeSessionFollowupSidecar(from, {
      sessionId: 's1',
      promptId: 's1########1',
      suggestion: '',
      suggestions: ['Check logs', 'Open a PR'],
      updatedAt: 100,
    });
    const raw = fs.readFileSync(from, 'utf8');
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
      if (src === from) {
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      }
      realRename(src, dest);
    });
    return { from, to, raw };
  }

  it('copies then unlinks the source when rename crosses devices', () => {
    const { from, to, raw } = exdevMoveFixture();

    moveSessionFollowupSidecar(from, to);

    expect(fs.existsSync(from)).toBe(false);
    expect(fs.readFileSync(to, 'utf8')).toBe(raw);
    expect(fs.statSync(to).mode & 0o777).toBe(0o600);
  });

  it('rolls back the cross-device copy when the source cannot be unlinked', () => {
    const { from, to, raw } = exdevMoveFixture();
    const realUnlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (target === from) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      realUnlink(target);
    });

    expect(() => moveSessionFollowupSidecar(from, to)).toThrow('busy');

    expect(fs.existsSync(to)).toBe(false);
    expect(fs.readFileSync(from, 'utf8')).toBe(raw);
  });
});
