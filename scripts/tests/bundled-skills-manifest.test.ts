/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Parity tests holding the build-time bundled skills manifest generator in
 * `scripts/copy_bundle_assets.js` in sync with runtime parsing in
 * `packages/core/src/skills/skill-manager.ts` and schema validation in
 * `packages/core/src/skills/bundled-skills-manifest.ts` for every
 * schema-accepted frontmatter value. Hook fields that fall outside the strict
 * manifest schema are intentionally normalized at generation time to the
 * runtime-equivalent shape documented in
 * `docs/design/2026-12-22-bundled-skills-manifest.md`; the normalization
 * fixture below pins that divergence.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUNDLED_SKILL_HOOK_EVENTS,
  BUNDLED_SKILLS_MANIFEST_FILENAME as SCRIPT_MANIFEST_FILENAME,
  BUNDLED_SKILLS_MANIFEST_VERSION as SCRIPT_MANIFEST_VERSION,
  buildBundledSkillsManifest,
  copyBundleAssets,
  writeBundledSkillsManifest,
} from '../copy_bundle_assets.js';
import { copyFiles } from '../copy_files.js';
import { HookEventName } from '../../packages/core/src/hooks/types.js';
import {
  BUNDLED_SKILLS_MANIFEST_FILENAME as RUNTIME_MANIFEST_FILENAME,
  BUNDLED_SKILLS_MANIFEST_VERSION as RUNTIME_MANIFEST_VERSION,
  ensureSkillBodyLoaded,
  materializeBundledSkillFromManifest,
  parseBundledSkillsManifest,
} from '../../packages/core/src/skills/bundled-skills-manifest.js';
import { SkillManager } from '../../packages/core/src/skills/skill-manager.js';
import { buildMcpDependencyWarning } from '../../packages/core/src/tools/skill-utils.js';
import { makeFakeConfig } from '../../packages/core/src/test-utils/config.js';

const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const REAL_BUNDLED_DIR = path.join(
  ROOT_DIR,
  'packages/core/src/skills/bundled',
);

function writeSkill(dir: string, name: string, content: string): void {
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf8');
}

