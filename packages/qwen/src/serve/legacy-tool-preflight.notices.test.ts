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

  it('reads agent frontmatter prefixed by a UTF-8 BOM or written with CRLF', () => {
    const problem =
      'tools: `read_file` is a 0.28 tool name; use `Read` instead.';
    expect(
      findLegacyToolNamesInAgentMarkdown(
        '\uFEFF---\nname: bom\ntools: [read_file]\n---\nHi\n',
      ),
    ).toEqual([problem]);
    expect(
      findLegacyToolNamesInAgentMarkdown(
        '---\r\nname: crlf\r\ntools: [read_file]\r\n---\r\nHi\r\n',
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

  it.skipIf(process.platform === 'win32')(
    'warns for a symlinked agent file and ignores non-markdown entries',
    async () => {
      const shared = path.join(root, 'shared-agent.md');
      writeFileSync(shared, '---\nname: s\ntools: [read_file]\n---\nHi\n');
      symlinkSync(shared, path.join(home, '.qwen', 'agents', 'linked.md'));
      writeFileSync(
        path.join(home, '.qwen', 'agents', 'notes.txt'),
        '---\nname: n\ntools: [grep_search]\n---\nHi\n',
      );

      const warnings: string[] = [];
      await expect(
        assertNoLegacyToolNamesForServe(workspace, {
          writeWarning: (line) => warnings.push(line),
        }),
      ).resolves.toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('linked.md');
      expect(warnings[0]).toContain('use `Read` instead');
      expect(warnings[0]).not.toContain('notes.txt');
    },
  );
});
