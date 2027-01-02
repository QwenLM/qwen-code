/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
} from './serve-inbox-agent-schema.js';
import {
  readUserInboxAgentSettings,
  replaceUserInboxAgentSettings,
} from './serve-inbox-agent-store.js';

const dirs: string[] = [];

function createTempHome(): { home: string; settingsPath: string } {
  const home = fs.mkdtempSync(join(tmpdir(), 'inbox-agent-store-'));
  dirs.push(home);
  vi.stubEnv('QWEN_HOME', home);
  return { home, settingsPath: join(home, 'settings.json') };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('readUserInboxAgentSettings', () => {
  it('reuses cached parsed settings when file content is unchanged and clones each result', () => {
    const { settingsPath } = createTempHome();
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        serve: {
          inboxAgent: {
            ...DEFAULT_INBOX_AGENT_SETTINGS,
            mode: 'assist',
            modelServiceId: 'model-a',
            workspaceIds: ['ws-a'],
          },
        },
      }),
      { mode: 0o600 },
    );

    const parseSpy = vi.spyOn(inboxAgentSettingsSchema, 'parse');
    const first = readUserInboxAgentSettings();
    const second = readUserInboxAgentSettings();
    const third = readUserInboxAgentSettings();

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(third).toEqual(second);
    expect(third).not.toBe(second);

    first.workspaceIds.push('mutated');
    second.workspaceIds.push('also-mutated');
    expect(readUserInboxAgentSettings().workspaceIds).toEqual(['ws-a']);
    expect(third.workspaceIds).toEqual(['ws-a']);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it('re-parses immediately when content changes even with identical byte length', () => {
    const { settingsPath } = createTempHome();
    const write = (wsId: string) =>
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          serve: {
            inboxAgent: {
              ...DEFAULT_INBOX_AGENT_SETTINGS,
              workspaceIds: [wsId],
            },
          },
        }),
        { mode: 0o600 },
      );

    write('ws-a');
    expect(readUserInboxAgentSettings().workspaceIds).toEqual(['ws-a']);

    write('ws-b');
    expect(readUserInboxAgentSettings().workspaceIds).toEqual(['ws-b']);
  });

  it('invalidates cache on path switch, file deletion, invalid JSON, and symlinks', () => {
    const { home, settingsPath } = createTempHome();
    replaceUserInboxAgentSettings(
      {
        ...DEFAULT_INBOX_AGENT_SETTINGS,
        mode: 'assist',
        modelServiceId: 'model-a',
        workspaceIds: ['ws-a'],
      },
      () => {},
    );
    expect(readUserInboxAgentSettings().workspaceIds).toEqual(['ws-a']);

    const otherHome = fs.mkdtempSync(join(tmpdir(), 'inbox-agent-store-2-'));
    dirs.push(otherHome);
    vi.stubEnv('QWEN_HOME', otherHome);
    expect(readUserInboxAgentSettings()).toEqual(DEFAULT_INBOX_AGENT_SETTINGS);

    vi.stubEnv('QWEN_HOME', home);
    expect(readUserInboxAgentSettings().workspaceIds).toEqual(['ws-a']);

    fs.writeFileSync(settingsPath, '{bad json', { mode: 0o600 });
    expect(() => readUserInboxAgentSettings()).toThrow();

    fs.rmSync(settingsPath);
    expect(readUserInboxAgentSettings()).toEqual(DEFAULT_INBOX_AGENT_SETTINGS);

    const target = join(home, 'target.json');
    fs.writeFileSync(target, '{}', { mode: 0o600 });
    fs.symlinkSync(target, settingsPath);
    expect(() => readUserInboxAgentSettings()).toThrow(
      'Expected a regular settings file',
    );
  });
});