describe('bundled skills manifest generator parity', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-parity-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('keeps manifest constants and supported HookEventName set aligned with core', () => {
    expect(SCRIPT_MANIFEST_VERSION).toBe(RUNTIME_MANIFEST_VERSION);
    expect(SCRIPT_MANIFEST_FILENAME).toBe(RUNTIME_MANIFEST_FILENAME);
    expect([...BUNDLED_SKILL_HOOK_EVENTS].sort()).toEqual(
      Object.values(HookEventName).sort(),
    );
  });

  it('pre-parses every shipped bundled SKILL.md identically to SkillManager', async () => {
    const manifest = buildBundledSkillsManifest(REAL_BUNDLED_DIR);
    expect(manifest.parseErrors).toEqual([]);
    const shipped = fs
      .readdirSync(REAL_BUNDLED_DIR, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          fs.existsSync(path.join(REAL_BUNDLED_DIR, d.name, 'SKILL.md')),
      )
      .map((d) => d.name)
      .sort();
    expect(manifest.skills.map((s) => s.dirName).sort()).toEqual(shipped);

    const validated = parseBundledSkillsManifest(JSON.stringify(manifest));
    expect(validated).not.toBeNull();
    expect(validated!.skills.map((s) => s.dirName).sort()).toEqual(shipped);

    const manager = new SkillManager(
      makeFakeConfig({
        disabledSkillLevels: ['project', 'user', 'extension'],
      }),
    );

    for (const entry of validated!.skills) {
      const filePath = path.join(REAL_BUNDLED_DIR, entry.dirName, 'SKILL.md');
      const expected = manager.parseSkillContent(
        fs.readFileSync(filePath, 'utf8'),
        filePath,
        'bundled',
      );
      const actual = await ensureSkillBodyLoaded(
        materializeBundledSkillFromManifest(entry, REAL_BUNDLED_DIR),
      );
      expect(actual).toEqual(expected);
    }
  });

  it('matches SkillManager across all optional frontmatter fields, line endings, and parse errors', async () => {
    const richFrontmatter = [
      '\uFEFF---',
      'name: rich-skill',
      'description: Full frontmatter coverage',
      'allowedTools:',
      '  - read_file',
      '  - grep_search',
      'mcp:',
      '  - jira',
      '  - "confluence, cloud"',
      'model: fast',
      'argument-hint: "<target>"',
      'when_to_use: Whenever rich features are exercised',
      'disable-model-invocation: true',
      'user-invocable: false',
      'paths:',
      '  - "src/**/*.ts"',
      '  - "scripts/*.js"',
      'priority: 42',
      'hooks:',
      '  PreToolUse:',
      '    - matcher: "read_file"',
      '      hooks:',
      '        - type: command',
      '          command: echo',
      '          args:',
      '            - hi',
      '          async: true',
      '          onFailure: block',
      '          once: true',
      '        - type: command',
      '          command: echo',
      '          args:',
      '            - continue-ok',
      '          onFailure: continue',
      '          shell: bash',
      '          if: "true"',
      '          statusMessage: msg',
      '          enabled: true',
      '        - type: command',
      '          command: echo',
      '          args:',
      '            - sync-block',
      '          onFailure: block',
      '        - type: http',
      '          url: https://example.test/hook',
      '          headers:',
      '            X-Test: "1"',
      '          allowedEnvVars:',
      '            - TOKEN',
      '          onFailure: continue',
      '          timeout: 5000',
      '  UnknownEvent:',
      '    - hooks:',
      '        - type: command',
      '          command: ignored',
      '---',
      '',
      'Rich body content.',
      '',
    ].join('\r\n');

    writeSkill(tempRoot, 'rich-skill', richFrontmatter);
    writeSkill(
      tempRoot,
      'empty-body',
      '---\nname: empty-body\ndescription: Empty body warning\nmodel: inherit\npriority: not-a-number\n---\n',
    );
    writeSkill(
      tempRoot,
      'simple-fallback',
      '---\nname: simple-fallback\ndescription: unquoted: colon: fallback\n---\nBody from fallback.\n',
    );
    writeSkill(tempRoot, 'bad-no-fm', 'No frontmatter here');
    writeSkill(
      tempRoot,
      'bad-name',
      '---\nname: bad <name>\ndescription: x\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-paths',
      '---\nname: bad-paths\ndescription: x\npaths:\n  - "../escape.ts"\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-tools',
      '---\nname: bad-tools\ndescription: x\nallowedTools: read_file\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-blank-desc',
      '---\nname: bad-blank-desc\ndescription: "   "\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'boolean-name',
      '---\nname: false\ndescription: boolean scalar name\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-missing-name',
      '---\ndescription: missing name\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-missing-desc',
      '---\nname: bad-missing-desc\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-model-number',
      '---\nname: bad-model-number\ndescription: x\nmodel: 42\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-paths-scalar',
      '---\nname: bad-paths-scalar\ndescription: x\npaths: read_file\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-paths-absolute',
      '---\nname: bad-paths-absolute\ndescription: x\npaths:\n  - "/etc/passwd"\n---\nbody',
    );
    writeSkill(
      tempRoot,
      'bad-paths-drive',
      `---\nname: bad-paths-drive\ndescription: x\npaths:\n  - 'C:\\repo\\src\\**'\n---\nbody`,
    );
    writeSkill(
      tempRoot,
      'string-bools',
      '---\nname: string-bools\ndescription: String booleans\nuser-invocable: "true"\ndisable-model-invocation: "false"\n---\nbody',
    );

    const manifest = writeBundledSkillsManifest(tempRoot);
    const validated = parseBundledSkillsManifest(
      fs.readFileSync(path.join(tempRoot, SCRIPT_MANIFEST_FILENAME), 'utf8'),
    );
    expect(validated).not.toBeNull();
    expect(
      validated!.skills.find((s) => s.name === 'empty-body')?.warnings,
    ).toEqual(['Skill body is empty']);

    // Compare against a clean copy scanned directly without the manifest.
    const scanDir = path.join(tempRoot, '..', `scan-${Date.now()}`);
    fs.cpSync(tempRoot, scanDir, { recursive: true });
    fs.rmSync(path.join(scanDir, SCRIPT_MANIFEST_FILENAME));

    try {
      const scanManager = new SkillManager(
        makeFakeConfig({
          disabledSkillLevels: ['project', 'user', 'extension'],
        }),
      );
      const scanned = await scanManager.loadSkillsFromDir(scanDir, 'bundled');
      const scannedByName = new Map(scanned.map((s) => [s.name, s]));

      expect(validated!.skills.map((s) => s.name).sort()).toEqual(
        [...scannedByName.keys()].sort(),
      );

      for (const entry of validated!.skills) {
        const materialized = await ensureSkillBodyLoaded(
          materializeBundledSkillFromManifest(entry, scanDir),
        );
        expect(materialized).toEqual(scannedByName.get(entry.name));
      }

      const expectedErrors = [...scanManager.getParseErrors().entries()]
        .map(([absPath, err]) => ({
          relativeFilePath: path.relative(scanDir, absPath).replace(/\\/g, '/'),
          message: err.message,
          code: err.code,
        }))
        .sort((a, b) => a.relativeFilePath.localeCompare(b.relativeFilePath));

      const actualErrors = [...manifest.parseErrors].sort((a, b) =>
        a.relativeFilePath.localeCompare(b.relativeFilePath),
      );
      expect(actualErrors).toEqual(expectedErrors);
      const expectedErrorFiles = [
        'bad-blank-desc/SKILL.md',
        'bad-missing-desc/SKILL.md',
        'bad-missing-name/SKILL.md',
        'bad-model-number/SKILL.md',
        'bad-name/SKILL.md',
        'bad-no-fm/SKILL.md',
        'bad-paths-absolute/SKILL.md',
        'bad-paths-drive/SKILL.md',
        'bad-paths-scalar/SKILL.md',
        'bad-paths/SKILL.md',
        'bad-tools/SKILL.md',
      ].sort();
      expect(actualErrors.map((error) => error.relativeFilePath)).toEqual(
        expectedErrorFiles,
      );
      expect(
        validated!.skills.some((skill) => skill.name === 'string-bools'),
      ).toBe(true);
    } finally {
      fs.rmSync(scanDir, { recursive: true, force: true });
    }
  });

  it('carries every accepted mcp: form into the manifest and the activation warning', async () => {
    // The installed product loads bundled skills from the generated manifest
    // alone, so a dependency the manifest drops is one no activation warns
    // about (#17323).
    writeSkill(
      tempRoot,
      'mcp-list',
      '---\nname: mcp-list\ndescription: List form\nmcp:\n  - jira\n  - "confluence, cloud"\n---\nBody.\n',
    );
    writeSkill(
      tempRoot,
      'mcp-shorthand',
      '---\nname: mcp-shorthand\ndescription: Shorthand form\nmcp: "github, notion"\n---\nBody.\n',
    );
    writeSkill(
      tempRoot,
      'mcp-fallback-flow',
      '---\nname: mcp-fallback-flow\ndescription: unquoted: colon: fallback\nmcp: [jira, confluence]\n---\nBody.\n',
    );
    writeSkill(
      tempRoot,
      'mcp-malformed',
      '---\nname: mcp-malformed\ndescription: Malformed field\nmcp:\n  url: https://example.test\n---\nBody.\n',
    );
    writeSkill(
      tempRoot,
      'mcp-absent',
      '---\nname: mcp-absent\ndescription: No dependency\n---\nBody.\n',
    );

    const manifest = writeBundledSkillsManifest(tempRoot);
    expect(manifest.parseErrors).toEqual([]);
    const validated = parseBundledSkillsManifest(
      fs.readFileSync(path.join(tempRoot, SCRIPT_MANIFEST_FILENAME), 'utf8'),
    );
    expect(validated).not.toBeNull();
    const byName = new Map(validated!.skills.map((s) => [s.name, s]));
    expect([...byName.keys()].sort()).toEqual([
      'mcp-absent',
      'mcp-fallback-flow',
      'mcp-list',
      'mcp-malformed',
      'mcp-shorthand',
    ]);

    const config = makeFakeConfig({
      disabledSkillLevels: ['project', 'user', 'extension'],
    });
    const manager = new SkillManager(config);
    for (const entry of validated!.skills) {
      const filePath = path.join(tempRoot, entry.dirName, 'SKILL.md');
      const scanned = manager.parseSkillContent(
        fs.readFileSync(filePath, 'utf8'),
        filePath,
        'bundled',
      );
      const fromManifest = await ensureSkillBodyLoaded(
        materializeBundledSkillFromManifest(entry, tempRoot),
      );
      expect(fromManifest).toEqual(scanned);
    }
    expect(byName.get('mcp-list')?.mcpServers).toEqual([
      'jira',
      'confluence, cloud',
    ]);
    expect(byName.get('mcp-shorthand')?.mcpServers).toEqual([
      'github',
      'notion',
    ]);
    expect(byName.get('mcp-fallback-flow')?.mcpServers).toEqual([
      'jira',
      'confluence',
    ]);
    expect(byName.get('mcp-malformed')).not.toHaveProperty('mcpServers');
    expect(byName.get('mcp-absent')).not.toHaveProperty('mcpServers');

    // The installed runtime discovers bundled skills from the generated
    // manifest alone. Activation warns about what the discovered skill
    // declares.
    (manager as unknown as { bundledSkillsDir: string }).bundledSkillsDir =
      tempRoot;
    const discovered = new Map(
      (await manager.listSkills({ level: 'bundled', force: true })).map(
        (skill) => [skill.name, skill],
      ),
    );
    expect([...discovered.keys()].sort()).toEqual([...byName.keys()].sort());
    const warningFor = (name: string) =>
      buildMcpDependencyWarning(config, discovered.get(name)!);
    expect(warningFor('mcp-list')).toContain(
      'not configured: jira, confluence, cloud.',
    );
    expect(warningFor('mcp-shorthand')).toContain(
      'not configured: github, notion.',
    );
    expect(warningFor('mcp-fallback-flow')).toContain(
      'not configured: jira, confluence.',
    );
    expect(warningFor('mcp-malformed')).toBe('');
    expect(warningFor('mcp-absent')).toBe('');
  });

  it('normalizes hook fields that fall outside the strict manifest schema', () => {
    writeSkill(
      tempRoot,
      'weird-hooks',
      [
        '---',
        'name: weird-hooks',
        'description: Weird hook values',
        'hooks:',
        '  PreToolUse:',
        '    - matcher: 123',
        '      hooks:',
        '        - type: command',
        '          command: echo dropped',
        '  PostToolUse:',
        '    - hooks:',
        '        - type: command',
        '          command: echo hi',
        '          shell: sh',
        '          timeout: "5s"',
        '          statusMessage: 7',
        '          onFailure: ignore',
        '          if: 42',
        '        - type: command',
        '          command: echo ps',
        '          shell: powershell',
        '        - type: command',
        '          command: echo keep',
        '          onFailure: continue',
        '          async: true',
        '        - type: http',
        '          headers:',
        '            x-test: 1',
        '  Stop:',
        '    - hooks:',
        '        - type: http',
        '          url: https://example.test/hook',
        '          headers:',
        '            x-ok: "1"',
        '            x-bad: 2',
        '          allowedEnvVars:',
        '            - OK',
        '            - 2',
        '          timeout: 42',
        '          onFailure: block',
        '---',
        'Body.',
      ].join('\n'),
    );

    const manifest = buildBundledSkillsManifest(tempRoot);
    expect(manifest.parseErrors).toEqual([]);
    expect(parseBundledSkillsManifest(JSON.stringify(manifest))).not.toBeNull();
    expect(manifest.skills[0]?.hooks).toEqual({
      PostToolUse: [
        {
          hooks: [
            { type: 'command', command: 'echo hi', shell: 'bash' },
            { type: 'command', command: 'echo ps', shell: 'powershell' },
            {
              type: 'command',
              command: 'echo keep',
              onFailure: 'continue',
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: 'http',
              url: 'https://example.test/hook',
              headers: { 'x-ok': '1' },
              allowedEnvVars: ['OK'],
              timeout: 42,
              onFailure: 'block',
            },
          ],
        },
      ],
    });
  });

  it('writes manifests in both copyBundleAssets and copyFiles without touching source trees', () => {
    const fixtureRoot = path.join(tempRoot, 'repo');
    const coreDir = path.join(fixtureRoot, 'packages', 'core');
    const bundledSrc = path.join(coreDir, 'src', 'skills', 'bundled');

    writeSkill(
      bundledSrc,
      'alpha',
      '---\nname: alpha\ndescription: Alpha skill\nallowedTools:\n  - read_file\n---\nAlpha body.\n',
    );
    writeSkill(bundledSrc, 'broken', 'invalid frontmatter');
    writeSkill(
      bundledSrc,
      'browser-use',
      '---\nname: browser-use\ndescription: Retired\n---\nRetired.\n',
    );
    writeSkill(
      bundledSrc,
      'computer-use',
      '---\nname: computer-use\ndescription: Retired\n---\nRetired.\n',
    );
    writeSkill(
      bundledSrc,
      '.backup-123-456',
      '---\nname: backup-skill\ndescription: Backup remnant\n---\nBackup.\n',
    );
    writeSkill(
      bundledSrc,
      '.installing-123-456',
      '---\nname: installing-skill\ndescription: Installing remnant\n---\nInstalling.\n',
    );
    fs.writeFileSync(
      path.join(bundledSrc, 'alpha', 'DESIGN.md'),
      '# Design\n',
      'utf8',
    );

    copyBundleAssets({ root: fixtureRoot });
    copyFiles({ root: coreDir });

    expect(fs.existsSync(path.join(bundledSrc, SCRIPT_MANIFEST_FILENAME))).toBe(
      false,
    );
    expect(
      fs.existsSync(
        path.join(fixtureRoot, 'dist', 'bundled', 'alpha', 'DESIGN.md'),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          coreDir,
          'dist',
          'src',
          'skills',
          'bundled',
          'alpha',
          'DESIGN.md',
        ),
      ),
    ).toBe(false);

    for (const manifestFile of [
      path.join(fixtureRoot, 'dist', 'bundled', SCRIPT_MANIFEST_FILENAME),
      path.join(
        coreDir,
        'dist',
        'src',
        'skills',
        'bundled',
        SCRIPT_MANIFEST_FILENAME,
      ),
    ]) {
      expect(fs.existsSync(manifestFile)).toBe(true);
      const parsed = parseBundledSkillsManifest(
        fs.readFileSync(manifestFile, 'utf8'),
      );
      expect(parsed).not.toBeNull();
      expect(parsed!.skills).toEqual([
        {
          dirName: 'alpha',
          relativeFilePath: 'alpha/SKILL.md',
          name: 'alpha',
          description: 'Alpha skill',
          allowedTools: ['read_file'],
        },
      ]);
      expect(parsed!.parseErrors).toEqual([
        {
          relativeFilePath: 'broken/SKILL.md',
          message:
            'Failed to parse skill file: Invalid format: missing YAML frontmatter',
          code: 'PARSE_ERROR',
        },
      ]);
    }
  });

  it('matches directory discovery for backup remnants and symlinked skill directories', async () => {
    const dir = path.join(tempRoot, 'scan-parity');
    writeSkill(
      dir,
      'alpha',
      '---\nname: alpha\ndescription: Alpha\n---\nAlpha body.\n',
    );
    writeSkill(
      dir,
      '.backup-123-456',
      '---\nname: backup\ndescription: Backup\n---\nBackup.\n',
    );
    writeSkill(
      dir,
      '.installing-123-456',
      '---\nname: installing\ndescription: Installing\n---\nInstalling.\n',
    );
    const externalParent = path.join(tempRoot, 'external');
    writeSkill(
      externalParent,
      'linked-skill',
      '---\nname: linked-skill\ndescription: Linked\n---\nLinked.\n',
    );
    fs.symlinkSync(
      path.join(externalParent, 'linked-skill'),
      path.join(dir, 'linked-skill'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const manifest = buildBundledSkillsManifest(dir);
    expect(manifest.skills.map((s) => s.dirName).sort()).toEqual([
      'alpha',
      'linked-skill',
    ]);

    const manager = new SkillManager(
      makeFakeConfig({
        disabledSkillLevels: ['project', 'user', 'extension'],
      }),
    );
    const scanned = await manager.loadSkillsFromDir(dir, 'bundled');
    expect(scanned.map((s) => s.name).sort()).toEqual([
      'alpha',
      'linked-skill',
    ]);
  });
});
