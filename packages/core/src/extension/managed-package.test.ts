/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as tar from 'tar';
import {
  compileManagedExtensionPackage,
  prepareManagedExtensionPackage,
  managedPackageRelativePath,
  resolveManagedSubagentApprovalMode,
} from './managed-package.js';
import { findReleaseAsset } from './github.js';

const target = { platform: 'linux', arch: 'x64' } as const;
let temporary: string;
let root: string;
async function file(name: string, content: string): Promise<void> {
  const destination = path.join(root, name);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, content);
}

beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-package-test-'));
  root = path.join(temporary, 'source');
  await fs.mkdir(root);
  await file(
    'qwen-extension.json',
    JSON.stringify({ name: 'fixture', version: '1.0.0' }),
  );
});
afterEach(async () => {
  await fs.rm(temporary, { recursive: true, force: true });
});

describe('Managed raw package compiler', () => {
  it.each([128, 129])(
    'bounds the declared settings catalog at 128 (%s declarations)',
    async (count) => {
      await file(
        'qwen-extension.json',
        JSON.stringify({
          name: 'fixture',
          version: '1.0.0',
          settings: Array.from({ length: count }, (_, index) => ({
            name: `Setting ${index}`,
            envVar: `SETTING_${index}`,
          })),
        }),
      );
      const compiled = compileManagedExtensionPackage(root, {
        target,
        resolveRecipes: false,
      });
      if (count === 128)
        expect((await compiled).contributions.settings).toHaveLength(128);
      else
        await expect(compiled).rejects.toThrow(
          'component catalog limit exceeded',
        );
    },
  );

  it('preserves an architecture-independent publication when compiled on either target architecture', async () => {
    const prepared = await prepareManagedExtensionPackage(
      { type: 'local', source: root },
      {
        target: { platform: 'linux', arch: 'any' },
        destination: path.join(temporary, 'prepared'),
      },
    );
    const extracted = path.join(temporary, 'target');
    await fs.mkdir(extracted);
    await tar.x({ file: prepared.archivePath, cwd: extracted });
    for (const arch of ['x64', 'arm64'] as const) {
      const compiled = await compileManagedExtensionPackage(extracted, {
        target: { platform: 'linux', arch },
        resolveRecipes: false,
      });
      expect(compiled.manifest).toEqual(prepared.manifest);
    }
    await expect(
      compileManagedExtensionPackage(extracted, {
        target: { platform: 'darwin', arch: 'arm64' },
      }),
    ).rejects.toThrow('package target does not match this Runtime');
  });

  it('compiles all seven categories using only target roots and supplied settings', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        mcpServers: {
          echo: {
            command: 'node',
            args: ['${extensionPath}/server.js'],
            env: { TOKEN: '${TOKEN}' },
          },
        },
        hooks: {
          PreToolUse: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node ${CLAUDE_PLUGIN_ROOT}/hook.js',
                },
              ],
            },
          ],
        },
        settings: [{ name: 'Token', envVar: 'TOKEN', sensitive: true }],
      }),
    );
    await file(
      'skills/inspect/SKILL.md',
      '---\nname: inspect\ndescription: inspect assets\ndisable-model-invocation: true\n---\nRead assets/data.txt.',
    );
    await file('skills/inspect/assets/data.txt', 'durable asset');
    await file(
      'commands/review.md',
      '---\ndescription: Review\nargument-hint: <file>\n---\nReview @{README.md} and !{git status}.',
    );
    await file(
      'agents/reviewer.md',
      '---\nname: reviewer\ndescription: Reviews changes\ntools: Read, Glob\nmodel: inherit\n---\nReview precisely.',
    );
    await file('QWEN.md', 'Use the fixed context.');
    const before = { cwd: process.cwd(), token: process.env['TOKEN'] };
    const compiled = await compileManagedExtensionPackage(root, {
      target,
      workspaceDirectory: '/target/workspace',
      environment: { TOKEN: 'explicit-value' },
    });
    expect(compiled.manifest.components).toEqual([
      'skills',
      'commands',
      'agents',
      'context',
      'mcp',
      'hooks',
      'settings',
    ]);
    expect(compiled.contributions.skills[0]).toMatchObject({
      name: 'fixture:inspect',
      assetDirectory: 'skills/inspect',
      model_invocable: false,
      user_invocable: true,
    });
    expect(compiled.contributions.commands[0].prompt).toContain(
      '!{git status}',
    );
    expect(compiled.contributions.mcpServers).toMatchObject({
      echo: {
        args: [path.join(root, 'server.js')],
        env: { TOKEN: 'explicit-value' },
      },
    });
    expect({ cwd: process.cwd(), token: process.env['TOKEN'] }).toEqual(before);
  });

  it.each([
    'hooks: {PreToolUse: []}',
    'model: large',
    'paths: [src/**]',
    'arguments: [target]',
  ])(
    'rejects dynamic Skill declarations before static conversion: %s',
    async (declaration) => {
      await file(
        'skills/unsafe/SKILL.md',
        `---\nname: unsafe\ndescription: fixture\n${declaration}\n---\nBody`,
      );
      await expect(
        compileManagedExtensionPackage(root, { target }),
      ).rejects.toThrow('unsupported');
    },
  );

  it('compiles allowedTools rules, accepts non-portable local rules, and ignores allowed-tools', async () => {
    await file(
      'skills/ops/SKILL.md',
      [
        '---',
        'name: ops',
        'description: run diagnostics',
        'allowedTools:',
        '  - Read',
        '  - Bash(git status)',
        '  - Edit(src/**)',
        '---',
        'Run diagnostics.',
      ].join('\n'),
    );
    await file(
      'skills/legacy/SKILL.md',
      [
        '---',
        'name: legacy',
        'description: legacy frontmatter',
        'allowed-tools: Read',
        '---',
        'Legacy instructions.',
      ].join('\n'),
    );
    const compiled = await compileManagedExtensionPackage(root, { target });
    const byName = new Map(
      compiled.contributions.skills.map((skill) => [skill.name, skill]),
    );
    expect(byName.get('fixture:ops')?.allowedTools).toEqual([
      'Read',
      'Bash(git status)',
      'Edit(src/**)',
    ]);
    expect(byName.get('fixture:legacy')?.allowedTools).toBeUndefined();
  });

  it.each([
    ['non-array', 'allowedTools: Read'],
    ['duplicate rule', 'allowedTools:\n  - Read\n  - Read'],
    ['malformed rule', 'allowedTools:\n  - "Bash(git status"'],
    ['empty specifier', 'allowedTools:\n  - "Read()"'],
    ['whitespace-only specifier', 'allowedTools:\n  - "Read( )"'],
    ['empty shell specifier', 'allowedTools:\n  - "Bash()"'],
    ['whitespace-only shell specifier', 'allowedTools:\n  - "Bash( )"'],
    ['unbalanced close paren', 'allowedTools:\n  - "Bash)"'],
    ['empty rule', 'allowedTools:\n  - ""'],
    ['untrimmed rule', 'allowedTools:\n  - " Read "'],
  ])('rejects invalid Skill allowedTools (%s)', async (_label, declaration) => {
    await file(
      'skills/invalid/SKILL.md',
      `---\nname: invalid\ndescription: fixture\n${declaration}\n---\nBody`,
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('allowedTools');
  });

  it('compiles extension subagent approvalMode and resolves parent/policy caps', async () => {
    await file(
      'agents/sql-reviewer.md',
      [
        '---',
        'name: sql-reviewer',
        'description: Review SQL',
        'approvalMode: default',
        '---',
        'Review the supplied SQL and summarize the findings.',
      ].join('\n'),
    );
    await file(
      'agents/auto-editor.md',
      [
        '---',
        'name: auto-editor',
        'description: Edit SQL',
        'approvalMode: auto-edit',
        '---',
        'Edit SQL.',
      ].join('\n'),
    );
    const compiled = await compileManagedExtensionPackage(root, { target });
    const byName = new Map(
      compiled.contributions.agents.map((agent) => [agent.name, agent]),
    );
    expect(byName.get('fixture:sql-reviewer')?.approvalMode).toBe('default');
    expect(byName.get('fixture:auto-editor')?.approvalMode).toBe('auto-edit');

    expect(
      resolveManagedSubagentApprovalMode('yolo', undefined, 'default'),
    ).toBe('yolo');
    expect(
      resolveManagedSubagentApprovalMode('yolo', 'default', 'default'),
    ).toBe('default');
    expect(
      resolveManagedSubagentApprovalMode('yolo', 'auto-edit', 'default'),
    ).toBe('default');
    expect(
      resolveManagedSubagentApprovalMode('yolo', 'auto-edit', 'auto-edit'),
    ).toBe('auto-edit');
    expect(resolveManagedSubagentApprovalMode('default', 'yolo', 'yolo')).toBe(
      'default',
    );
    expect(resolveManagedSubagentApprovalMode('yolo', 'plan', 'yolo')).toBe(
      'default',
    );
  });

  it('rejects invalid subagent approvalMode values at compile time', async () => {
    await file(
      'agents/bad.md',
      [
        '---',
        'name: bad',
        'description: Bad approval mode',
        'approvalMode: superuser',
        '---',
        'Body',
      ].join('\n'),
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('approvalMode: invalid');
  });

  it('accepts and projects valid subagent maxTurns values', async () => {
    await file(
      'agents/bounded-review.md',
      [
        '---',
        'name: bounded-review',
        'description: Review a workspace using read-only tools.',
        'maxTurns: 2',
        '---',
        'Inspect the requested file and summarize it.',
      ].join('\n'),
    );
    await file(
      'agents/string-bounded.md',
      [
        '---',
        'name: string-bounded',
        'description: Review with string maxTurns.',
        'maxTurns: "64"',
        '---',
        'Inspect and summarize.',
      ].join('\n'),
    );
    await file(
      'agents/unbounded.md',
      [
        '---',
        'name: unbounded',
        'description: Review without maxTurns.',
        'maxTurns: ""',
        '---',
        'Inspect and summarize.',
      ].join('\n'),
    );
    await file(
      'agents/null-bounded.md',
      [
        '---',
        'name: null-bounded',
        'description: Review with a bare maxTurns key.',
        'maxTurns:',
        '---',
        'Inspect and summarize.',
      ].join('\n'),
    );
    const compiled = await compileManagedExtensionPackage(root, { target });
    const byName = new Map(
      compiled.contributions.agents.map((agent) => [agent.name, agent]),
    );
    expect(byName.get('fixture:bounded-review')?.maxTurns).toBe(2);
    expect(byName.get('fixture:string-bounded')?.maxTurns).toBe(64);
    expect(byName.get('fixture:unbounded')).not.toHaveProperty('maxTurns');
    expect(byName.get('fixture:null-bounded')).not.toHaveProperty('maxTurns');
  });

  it.each(['0', '-1', '1.5', 'abc', '"   "', 'true', '9007199254740992'])(
    'rejects invalid subagent maxTurns value %s at compile time',
    async (rawValue) => {
      await file(
        'agents/bad-turns.md',
        [
          '---',
          'name: bad-turns',
          'description: Invalid maxTurns',
          `maxTurns: ${rawValue}`,
          '---',
          'Body',
        ].join('\n'),
      );
      await expect(
        compileManagedExtensionPackage(root, { target }),
      ).rejects.toThrow('agents/bad-turns.md.maxTurns: invalid');
    },
  );

  it('checks unsupported fields in source format before a converter can discard them', async () => {
    await fs.rm(path.join(root, 'qwen-extension.json'));
    await file(
      'gemini-extension.json',
      JSON.stringify({ name: 'source', version: '1', lspServers: { x: {} } }),
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('lspServers');
  });

  it.each([
    ['declared in qwen-extension.json', 'qwen-extension.json', {}],
    ['declared in a Gemini extension', 'gemini-extension.json', {}],
    ['declared in a Claude plugin', '.claude-plugin/plugin.json', {}],
    ['declared in a Qoder plugin', '.qoder-plugin/plugin.json', {}],
    [
      'declared in an Agent plugin',
      'plugin.json',
      { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' },
    ],
  ])(
    'accepts a package with workflows %s and marks them',
    async (_title, manifest, extra) => {
      await fs.rm(path.join(root, 'qwen-extension.json'));
      await file(
        manifest,
        JSON.stringify({
          ...extra,
          name: 'fixture',
          version: '1.0.0',
          workflows: ['./flows/audit.js'],
        }),
      );
      await file('flows/audit.js', 'this is not a workflow script');
      await file(
        'skills/inspect/SKILL.md',
        '---\nname: inspect\ndescription: inspect assets\n---\nBody.',
      );
      const prepared = await prepareManagedExtensionPackage(
        { type: 'local', source: root },
        { target, destination: path.join(temporary, 'prepared') },
      );
      expect(prepared.manifest.components).toEqual(['skills', 'workflows']);

      const restored = path.join(temporary, 'restored');
      await fs.mkdir(restored);
      await tar.x({ file: prepared.archivePath, cwd: restored });
      expect(await fs.readdir(path.join(restored, 'flows'))).toEqual([
        'audit.js',
      ]);
      const compiled = await compileManagedExtensionPackage(restored, {
        target,
        resolveRecipes: false,
      });
      expect(compiled.manifest).toEqual(prepared.manifest);
      expect(compiled.contributions.workflows).toBe(true);
      expect(compiled.contributions.skills[0]!.name).toBe('fixture:inspect');
    },
  );

  it.each<[string, unknown, string[], boolean]>([
    ['the default directory', undefined, ['workflows/audit.js'], true],
    ['a null declaration', null, ['workflows/audit.js'], true],
    ['an empty declaration', [], ['workflows/audit.js'], false],
    [
      'other files in the default directory',
      undefined,
      ['workflows/README.md', 'workflows/lib/helper.js'],
      false,
    ],
  ])(
    'looks for workflows where the CLI loads them: %s',
    async (_title, declared, files, expected) => {
      await file(
        'qwen-extension.json',
        JSON.stringify({
          name: 'fixture',
          version: '1.0.0',
          workflows: declared,
        }),
      );
      for (const name of files) await file(name, 'content');
      const { manifest, contributions } = await compileManagedExtensionPackage(
        root,
        { target },
      );
      expect(manifest.components).toEqual(expected ? ['workflows'] : []);
      expect(Object.keys(contributions)).toEqual([
        'skills',
        'commands',
        'agents',
        'context',
        'mcpServers',
        'hooks',
        'settings',
        ...(expected ? ['workflows'] : []),
      ]);
    },
  );

  it.each([
    ['lspServers', { ts: {} }],
    ['channels', { chat: {} }],
    ['executor', 'node'],
    ['outputStyles', ['./styles']],
  ])('still refuses %s next to workflows', async (field, value) => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        workflows: 'workflows',
        [field]: value,
      }),
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toMatchObject({ reasons: [`manifest.${field}: unsupported`] });
  });

  it.each(['channels/chat.js', 'lsp/server.js'])(
    'still refuses the file %s',
    async (name) => {
      await file(name, 'content');
      await expect(
        compileManagedExtensionPackage(root, { target }),
      ).rejects.toThrow('unsupported executable components');
    },
  );

  it('never silently reads a publisher environment variable', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        mcpServers: { x: { command: '${HOME}/bin/server' } },
      }),
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('required');
    const raw = await compileManagedExtensionPackage(root, {
      target,
      resolveRecipes: false,
    });
    expect(raw.contributions.mcpServers).toMatchObject({
      x: { command: '${HOME}/bin/server' },
    });
  });

  it('prepares raw recipes, strips private sidecars and preserves assets and executable modes', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        mcpServers: {
          x: { command: 'node', args: ['${extensionPath}/run.js'] },
        },
      }),
    );
    await file('run.js', 'console.log("ok")');
    await fs.chmod(path.join(root, 'run.js'), 0o755);
    await file('.env', 'DO_NOT_DISTRIBUTE=value');
    await file('.qwen-extension-settings.json', 'DO_NOT_DISTRIBUTE');
    const result = await prepareManagedExtensionPackage(
      { source: root, type: 'local' },
      { target, destination: path.join(temporary, 'output') },
    );
    const restored = path.join(temporary, 'restored');
    await fs.mkdir(restored);
    await tar.x({ file: result.archivePath, cwd: restored });
    expect(
      await fs.readFile(path.join(restored, 'qwen-extension.json'), 'utf8'),
    ).toContain('${extensionPath}');
    expect(await fs.readdir(restored)).not.toContain('.env');
    expect(await fs.readdir(restored)).not.toContain(
      '.qwen-extension-settings.json',
    );
    expect((await fs.stat(path.join(restored, 'run.js'))).mode & 0o111).toBe(
      0o111,
    );
    expect(result.packageDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('reserves the Python bytecode setting for new archives and reloads existing content', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        settings: [
          { name: 'Python bytecode', envVar: 'PYTHONDONTWRITEBYTECODE' },
        ],
      }),
    );
    const compiled = await compileManagedExtensionPackage(root, {
      target,
      resolveRecipes: false,
    });
    expect(compiled.contributions.settings[0]?.envVar).toBe(
      'PYTHONDONTWRITEBYTECODE',
    );
    await expect(
      prepareManagedExtensionPackage(
        { source: root, type: 'local' },
        { target, destination: path.join(temporary, 'output') },
      ),
    ).rejects.toThrow('setting.envVar: PYTHONDONTWRITEBYTECODE is reserved');
  });

  it('refuses an installed copy without a separately supplied original source', async () => {
    await file('.qwen-extension-install.json', '{}');
    await expect(
      prepareManagedExtensionPackage(
        { source: root, type: 'local' },
        { target, destination: path.join(temporary, 'output') },
      ),
    ).rejects.toThrow('original source');
  });

  it('rejects symbolic links and package root escapes', async () => {
    await fs.symlink('/etc/passwd', path.join(root, 'outside'));
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('unsupported resource');
    for (const unsafe of ['../x', '/x', 'C:/x', 'a/../x', 'a\\x', 'a//x'])
      expect(() => managedPackageRelativePath(unsafe)).toThrow();
  });

  it('chooses the target release asset when publication happens on another OS', () => {
    const asset = (name: string) => ({
      name,
      browser_download_url: `https://example.test/${name}`,
    });
    const assets = [
      asset('darwin.arm64.package.tar.gz'),
      asset('linux.x64.package.tar.gz'),
    ];
    expect(findReleaseAsset(assets, target)?.name).toBe(
      'linux.x64.package.tar.gz',
    );
    expect(
      findReleaseAsset(assets, { platform: 'linux', arch: 'arm64' }),
    ).toBeUndefined();
  });

  it('rejects extension packages declaring more than 64 agents at compile time', async () => {
    for (let i = 0; i < 65; i++) {
      await file(
        `agents/agent-${i}.md`,
        `---\nname: agent-${i}\ndescription: Agent ${i}\napprovalMode: default\n---\nBody`,
      );
    }
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('component catalog limit exceeded');
  });

  it('discovers only direct child SKILL.md manifests and ignores nested SKILL.md assets', async () => {
    await file(
      'skills/service-toolkit/SKILL.md',
      '---\nname: service-toolkit\ndescription: Top-level skill\n---\nRun toolkit.',
    );
    await file(
      'skills/service-toolkit/modules/service-doctor/SKILL.md',
      '---\nname: service-doctor\ndescription: Nested helper\n---\nNested body.',
    );
    await file(
      'skills/service-toolkit/templates/dynamic/SKILL.md',
      '---\nname: dynamic\ndescription: Template\nhooks: {PreToolUse: []}\n---\nTemplate body.',
    );
    await file(
      'skills/other/SKILL.md',
      '---\nname: other\ndescription: Sibling skill\n---\nOther body.',
    );
    const compiled = await compileManagedExtensionPackage(root, { target });
    expect(compiled.contributions.skills.map((skill) => skill.name)).toEqual([
      'fixture:other',
      'fixture:service-toolkit',
    ]);
    expect(
      compiled.contributions.skills.find(
        (skill) => skill.name === 'fixture:service-toolkit',
      )?.assetDirectory,
    ).toBe('skills/service-toolkit');
  });

  it('treats nested SKILL.md as passive assets when a skills root points directly to a skill directory', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        skills: ['./skills/direct'],
      }),
    );
    await file(
      'skills/direct/SKILL.md',
      '---\nname: direct\ndescription: Direct root skill\n---\nDirect body.',
    );
    await file(
      'skills/direct/nested/SKILL.md',
      '---\nname: nested\ndescription: Nested asset\nhooks: {PreToolUse: []}\n---\nNested body.',
    );
    const compiled = await compileManagedExtensionPackage(root, { target });
    expect(compiled.contributions.skills).toEqual([
      {
        name: 'fixture:direct',
        description: 'Direct root skill',
        body: 'Direct body.',
        assetDirectory: 'skills/direct',
        model_invocable: true,
        user_invocable: true,
      },
    ]);
  });

  it('registers a skills root manifest instead of its direct child manifests', async () => {
    await file(
      'skills/SKILL.md',
      '---\nname: root-skill\ndescription: Root skill\n---\nRoot body.',
    );
    await file(
      'skills/child-skill/SKILL.md',
      '---\nname: child-skill\ndescription: Child skill\n---\nChild body.',
    );
    const compiled = await compileManagedExtensionPackage(root, { target });
    expect(compiled.contributions.skills).toEqual([
      {
        name: 'fixture:root-skill',
        description: 'Root skill',
        body: 'Root body.',
        assetDirectory: 'skills',
        model_invocable: true,
        user_invocable: true,
      },
    ]);
  });

  it('honors qwen-extension.json skillStates defaults including normalization, colon names, prototype keys, and prepare round-trip', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        skillStates: Object.fromEntries([
          ['available', true],
          [' Opt-In ', false],
          ['ns:hidden', false],
          ['__proto__', false],
          ['constructor', true],
          ['unmatched-entry', false],
        ]),
      }),
    );
    await file(
      'skills/available/SKILL.md',
      '---\nname: available\ndescription: Default on\n---\nAvailable body.',
    );
    await file(
      'skills/opt-in/SKILL.md',
      '---\nname: opt-in\ndescription: Default off\n---\nOpt-in body.',
    );
    await file(
      'skills/implicit/SKILL.md',
      '---\nname: implicit\ndescription: Omitted from skillStates\n---\nImplicit body.',
    );
    await file(
      'skills/colon/SKILL.md',
      '---\nname: ns:hidden\ndescription: Colon authored name\n---\nHidden body.',
    );
    await file(
      'skills/proto/SKILL.md',
      '---\nname: __proto__\ndescription: Prototype key skill\n---\nProto body.',
    );
    await file(
      'skills/ctor/SKILL.md',
      '---\nname: constructor\ndescription: Constructor key skill\n---\nCtor body.',
    );
    await file(
      'skills/to-string/SKILL.md',
      '---\nname: toString\ndescription: Unlisted prototype-named skill\n---\nToString body.',
    );

    const compiled = await compileManagedExtensionPackage(root, { target });
    expect(compiled.manifest.components).toContain('skills');
    expect(compiled.contributions.skills.map((skill) => skill.name)).toEqual([
      'fixture:available',
      'fixture:constructor',
      'fixture:implicit',
      'fixture:toString',
    ]);

    const prepared = await prepareManagedExtensionPackage(
      { source: root, type: 'local' },
      { target, destination: path.join(temporary, 'prepared') },
    );
    expect(prepared.manifest.components).toContain('skills');
    const extracted = path.join(temporary, 'extracted');
    await fs.mkdir(extracted);
    await tar.x({ file: prepared.archivePath, cwd: extracted });
    const recompiled = await compileManagedExtensionPackage(extracted, {
      target,
    });
    expect(recompiled.manifest).toEqual(prepared.manifest);
    expect(recompiled.contributions.skills.map((skill) => skill.name)).toEqual([
      'fixture:available',
      'fixture:constructor',
      'fixture:implicit',
      'fixture:toString',
    ]);
  });

  it('defaults all skills to enabled when skillStates is omitted or empty', async () => {
    await file(
      'skills/one/SKILL.md',
      '---\nname: one\ndescription: One\n---\nBody one.',
    );
    await file(
      'skills/two/SKILL.md',
      '---\nname: two\ndescription: Two\n---\nBody two.',
    );

    const omitted = await compileManagedExtensionPackage(root, { target });
    expect(omitted.contributions.skills.map((skill) => skill.name)).toEqual([
      'fixture:one',
      'fixture:two',
    ]);

    await file(
      'qwen-extension.json',
      JSON.stringify({ name: 'fixture', version: '1.0.0', skillStates: {} }),
    );
    const empty = await compileManagedExtensionPackage(root, { target });
    expect(empty.contributions.skills).toEqual(omitted.contributions.skills);
  });

  it('retains skills in manifest.components when every bundled skill defaults to false', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        skillStates: { 'opt-in': false },
      }),
    );
    await file(
      'skills/opt-in/SKILL.md',
      '---\nname: opt-in\ndescription: Default off\n---\nOpt-in body.',
    );

    const compiled = await compileManagedExtensionPackage(root, { target });
    expect(compiled.contributions.skills).toEqual([]);
    expect(compiled.manifest.components).toEqual(['skills']);
  });

  it.each([
    null,
    [],
    'false',
    { 'opt-in': 'false' },
    { 'bad name': false },
    { '': true },
  ])('rejects invalid skillStates manifest field: %j', async (skillStates) => {
    await file(
      'qwen-extension.json',
      JSON.stringify({ name: 'fixture', version: '1.0.0', skillStates }),
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('skillStates:');
  });

  it('still validates duplicate identities, unsupported frontmatter, and catalog limits on default-off skills', async () => {
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        skillStates: { 'opt-in': false, unsafe: false },
      }),
    );
    await file(
      'skills/first/SKILL.md',
      '---\nname: opt-in\ndescription: First\n---\nFirst body.',
    );
    await file(
      'skills/second/SKILL.md',
      '---\nname: opt-in\ndescription: Duplicate\n---\nSecond body.',
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('duplicate component identity');

    await fs.rm(path.join(root, 'skills', 'second'), {
      recursive: true,
      force: true,
    });
    await file(
      'skills/unsafe/SKILL.md',
      '---\nname: unsafe\ndescription: Unsupported\nhooks: {PreToolUse: []}\n---\nBody.',
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('unsupported');

    await fs.rm(path.join(root, 'skills'), { recursive: true, force: true });
    const disabledAll: Record<string, boolean> = {};
    for (let i = 0; i < 257; i++) {
      disabledAll[`skill-${i}`] = false;
      await file(
        `skills/skill-${i}/SKILL.md`,
        `---\nname: skill-${i}\ndescription: Skill ${i}\n---\nBody ${i}.`,
      );
    }
    await file(
      'qwen-extension.json',
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        skillStates: disabledAll,
      }),
    );
    await expect(
      compileManagedExtensionPackage(root, { target }),
    ).rejects.toThrow('component catalog limit exceeded');
  });

  it('ignores skillStates on non-native manifests', async () => {
    await fs.rm(path.join(root, 'qwen-extension.json'));
    await file(
      'plugin.json',
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'fixture',
        version: '1.0.0',
        skillStates: { 'opt-in': false },
      }),
    );
    await file(
      'skills/opt-in/SKILL.md',
      '---\nname: opt-in\ndescription: Opt-in\n---\nBody.',
    );

    const compiled = await compileManagedExtensionPackage(root, { target });
    expect(compiled.contributions.skills.map((skill) => skill.name)).toEqual([
      'fixture:opt-in',
    ]);
  });
});
