/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseMigrationIntent, prepareLegacyTranscripts } from './index.js';
import { resolveProjectTranscriptDirs } from './legacy-paths.js';

function writeSampleLegacySession(
  filePath: string,
  sessionId: string,
  cwd: string,
  text: string,
  mtime: Date,
  padBytes = 0,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rec = {
    uuid: `u-${sessionId}`,
    parentUuid: null,
    sessionId,
    cwd,
    timestamp: mtime.toISOString(),
    type: 'user',
    message: {
      role: 'user',
      parts: [{ text: padBytes > 0 ? text + 'x'.repeat(padBytes) : text }],
    },
  };
  fs.writeFileSync(filePath, JSON.stringify(rec) + '\n', 'utf8');
  fs.utimesSync(filePath, mtime, mtime);
}

describe('prepareLegacyTranscripts', () => {
  let tmpDir: string;
  let configHome: string;
  let projectCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-legacy-prep-'));
    configHome = path.join(tmpDir, 'qwen-home');
    projectCwd = path.join(tmpDir, 'workspace-a');
    fs.mkdirSync(projectCwd, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses CLI migration intents accurately', () => {
    const id = '11111111-1111-1111-1111-111111111111';
    expect(parseMigrationIntent(['--resume', id])).toEqual({
      kind: 'resume-id',
      sessionId: id,
    });
    expect(parseMigrationIntent([`--resume=${id}`])).toEqual({
      kind: 'resume-id',
      sessionId: id,
    });
    expect(parseMigrationIntent(['--continue'])).toEqual({ kind: 'continue' });
    expect(parseMigrationIntent(['-p', 'hello'])).toEqual({
      kind: 'skip-noninteractive',
    });
    expect(parseMigrationIntent(['-p', 'hello', '--resume', id])).toEqual({
      kind: 'resume-id',
      sessionId: id,
    });
    expect(parseMigrationIntent([])).toEqual({ kind: 'interactive' });
  });

  it('migrates recent sessions in interactive mode, skips >maxAutoBytes and existing targets, and leaves source untouched', () => {
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);
    const id1 = '11111111-1111-1111-1111-111111111111';
    const id2 = '22222222-2222-2222-2222-222222222222';
    const id3 = '33333333-3333-3333-3333-333333333333';

    const src1 = path.join(dirs.legacyChatsDir, `${id1}.jsonl`);
    const src2 = path.join(dirs.legacyChatsDir, `${id2}.jsonl`);
    const src3 = path.join(dirs.legacyChatsDir, `${id3}.jsonl`);

    writeSampleLegacySession(
      src1,
      id1,
      projectCwd,
      'normal',
      new Date('2026-11-29T10:00:00Z'),
    );
    // Oversized session (> 1KB custom limit for test)
    writeSampleLegacySession(
      src2,
      id2,
      projectCwd,
      'huge',
      new Date('2026-11-29T11:00:00Z'),
      2048,
    );
    // Already exists in harness dir (must not be overwritten)
    writeSampleLegacySession(
      src3,
      id3,
      projectCwd,
      'existing',
      new Date('2026-11-29T12:00:00Z'),
    );
    fs.mkdirSync(dirs.harnessProjectDir, { recursive: true });
    const dst3 = path.join(dirs.harnessProjectDir, `${id3}.jsonl`);
    fs.writeFileSync(dst3, '{"sentinel":true}\n', 'utf8');

    const src1Original = fs.readFileSync(src1, 'utf8');
    const env: NodeJS.ProcessEnv = { QWEN_HOME: configHome };

    const summary = prepareLegacyTranscripts({
      argv: [],
      cwd: projectCwd,
      env,
      maxAutoMigrateBytes: 1024,
    });

    expect(summary).toEqual({
      intent: 'interactive',
      migratedCount: 1,
      skippedCount: 2,
    });
    expect(env['QWEN_CONFIG_DIR']).toBe(path.resolve(configHome));
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id1}.jsonl`)),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id2}.jsonl`)),
    ).toBe(false);
    // Existing target untouched
    expect(fs.readFileSync(dst3, 'utf8')).toBe('{"sentinel":true}\n');
    // Original legacy file untouched
    expect(fs.readFileSync(src1, 'utf8')).toBe(src1Original);

    // Explicit --resume <id2> bypasses 1KB auto limit and prints notice
    const notices: string[] = [];
    const resumeSummary = prepareLegacyTranscripts({
      argv: ['--resume', id2],
      cwd: projectCwd,
      env,
      maxAutoMigrateBytes: 1024,
      stderrWrite: (m) => notices.push(m),
    });
    expect(resumeSummary).toEqual({
      intent: 'resume-id',
      migratedCount: 1,
      skippedCount: 0,
    });
    expect(notices.length).toBe(1);
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id2}.jsonl`)),
    ).toBe(true);
  });

  it('skips migration in non-interactive -p mode', () => {
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);
    const id = '55555555-5555-5555-5555-555555555555';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${id}.jsonl`),
      id,
      projectCwd,
      'hello',
      new Date('2026-11-29T10:00:00Z'),
    );

    const summary = prepareLegacyTranscripts({
      argv: ['-p', 'run script'],
      cwd: projectCwd,
      env: { QWEN_CONFIG_DIR: configHome },
    });
    expect(summary).toEqual({
      intent: 'skip-noninteractive',
      migratedCount: 0,
      skippedCount: 0,
    });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id}.jsonl`)),
    ).toBe(false);
  });

  it('only migrates the newest legacy session on --continue when newer than Harness', () => {
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);
    const olderId = '66666666-6666-6666-6666-666666666666';
    const newerId = '77777777-7777-7777-7777-777777777777';

    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${olderId}.jsonl`),
      olderId,
      projectCwd,
      'older',
      new Date('2026-11-28T10:00:00Z'),
    );
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${newerId}.jsonl`),
      newerId,
      projectCwd,
      'newer',
      new Date('2026-11-30T10:00:00Z'),
    );

    const summary = prepareLegacyTranscripts({
      argv: ['--continue'],
      cwd: projectCwd,
      env: { QWEN_CONFIG_DIR: configHome },
    });
    expect(summary).toEqual({
      intent: 'continue',
      migratedCount: 1,
      skippedCount: 0,
    });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${newerId}.jsonl`)),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${olderId}.jsonl`)),
    ).toBe(false);
  });
});
