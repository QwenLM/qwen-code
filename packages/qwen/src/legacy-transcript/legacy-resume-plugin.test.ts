/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandKind, type CommandContext } from '@qwen-code/cli';
import { resolveProjectTranscriptDirs } from './legacy-paths.js';
import { LegacyResumeDialog } from './legacy-resume-dialog.js';
import { LegacyResumeAppPlugin } from './legacy-resume-plugin.js';

vi.mock('./legacy-resume-dialog.js', () => ({
  LegacyResumeDialog: () => null,
}));

describe('LegacyResumeAppPlugin', () => {
  let tmpDir: string;
  let origHome: string | undefined;
  let origConfigDir: string | undefined;
  let origCwd: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-resume-plugin-'));
    origHome = process.env['QWEN_HOME'];
    origConfigDir = process.env['QWEN_CONFIG_DIR'];
    origCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(origCwd);
    if (origHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = origHome;
    if (origConfigDir === undefined) delete process.env['QWEN_CONFIG_DIR'];
    else process.env['QWEN_CONFIG_DIR'] = origConfigDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exposes a BUILT_IN /resume slash command that overrides the host builtin', () => {
    const plugin = new LegacyResumeAppPlugin();
    const commands = plugin.getSlashCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0].name).toBe('resume');
    expect(commands[0].kind).toBe(CommandKind.BUILT_IN);
  });

  it('delegates to native sessionBrowser when there are no legacy sessions', async () => {
    const configHome = path.join(tmpDir, 'cfg');
    const proj = path.join(tmpDir, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    process.env['QWEN_HOME'] = configHome;
    process.env['QWEN_CONFIG_DIR'] = configHome;
    process.chdir(proj);

    const plugin = new LegacyResumeAppPlugin();
    const cmd = plugin.getSlashCommands()[0];
    const setCustomDialog = vi.fn();
    const ctx = {
      services: { agentContext: null },
      ui: { setCustomDialog },
    } as unknown as CommandContext;

    const result = await cmd.action!(ctx, '');
    expect(result).toEqual({
      type: 'dialog',
      dialog: 'sessionBrowser',
      props: {},
    });
    expect(setCustomDialog).not.toHaveBeenCalled();
  });

  it('opens custom dialog when legacy sessions exist and converts on /resume <id>', async () => {
    const configHome = path.join(tmpDir, 'cfg');
    const proj = path.join(tmpDir, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    const realProj = fs.realpathSync(proj);
    process.env['QWEN_HOME'] = configHome;
    process.env['QWEN_CONFIG_DIR'] = configHome;
    process.chdir(realProj);

    const dirs = resolveProjectTranscriptDirs(configHome, realProj);
    const sid = '11111111-1111-1111-1111-111111111111';
    fs.mkdirSync(dirs.legacyChatsDir, { recursive: true });
    fs.writeFileSync(
      path.join(dirs.legacyChatsDir, `${sid}.jsonl`),
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: sid,
        cwd: realProj,
        timestamp: '2026-11-30T10:00:00Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'legacy prompt' }] },
      }) + '\n',
      'utf8',
    );

    const plugin = new LegacyResumeAppPlugin();
    const cmd = plugin.getSlashCommands()[0];
    const setCustomDialog = vi.fn();
    const ctx = {
      services: { agentContext: null },
      ui: { setCustomDialog },
    } as unknown as CommandContext;

    // 1. `/resume` (no args) opens custom dialog WITHOUT converting the legacy file yet
    const openResult = await cmd.action!(ctx, '');
    expect(openResult).toBeUndefined();
    expect(setCustomDialog).toHaveBeenCalledTimes(1);
    expect(setCustomDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        type: LegacyResumeDialog,
        props: expect.objectContaining({
          cwd: realProj,
          items: expect.arrayContaining([
            expect.objectContaining({ sessionId: sid, source: 'legacy' }),
          ]),
        }),
      }),
    );
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${sid}.jsonl`)),
    ).toBe(false);

    // 2. `/resume <id>` converts ONLY that session on demand and hands off to sessionBrowser
    const directResult = await cmd.action!(ctx, sid);
    expect(directResult).toEqual({
      type: 'dialog',
      dialog: 'sessionBrowser',
      props: { resumeTarget: sid },
    });
    expect(
      fs.existsSync(path.join(dirs.harnessProjectDir, `${sid}.jsonl`)),
    ).toBe(true);
  }, 15_000);
});
