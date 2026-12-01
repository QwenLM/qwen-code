/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  parseMigrationIntent,
  prepareLegacyTranscripts,
  probeFirstRecordCwd,
} from './index.js';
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
    projectCwd = path.join(tmpDir, 'foo-bar');
    fs.mkdirSync(projectCwd, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses CLI migration intents accurately including non-interactive, positional, non-TTY, and title resume (R1-11, R1-12)', () => {
    const id = '11111111-1111-1111-1111-111111111111';
    expect(parseMigrationIntent(['--resume', id])).toEqual({
      kind: 'resume-id',
      sessionId: id,
    });
    expect(parseMigrationIntent([`--resume=${id}`])).toEqual({
      kind: 'resume-id',
      sessionId: id,
    });
    expect(parseMigrationIntent(['--resume', 'My Custom Title'])).toEqual({
      kind: 'resume-title',
      query: 'My Custom Title',
    });
    expect(parseMigrationIntent(['--continue'])).toEqual({ kind: 'continue' });
    expect(parseMigrationIntent(['-p', 'hello'])).toEqual({
      kind: 'skip-noninteractive',
    });
    expect(parseMigrationIntent(['fix the typo'])).toEqual({
      kind: 'skip-noninteractive',
    });
    expect(parseMigrationIntent(['--version'])).toEqual({
      kind: 'skip-noninteractive',
    });
    expect(parseMigrationIntent(['mcp', 'list'])).toEqual({
      kind: 'skip-noninteractive',
    });
    expect(parseMigrationIntent([], { stdinIsTTY: false })).toEqual({
      kind: 'skip-noninteractive',
    });
    expect(
      parseMigrationIntent(['-i', 'hello'], { stdinIsTTY: false }),
    ).toEqual({ kind: 'interactive' });
    expect(parseMigrationIntent([], { stdinIsTTY: true })).toEqual({
      kind: 'interactive',
    });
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
    writeSampleLegacySession(
      src2,
      id2,
      projectCwd,
      'huge',
      new Date('2026-11-29T11:00:00Z'),
      2048,
    );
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
      stdinIsTTY: true,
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
    expect(fs.readFileSync(dst3, 'utf8')).toBe('{"sentinel":true}\n');
    expect(fs.readFileSync(src1, 'utf8')).toBe(src1Original);

    // Explicit --resume <id2> bypasses auto limit and prints notice
    const notices: string[] = [];
    const resumeSummary = prepareLegacyTranscripts({
      argv: ['--resume', id2],
      cwd: projectCwd,
      env,
      stdinIsTTY: true,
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

  it('filters out colliding sibling cwd even when first record exceeds 8 KiB, and filters before syncLimit (R1-9, R1-17, R1-20)', () => {
    const siblingCwd = path.join(tmpDir, 'foo_bar');
    fs.mkdirSync(siblingCwd, { recursive: true });
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);

    // 3 newer foreign sessions (including one with >12 KiB first line) + 1 older own session
    const ownId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${ownId}.jsonl`),
      ownId,
      projectCwd,
      'my own session',
      new Date('2026-11-28T10:00:00Z'),
    );
    const bigForeignId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1';
    const bigForeignPath = path.join(
      dirs.legacyChatsDir,
      `${bigForeignId}.jsonl`,
    );
    writeSampleLegacySession(
      bigForeignPath,
      bigForeignId,
      siblingCwd,
      'foreign big',
      new Date('2026-11-29T10:00:00Z'),
      12_000,
    );
    // Verify probeFirstRecordCwd reads past 8 KiB
    expect(probeFirstRecordCwd(bigForeignPath)).toEqual({
      kind: 'cwd',
      cwd: siblingCwd,
    });
    // And returns unreadable when capped smaller than first line
    expect(probeFirstRecordCwd(bigForeignPath, 4096)).toEqual({
      kind: 'unreadable',
    });

    for (let i = 2; i <= 3; i++) {
      const fId = `bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb${i}`;
      writeSampleLegacySession(
        path.join(dirs.legacyChatsDir, `${fId}.jsonl`),
        fId,
        siblingCwd,
        `foreign ${i}`,
        new Date(`2026-11-29T1${i}:00:00Z`),
      );
    }

    // syncLimit = 1: foreign sessions must NOT starve the 1 own session
    const summary = prepareLegacyTranscripts({
      argv: [],
      cwd: projectCwd,
      env: { QWEN_CONFIG_DIR: configHome, QWEN_HOME: configHome },
      stdinIsTTY: true,
      syncLimit: 1,
    });
    expect(summary.migratedCount).toBe(1);
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${ownId}.jsonl`)),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${bigForeignId}.jsonl`)),
    ).toBe(false);
  });

  it('migrates a titled legacy session outside the 20-newest window on --resume <title> (R1-12)', () => {
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);
    const titledId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${titledId}.jsonl`),
      titledId,
      projectCwd,
      'old titled session',
      new Date('2026-11-01T10:00:00Z'),
    );
    fs.writeFileSync(
      path.join(dirs.legacyChatsDir, `${titledId}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'My Custom Title',
        source: 'manual',
      }),
      'utf8',
    );
    // Add 3 newer sessions and set syncLimit=2 to prove title scan is uncapped
    for (let i = 1; i <= 3; i++) {
      const id = `dddddddd-dddd-dddd-dddd-ddddddddddd${i}`;
      writeSampleLegacySession(
        path.join(dirs.legacyChatsDir, `${id}.jsonl`),
        id,
        projectCwd,
        `newer ${i}`,
        new Date(`2026-11-2${i}T10:00:00Z`),
      );
    }

    const summary = prepareLegacyTranscripts({
      argv: ['--resume', 'My Custom Title'],
      cwd: projectCwd,
      env: { QWEN_CONFIG_DIR: configHome, QWEN_HOME: configHome },
      syncLimit: 2,
    });
    expect(summary).toEqual({
      intent: 'resume-title',
      migratedCount: 1,
      skippedCount: 0,
    });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${titledId}.jsonl`)),
    ).toBe(true);
  });

  it('respects --continue mtime guard when Harness already has a newer session (R1-17)', () => {
    const dirs = resolveProjectTranscriptDirs(configHome, projectCwd);
    const legacyId = '66666666-6666-6666-6666-666666666666';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${legacyId}.jsonl`),
      legacyId,
      projectCwd,
      'older legacy',
      new Date('2026-11-28T10:00:00Z'),
    );
    fs.mkdirSync(dirs.harnessProjectDir, { recursive: true });
    const harnessFile = path.join(
      dirs.harnessProjectDir,
      '99999999-9999-9999-9999-999999999999.jsonl',
    );
    fs.writeFileSync(harnessFile, '{"type":"user"}\n', 'utf8');
    const newerTime = new Date('2026-11-30T10:00:00Z');
    fs.utimesSync(harnessFile, newerTime, newerTime);

    const summary = prepareLegacyTranscripts({
      argv: ['--continue'],
      cwd: projectCwd,
      env: { QWEN_CONFIG_DIR: configHome, QWEN_HOME: configHome },
    });
    expect(summary).toEqual({
      intent: 'continue',
      migratedCount: 0,
      skippedCount: 1,
    });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${legacyId}.jsonl`)),
    ).toBe(false);
  });

  it('migrates from QWEN_HOME into separate QWEN_CONFIG_DIR when both are set (R1-10)', () => {
    const legacyHome = path.join(tmpDir, 'legacy-home');
    const harnessHome = path.join(tmpDir, 'harness-home');
    const dirs = resolveProjectTranscriptDirs(
      legacyHome,
      projectCwd,
      process.platform,
      harnessHome,
    );
    const id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    writeSampleLegacySession(
      path.join(dirs.legacyChatsDir, `${id}.jsonl`),
      id,
      projectCwd,
      'cross home',
      new Date('2026-11-29T10:00:00Z'),
    );

    const summary = prepareLegacyTranscripts({
      argv: [],
      cwd: projectCwd,
      env: { QWEN_HOME: legacyHome, QWEN_CONFIG_DIR: harnessHome },
      stdinIsTTY: true,
    });
    expect(summary.migratedCount).toBe(1);
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${id}.jsonl`)),
    ).toBe(true);
  });
});
