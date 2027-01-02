/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resetServeFastPathHomeEnvBootstrapForTesting } from '@qwen-code/serve/fast-path-settings.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findBareNarrowedDenyRules,
  findLegacyToolNamesInAgentMarkdown,
} from '../legacy-tool-names.js';
import { assertNoLegacyToolNamesForServe } from './legacy-tool-preflight.js';

describe('legacy agent tool names and bare deny notices', () => {
  let root: string;
  let home: string;
  let workspace: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-preflight-notices-'));
    home = path.join(root, 'home');
    workspace = path.join(root, 'workspace');
    mkdirSync(path.join(home, '.qwen', 'agents'), { recursive: true });
    mkdirSync(path.join(workspace, '.qwen', 'agents'), { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', undefined);
    vi.stubEnv('QWEN_CONFIG_DIR', undefined);
    vi.stubEnv('QWEN_CLI_HOME', undefined);
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', undefined);
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', undefined);
    vi.stubEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', undefined);
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', '');
    resetServeFastPathHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    resetServeFastPathHomeEnvBootstrapForTesting();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('extracts legacy tool names from inline, multiline, and disallowedTools agent frontmatter', () => {
    const md = [
      '---',
      'name: checker',
      'tools: [Read, run_shell_command]',
      'disallowedTools:',
      '  - write_file',
      '  - Edit',
      '---',
      'Check the workspace.',
    ].join('\n');

    expect(findLegacyToolNamesInAgentMarkdown(md)).toEqual([
      'tools: `run_shell_command` is a 0.28 tool name; use `Bash` instead.',
      'disallowedTools: `write_file` is a 0.28 tool name; use `Write` instead.',
    ]);
  });

  it('reads CRLF frontmatter and skips a BOM the 1.x loader also rejects', () => {
    const problem =
      'tools: `read_file` is a 0.28 tool name; use `Read` instead.';
    expect(
      findLegacyToolNamesInAgentMarkdown(
        '---\r\nname: crlf\r\ntools: [read_file]\r\n---\r\nHi\r\n',
      ),
    ).toEqual([problem]);
    expect(
      findLegacyToolNamesInAgentMarkdown(
        '\uFEFF---\nname: bom\ntools: [read_file]\n---\nHi\n',
      ),
    ).toEqual([]);
  });

  it('reads a flow list spread over lines and keeps parenthesized specs intact', () => {
    const problem =
      'tools: `read_file` is a 0.28 tool name; use `Read` instead.';
    expect(
      findLegacyToolNamesInAgentMarkdown(
        '---\nname: flow\ntools: [\n  read_file,\n  Bash(echo read_file, ls)\n]\n---\nHi\n',
      ),
    ).toEqual([problem]);
  });

  it('reports bare Edit/Read deny rules unless broader sibling tools are already denied', () => {
    expect(
      findBareNarrowedDenyRules({ permissions: { deny: ['Edit', 'Read'] } }),
    ).toHaveLength(2);
    expect(
      findBareNarrowedDenyRules({
        permissions: { deny: ['Edit', 'Write', 'Read', 'Grep'] },
      }),
    ).toEqual([]);
    expect(
      findBareNarrowedDenyRules({
        permissions: { deny: ['Edit(src/**)', 'Read(.env)'] },
      }),
    ).toEqual([]);
  });

  it('emits non-fatal startup notices for user/trusted project agents and bare deny rules', async () => {
    writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify({
        permissions: { deny: ['Edit'] },
        security: { folderTrust: { enabled: true } },
      }),
    );
    writeFileSync(
      path.join(home, '.qwen', 'agents', 'user-agent.md'),
      '---\nname: u\ntools: [Read, run_shell_command]\n---\nHi\n',
    );
    writeFileSync(
      path.join(workspace, '.qwen', 'agents', 'proj-agent.md'),
      '---\nname: p\ntools: grep_search\n---\nHi\n',
    );

    // Untrusted workspace skips project agent file.
    const untrustedWarnings: string[] = [];
    await expect(
      assertNoLegacyToolNamesForServe(workspace, {
        writeWarning: (line) => untrustedWarnings.push(line),
      }),
    ).resolves.toBeUndefined();
    expect(untrustedWarnings).toHaveLength(1);
    expect(untrustedWarnings[0]).toContain('bare `Edit`');
    expect(untrustedWarnings[0]).toContain('user-agent.md');
    expect(untrustedWarnings[0]).not.toContain('proj-agent.md');

    // Trusted workspace includes project agent file too.
    writeFileSync(
      path.join(home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
    );
    const trustedWarnings: string[] = [];
    await expect(
      assertNoLegacyToolNamesForServe(workspace, {
        writeWarning: (line) => trustedWarnings.push(line),
      }),
    ).resolves.toBeUndefined();
    expect(trustedWarnings).toHaveLength(1);
    expect(trustedWarnings[0]).toContain('proj-agent.md');
    expect(trustedWarnings[0]).toContain('use `Grep` instead');
  });

  it('warns for nested agent files and ignores entries the loader skips', async () => {
    const agents = path.join(home, '.qwen', 'agents');
    mkdirSync(path.join(agents, 'team'), { recursive: true });
    writeFileSync(
      path.join(agents, 'team', 'inner.md'),
      '---\nname: inner\ntools: [read_file]\n---\nHi\n',
    );
    writeFileSync(
      path.join(agents, '_draft.md'),
      '---\nname: draft\ntools: [grep_search]\n---\nHi\n',
    );
    writeFileSync(
      path.join(agents, 'notes.txt'),
      '---\nname: n\ntools: [grep_search]\n---\nHi\n',
    );

    const warnings: string[] = [];
    await expect(
      assertNoLegacyToolNamesForServe(workspace, {
        writeWarning: (line) => warnings.push(line),
      }),
    ).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(path.join('team', 'inner.md'));
    expect(warnings[0]).toContain('use `Read` instead');
    expect(warnings[0]).not.toContain('_draft.md');
    expect(warnings[0]).not.toContain('notes.txt');
  });

  it.skipIf(process.platform === 'win32')(
    'ignores a symlinked agent file the loader skips',
    async () => {
      const shared = path.join(root, 'shared-agent.md');
      writeFileSync(shared, '---\nname: s\ntools: [read_file]\n---\nHi\n');
      symlinkSync(shared, path.join(home, '.qwen', 'agents', 'linked.md'));

      const warnings: string[] = [];
      await expect(
        assertNoLegacyToolNamesForServe(workspace, {
          writeWarning: (line) => warnings.push(line),
        }),
      ).resolves.toBeUndefined();
      expect(warnings).toHaveLength(0);
    },
  );

  it('warns on unmigrated .toml custom commands in user and trusted project directories (#23243)', async () => {
    const userCommands = path.join(home, '.qwen', 'commands');
    const projectCommands = path.join(workspace, '.qwen', 'commands', 'git');
    mkdirSync(userCommands, { recursive: true });
    mkdirSync(projectCommands, { recursive: true });
    writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    writeFileSync(path.join(userCommands, 'review.toml'), 'prompt = "hi"\n');
    // Coexisting sibling .md means the command is already migrated for 1.x.
    writeFileSync(path.join(userCommands, 'migrated.toml'), 'prompt = "old"\n');
    writeFileSync(path.join(userCommands, 'migrated.md'), 'new prompt\n');
    writeFileSync(path.join(projectCommands, 'commit.toml'), 'prompt = "go"\n');

    const untrustedWarnings: string[] = [];
    await expect(
      assertNoLegacyToolNamesForServe(workspace, {
        writeWarning: (line) => untrustedWarnings.push(line),
      }),
    ).resolves.toBeUndefined();
    expect(untrustedWarnings).toHaveLength(1);
    expect(untrustedWarnings[0]).toContain('review.toml');
    expect(untrustedWarnings[0]).toContain('Markdown `.md`');
    expect(untrustedWarnings[0]).not.toContain('migrated.toml');
    expect(untrustedWarnings[0]).not.toContain('commit.toml');

    writeFileSync(
      path.join(home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
    );
    const trustedWarnings: string[] = [];
    await expect(
      assertNoLegacyToolNamesForServe(workspace, {
        writeWarning: (line) => trustedWarnings.push(line),
      }),
    ).resolves.toBeUndefined();
    expect(trustedWarnings).toHaveLength(1);
    expect(trustedWarnings[0]).toContain('review.toml');
    expect(trustedWarnings[0]).toContain(path.join('git', 'commit.toml'));
    expect(trustedWarnings[0]).not.toContain('migrated.toml');
  });
});
