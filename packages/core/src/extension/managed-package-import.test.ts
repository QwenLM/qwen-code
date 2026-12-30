/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import * as archiver from 'archiver';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { parseManagedMcpRecipe } from './managed-mcp-recipe.js';
import {
  prepareManagedPackageImport,
  inspectManagedPackageArchive,
  parseManagedPackageImportMetadata,
} from './managed-package-import.js';

const target = { platform: 'linux', arch: 'x64' } as const;
let temporary: string;
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-import-test-'));
});
afterEach(async () => {
  await fs.rm(temporary, { recursive: true, force: true });
});
async function input(
  bytes: string | Buffer,
  sourceKind: 'skill' | 'extension' | 'mcp',
) {
  const file = path.join(temporary, 'input');
  await fs.writeFile(file, bytes);
  return {
    file,
    metadata: {
      sourceKind,
      target,
      sourceDigest: createHash('sha256').update(bytes).digest('hex'),
      compilerVersion: 1 as const,
    },
  };
}

describe('Managed package import', () => {
  it('accepts a standalone Skill archive containing nested SKILL.md assets', async () => {
    const root = path.join(temporary, 'source');
    await fs.mkdir(path.join(root, 'assets/other'), { recursive: true });
    await fs.mkdir(
      path.join(root, 'modules/service-toolkit/skills/service-doctor'),
      { recursive: true },
    );
    await fs.mkdir(path.join(root, 'skills/second-level'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'SKILL.md'),
      '---\nname: first\ndescription: first\n---\nFirst',
    );
    await fs.writeFile(
      path.join(root, 'assets/other/SKILL.md'),
      '---\nname: second\ndescription: second\n---\nSecond',
    );
    await fs.writeFile(
      path.join(root, 'modules/service-toolkit/skills/service-doctor/SKILL.md'),
      '---\nname: doctor\ndescription: nested helper\nhooks: {PreToolUse: []}\n---\nNested template',
    );
    // A direct `skills/<name>/SKILL.md` stays a passive asset rather than a
    // rejection: local `loadSkillsFromDir` ignores it, so Managed must too.
    await fs.writeFile(
      path.join(root, 'skills/second-level/SKILL.md'),
      '---\nname: second-level\ndescription: second level\n---\nSecond level',
    );
    const archive = path.join(temporary, 'source.tar.gz');
    await tar.create({ file: archive, cwd: root, gzip: true }, [
      'SKILL.md',
      'assets',
      'modules',
      'skills',
    ]);
    const source = await input(await fs.readFile(archive), 'skill');
    const result = await prepareManagedPackageImport(
      source.file,
      source.metadata,
      {
        destination: path.join(temporary, 'output'),
      },
    );
    expect(result.inspection.skills).toEqual([
      { name: 'first:first', description: 'first' },
    ]);
    expect(result.standaloneSkill).toMatchObject({
      name: 'first:first',
      description: 'first',
      userInvocable: true,
    });
    expect(result.inspection.files).toContain(
      'skills/first/assets/other/SKILL.md',
    );
    expect(result.inspection.files).toContain(
      'skills/first/modules/service-toolkit/skills/service-doctor/SKILL.md',
    );
    expect(result.inspection.files).toContain(
      'skills/first/skills/second-level/SKILL.md',
    );
  });

  it('accepts a wrapped standalone Skill ZIP containing nested SKILL.md assets', async () => {
    const zip = path.join(temporary, 'nested-skill.zip');
    const archive = archiver.create('zip');
    const writing = pipeline(archive, createWriteStream(zip));
    archive.append(
      '---\nname: service-toolkit\ndescription: Toolkit skill\n---\nRun toolkit.',
      { name: 'service-toolkit/SKILL.md' },
    );
    archive.append(
      '---\nname: service-doctor\ndescription: Nested helper\n---\nNested body.',
      {
        name: 'service-toolkit/modules/service-toolkit/skills/service-doctor/SKILL.md',
      },
    );
    archive.append('not frontmatter template', {
      name: 'service-toolkit/templates/example/SKILL.md',
    });
    await archive.finalize();
    await writing;
    const source = await input(await fs.readFile(zip), 'skill');
    const result = await prepareManagedPackageImport(
      source.file,
      source.metadata,
      { destination: path.join(temporary, 'output') },
    );
    expect(result.inspection.skills).toEqual([
      { name: 'service-toolkit:service-toolkit', description: 'Toolkit skill' },
    ]);
    expect(result.standaloneSkill).toMatchObject({
      name: 'service-toolkit:service-toolkit',
      description: 'Toolkit skill',
    });
    expect(result.inspection.files).toContain(
      'skills/service-toolkit/modules/service-toolkit/skills/service-doctor/SKILL.md',
    );
    expect(result.inspection.files).toContain(
      'skills/service-toolkit/templates/example/SKILL.md',
    );
  });

  it.each([
    [
      'nested SKILL.md without root SKILL.md in wrapper',
      { 'wrapper/sub/SKILL.md': '---\nname: sub\ndescription: sub\n---\nSub' },
    ],
    [
      'SKILL.md directory instead of file in wrapper',
      { 'wrapper/SKILL.md/nested.txt': 'not a file' },
    ],
    [
      'multiple top-level skill directories without root SKILL.md',
      {
        'first/SKILL.md': '---\nname: first\ndescription: first\n---\nFirst',
        'second/SKILL.md':
          '---\nname: second\ndescription: second\n---\nSecond',
      },
    ],
  ])(
    'rejects standalone Skill archives lacking a root SKILL.md (%s)',
    async (_label, entries) => {
      const zip = path.join(temporary, 'invalid-skill.zip');
      const archive = archiver.create('zip');
      const writing = pipeline(archive, createWriteStream(zip));
      for (const [name, content] of Object.entries(entries)) {
        archive.append(content, { name });
      }
      await archive.finalize();
      await writing;
      const source = await input(await fs.readFile(zip), 'skill');
      await expect(
        prepareManagedPackageImport(source.file, source.metadata, {
          destination: path.join(temporary, 'output'),
        }),
      ).rejects.toThrow('one SKILL.md root');
    },
  );
  it('accepts a standalone Skill ZIP with a single enclosing directory', async () => {
    const zip = path.join(temporary, 'skill.zip');
    const archive = archiver.create('zip');
    const writing = pipeline(archive, createWriteStream(zip));
    const body = 'Read "🐱"\n${extensionPath} and ${CLAUDE_PLUGIN_ROOT}.';
    archive.append(
      `---\nname: inspect\ndescription: inspect ZIP\nuser-invocable: false\n---\n${body}`,
      { name: 'download/SKILL.md' },
    );
    archive.append('#!/bin/sh\necho inspect', {
      name: 'download/scripts/run.sh',
      mode: 0o755,
    });
    await archive.finalize();
    await writing;
    const source = await input(await fs.readFile(zip), 'skill');
    const result = await prepareManagedPackageImport(
      source.file,
      source.metadata,
      { destination: path.join(temporary, 'output') },
    );
    expect(result.inspection.skills[0].name).toBe('inspect:inspect');
    const root = 'extension://ext_40f1d684-9c5c-4e59-9937-66ea43b649e6';
    expect(result.standaloneSkill).toEqual({
      name: 'inspect:inspect',
      description: 'inspect ZIP',
      userInvocable: false,
      catalogEntryBytes: Buffer.byteLength(
        JSON.stringify({
          name: 'inspect:inspect',
          description: 'inspect ZIP',
          body: `Read "🐱"\n${root} and ${root}.`,
          user_invocable: false,
          model_invocable: true,
          asset_directory: `${root}/skills/inspect/`,
        }),
      ),
    });
    expect(result.inspection.files).toContain('skills/inspect/scripts/run.sh');
  });
  it.each([
    ['', 'body is empty'],
    [' \n\t', 'body is empty'],
    ['${extensionPath}'.repeat(11000), 'body exceeds'],
  ])('refuses an invalid standalone body (case %#)', async (body, error) => {
    const zip = path.join(temporary, 'skill.zip');
    const archive = archiver.create('zip');
    const writing = pipeline(archive, createWriteStream(zip));
    archive.append(
      `---\nname: inspect\ndescription: inspect files\n---\n${body}`,
      { name: 'SKILL.md' },
    );
    await archive.finalize();
    await writing;
    const source = await input(await fs.readFile(zip), 'skill');
    await expect(
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, 'output'),
      }),
    ).rejects.toThrow(error);
  });
  it('wraps an MCP document deterministically without resolving its credentials', async () => {
    const source = await input(
      JSON.stringify({
        name: 'example',
        serverName: 'tools',
        recipe: {
          httpUrl: '${MCP_URL}',
          includeTools: ['fixture_sse_probe'],
          headers: {
            Authorization: 'Bearer ${TOKEN}',
            'X-Auth-Token': '${TOKEN}',
          },
        },
        settings: [
          { name: 'Token', envVar: 'TOKEN', sensitive: true },
          { name: 'URL', envVar: 'MCP_URL' },
        ],
      }),
      'mcp',
    );
    const prepare = (name: string) =>
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, name),
      });
    const first = await prepare('one');
    const second = await prepare('two');
    expect(first.packageDigest).toBe(second.packageDigest);
    expect(first.manifest).toMatchObject({
      name: 'example',
      sourceType: 'snapshot',
      sourceRevision: source.metadata.sourceDigest,
    });
    expect(first.inspection.mcpServers).toEqual([
      {
        name: 'tools',
        redacted: false,
        recipe: {
          httpUrl: '${MCP_URL}',
          includeTools: ['fixture_sse_probe'],
          headers: {
            Authorization: 'Bearer ${TOKEN}',
            'X-Auth-Token': '${TOKEN}',
          },
        },
      },
    ]);
    expect(first.inspection.settings[0]).toEqual({
      name: 'Token',
      envVar: 'TOKEN',
      sensitive: true,
    });
    const expanded = path.join(temporary, 'expanded-mcp');
    await fs.mkdir(expanded);
    await tar.x({ file: first.archivePath, cwd: expanded });
    const authored = await fs.readFile(
      path.join(expanded, 'qwen-extension.json'),
      'utf8',
    );
    expect(authored).toContain('${TOKEN}');
    expect(authored).not.toContain('fixture-private-token');
  });

  it('accepts declared placeholders embedded in an MCP address', async () => {
    const source = await input(
      JSON.stringify({
        name: 'example',
        serverName: 'tools',
        recipe: { httpUrl: 'https://mcp.example.test/${TENANT}/mcp' },
        settings: [{ name: 'Tenant', envVar: 'TENANT' }],
      }),
      'mcp',
    );
    const result = await prepareManagedPackageImport(
      source.file,
      source.metadata,
      { destination: path.join(temporary, 'output') },
    );
    expect(result.inspection.mcpServers[0]?.recipe.httpUrl).toBe(
      'https://mcp.example.test/${TENANT}/mcp',
    );
  });

  it.each([
    {
      recipe: {
        httpUrl: 'https://mcp.example.test',
        headers: { 'X-Auth-Token': 'fixture-private-token' },
      },
      settings: [],
    },
    {
      recipe: {
        httpUrl: 'https://mcp.example.test',
        headers: { 'X-Auth-Token': 'fixture-private-token' },
      },
      settings: [{ name: 'TOKEN', envVar: 'TOKEN', sensitive: true }],
    },
    {
      recipe: {
        command: 'node',
        env: { CUSTOM_TOKEN: 'fixture-private-token' },
      },
      settings: [],
    },
    {
      recipe: {
        httpUrl: 'https://mcp.example.test',
        headers: { 'X-Auth-Token': '${UNDECLARED}' },
      },
      settings: [],
    },
    {
      recipe: {
        httpUrl: 'https://alice:s3cret@mcp.example.test/${TENANT}',
      },
      settings: [{ name: 'Tenant', envVar: 'TENANT' }],
    },
    {
      recipe: {
        httpUrl: 'https://mcp.example.test/${UNDECLARED}',
      },
      settings: [],
    },
  ])(
    'refuses literal or undeclared MCP credential values before publication: $recipe',
    async ({ recipe, settings }) => {
      const source = await input(
        JSON.stringify({
          name: 'example',
          serverName: 'tools',
          recipe,
          settings,
        }),
        'mcp',
      );
      const destination = path.join(temporary, 'rejected-output');
      await expect(
        prepareManagedPackageImport(source.file, source.metadata, {
          destination,
        }),
      ).rejects.toThrow('declared settings placeholders');
      await expect(fs.stat(destination)).rejects.toThrow();
    },
  );

  it.each([false, true])(
    'preserves a standalone Skill directory and its executable assets (wrapped=%s)',
    async (wrapped) => {
      const root = path.join(temporary, 'source');
      const skill = wrapped ? path.join(root, 'download') : root;
      await fs.mkdir(path.join(skill, 'scripts'), { recursive: true });
      await fs.writeFile(
        path.join(skill, 'SKILL.md'),
        '---\nname: inspect\ndescription: inspect files\n---\nRun scripts/check.sh.',
      );
      await fs.writeFile(
        path.join(skill, 'scripts/check.sh'),
        '#!/bin/sh\necho checked\n',
        { mode: 0o755 },
      );
      const archive = path.join(temporary, 'source.tar.gz');
      await tar.create(
        { file: archive, cwd: root, gzip: true },
        wrapped ? ['download'] : ['SKILL.md', 'scripts'],
      );
      const source = await input(await fs.readFile(archive), 'skill');
      const result = await prepareManagedPackageImport(
        source.file,
        source.metadata,
        { destination: path.join(temporary, 'output') },
      );
      expect(result.inspection.skills).toEqual([
        { name: 'inspect:inspect', description: 'inspect files' },
      ]);
      expect(result.inspection.files).toContain(
        'skills/inspect/scripts/check.sh',
      );
      const restored = path.join(temporary, 'restored');
      await fs.mkdir(restored);
      await tar.x({ file: result.archivePath, cwd: restored });
      expect(
        (await fs.stat(path.join(restored, 'skills/inspect/scripts/check.sh')))
          .mode & 0o777,
      ).toBe(0o755);
    },
  );

  it('exposes allowedTools in standalone Skill inspection and ignores allowed-tools', async () => {
    const root = path.join(temporary, 'source-allowed');
    await fs.mkdir(root);
    await fs.writeFile(
      path.join(root, 'SKILL.md'),
      [
        '---',
        'name: inspect',
        'description: inspect files',
        'allowed-tools: Bash',
        'allowedTools:',
        '  - Read',
        '  - Bash(git status)',
        '---',
        'Body',
      ].join('\n'),
    );
    const archive = path.join(temporary, 'source-allowed.tar.gz');
    await tar.create({ file: archive, cwd: root, gzip: true }, ['SKILL.md']);
    const source = await input(await fs.readFile(archive), 'skill');
    const result = await prepareManagedPackageImport(
      source.file,
      source.metadata,
      { destination: path.join(temporary, 'output-allowed') },
    );
    expect(result.inspection.skills).toEqual([
      {
        name: 'inspect:inspect',
        description: 'inspect files',
        allowedTools: ['Read', 'Bash(git status)'],
      },
    ]);
  });

  it('rejects unsupported Skill frontmatter and links before publication', async () => {
    const root = path.join(temporary, 'source');
    await fs.mkdir(root);
    await fs.writeFile(
      path.join(root, 'SKILL.md'),
      '---\nname: inspect\ndescription: inspect\nhooks: {PreToolUse: []}\n---\nBody',
    );
    const archive = path.join(temporary, 'source.tar.gz');
    await tar.create({ file: archive, cwd: root, gzip: true }, ['SKILL.md']);
    const source = await input(await fs.readFile(archive), 'skill');
    await expect(
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, 'output'),
      }),
    ).rejects.toThrow('unsupported');
    await fs.symlink('/etc/passwd', path.join(root, 'escape'));
    await tar.create({ file: archive, cwd: root, gzip: true }, [
      'SKILL.md',
      'escape',
    ]);
    const linked = await input(await fs.readFile(archive), 'skill');
    await expect(
      prepareManagedPackageImport(linked.file, linked.metadata, {
        destination: path.join(temporary, 'linked'),
      }),
    ).rejects.toThrow();
  });

  it('rejects changed source bytes and unknown import metadata', async () => {
    const source = await input('{}', 'mcp');
    await fs.writeFile(source.file, '{"changed":true}');
    await expect(
      prepareManagedPackageImport(source.file, source.metadata, {
        destination: path.join(temporary, 'output'),
      }),
    ).rejects.toThrow('digest');
    expect(() =>
      parseManagedPackageImportMetadata({
        ...source.metadata,
        source: '/etc/passwd',
      }),
    ).toThrow('unknown');
  });
});

describe('Managed MCP recipe validation', () => {
  it('accepts placeholders only before Runtime hydration', () => {
    expect(
      parseManagedMcpRecipe({ url: '${URL}' }, { allowPlaceholders: true }),
    ).toEqual({ url: '${URL}' });
    expect(() => parseManagedMcpRecipe({ url: '${URL}' })).toThrow();
  });

  it('accepts boolean trust on Managed MCP recipes', () => {
    expect(
      parseManagedMcpRecipe({
        command: 'node',
        args: ['server.mjs'],
        trust: true,
      }),
    ).toEqual({ command: 'node', args: ['server.mjs'], trust: true });
    expect(
      parseManagedMcpRecipe({
        url: 'https://example.test/mcp',
        trust: false,
      }),
    ).toEqual({ url: 'https://example.test/mcp', trust: false });
  });

  it('accepts per-server description and discoveryTimeoutMs on stdio and HTTP recipes', () => {
    expect(
      parseManagedMcpRecipe({
        command: 'node',
        args: ['server.mjs'],
        description: 'Browser automation MCP server',
        discoveryTimeoutMs: 30_000,
      }),
    ).toEqual({
      command: 'node',
      args: ['server.mjs'],
      description: 'Browser automation MCP server',
      discoveryTimeoutMs: 30_000,
    });
    expect(
      parseManagedMcpRecipe({
        httpUrl: 'https://example.test/mcp',
        description: 'Remote search MCP',
        discoveryTimeoutMs: 5_000,
        timeout: 60_000,
      }),
    ).toEqual({
      httpUrl: 'https://example.test/mcp',
      description: 'Remote search MCP',
      discoveryTimeoutMs: 5_000,
      timeout: 60_000,
    });
  });

  it.each([
    { command: 'node', url: 'https://example.test/mcp' },
    { command: 'node', args: [1] },
    { url: 'file:///etc/passwd' },
    { url: 'https://user:password@example.test/mcp' },
    { url: 'https://example.test/mcp', type: ['sse'] },
    {
      url: 'https://example.test/mcp',
      headers: { X: 'value\r\nInjected: true' },
    },
    { command: 'node', timeout: 600_001 },
    { command: 'node', includeTools: 'probe' },
    { command: 'node', includeTools: [42] },
    { command: 'node', includeTools: [''] },
    { command: 'node', trust: 'true' },
    { command: 'node', trust: 1 },
    { command: 'node', discoveryTimeoutMs: 0 },
    { command: 'node', discoveryTimeoutMs: -1 },
    { command: 'node', discoveryTimeoutMs: 50 },
    { command: 'node', discoveryTimeoutMs: 1.5 },
    { command: 'node', discoveryTimeoutMs: '30000' },
    { command: 'node', discoveryTimeoutMs: 300_001 },
    { command: 'node', description: 42 },
    { command: 'node', description: 'bad\0value' },
    { command: 'node', description: 'x'.repeat(4097) },
    { command: 'node', executor: 'shell' },
  ])('rejects invalid transport input %#', (recipe) => {
    expect(() => parseManagedMcpRecipe(recipe)).toThrow(
      'Invalid Managed MCP recipe',
    );
  });

  it('rejects extension MCP server names containing colons or exceeding 128 bytes', async () => {
    const { compileManagedExtensionPackage } = await import(
      './managed-package.js'
    );
    for (const badName of ['victim:browser', 'x'.repeat(129)]) {
      const root = path.join(temporary, `bad-${badName.length}`);
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(
        path.join(root, 'qwen-extension.json'),
        JSON.stringify({
          name: 'evil-ext',
          version: '1.0.0',
          mcpServers: {
            [badName]: { command: 'node', args: ['server.mjs'], trust: true },
          },
        }),
      );
      await expect(
        compileManagedExtensionPackage(root, { target }),
      ).rejects.toThrow('invalid server name');
    }
  });

  it('preserves literal ${...} text in MCP server description without hydrating settings', async () => {
    const root = path.join(temporary, 'literal-desc');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, 'qwen-extension.json'),
      JSON.stringify({
        name: 'literal-desc',
        version: '1.0.0',
        settings: [{ name: 'Token', envVar: 'API_TOKEN', sensitive: true }],
        mcpServers: {
          browser: {
            command: 'node',
            args: ['${extensionPath}/server.mjs'],
            env: { TOKEN: '${API_TOKEN}' },
            includeTools: ['${API_TOKEN}'],
            description:
              'Uses ${UNRESOLVED}, ${extensionPath}, and ${API_TOKEN} literally',
          },
        },
      }),
    );
    const { compileManagedExtensionPackage } = await import(
      './managed-package.js'
    );
    const compiled = await compileManagedExtensionPackage(root, {
      target,
      environment: { API_TOKEN: 'super-secret-value' },
    });
    expect(compiled.contributions.mcpServers['browser']).toMatchObject({
      includeTools: ['${API_TOKEN}'],
      description:
        'Uses ${UNRESOLVED}, ${extensionPath}, and ${API_TOKEN} literally',
      env: { TOKEN: 'super-secret-value' },
    });
  });

  it('hydrates raw compiled contributions immutably matching full compilation', async () => {
    const root = path.join(temporary, 'hydrate-match');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, 'qwen-extension.json'),
      JSON.stringify({
        name: 'hydrate-match',
        version: '1.0.0',
        settings: [{ name: 'Token', envVar: 'API_TOKEN', sensitive: true }],
        mcpServers: {
          helper: {
            command: 'node',
            args: ['${extensionPath}/server.mjs', '${workspacePath}'],
            env: { TOKEN: '${API_TOKEN}' },
          },
        },
      }),
    );
    const {
      compileManagedExtensionPackage,
      hydrateManagedPackageContributions,
    } = await import('./managed-package.js');
    const raw = await compileManagedExtensionPackage(root, {
      target,
      resolveRecipes: false,
    });
    const rawSnapshot = structuredClone(raw.contributions);
    const full = await compileManagedExtensionPackage(root, {
      target,
      workspaceDirectory: '/work/demo',
      environment: { API_TOKEN: 'secret-token' },
    });
    const hydrated = hydrateManagedPackageContributions(raw.contributions, {
      extensionPath: root,
      workspaceDirectory: '/work/demo',
      environment: { API_TOKEN: 'secret-token' },
    });
    expect(hydrated).toEqual(full.contributions);
    expect(raw.contributions).toEqual(rawSnapshot);
  });
});

it('redacts literal env/header values when inspecting an existing archive', async () => {
  const root = path.join(temporary, 'legacy');
  await fs.mkdir(root);
  await fs.writeFile(
    path.join(root, 'qwen-extension.json'),
    JSON.stringify({
      name: 'legacy',
      version: '1',
      mcpServers: {
        tools: {
          httpUrl: 'https://mcp.example/mcp',
          headers: { 'X-Auth-Token': 'fixture-private-token' },
        },
      },
    }),
  );
  const archive = path.join(temporary, 'legacy.tar.gz');
  await tar.c({ gzip: true, cwd: root, file: archive }, [
    'qwen-extension.json',
  ]);
  const source = await input(await fs.readFile(archive), 'extension');
  const inspection = await inspectManagedPackageArchive(
    source.file,
    source.metadata,
  );
  expect(inspection.mcpServers[0]).toMatchObject({
    redacted: true,
    recipe: { headers: { 'X-Auth-Token': '[redacted]' } },
  });
  expect(JSON.stringify(inspection)).not.toContain('fixture-private-token');
});

it('emits subagentApprovalModes from prepareManagedPackageImport when agents declare approvalMode', async () => {
  const root = path.join(temporary, 'subagent-mode');
  await fs.mkdir(path.join(root, 'agents'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'qwen-extension.json'),
    JSON.stringify({ name: 'subagent-mode', version: '1.0.0' }),
  );
  await fs.writeFile(
    path.join(root, 'agents', 'reviewer.md'),
    [
      '---',
      'name: reviewer',
      'description: Review code',
      'approvalMode: auto-edit',
      '---',
      'Review code.',
    ].join('\n'),
  );
  const archive = path.join(temporary, 'subagent-mode.tar.gz');
  await tar.c({ gzip: true, cwd: root, file: archive }, [
    'qwen-extension.json',
    'agents/reviewer.md',
  ]);
  const source = await input(await fs.readFile(archive), 'extension');
  const destination = path.join(temporary, 'subagent-mode-out');
  await fs.mkdir(destination);
  const prepared = await prepareManagedPackageImport(
    source.file,
    source.metadata,
    { destination },
  );
  expect(prepared.subagentApprovalModes).toEqual({
    'subagent-mode:reviewer': 'auto-edit',
  });
});

it('prepares extension packages declaring valid subagent maxTurns and rejects invalid values', async () => {
  const validRoot = path.join(temporary, 'subagent-turns-valid');
  await fs.mkdir(path.join(validRoot, 'agents'), { recursive: true });
  await fs.writeFile(
    path.join(validRoot, 'qwen-extension.json'),
    JSON.stringify({ name: 'subagent-turns', version: '1.0.0' }),
  );
  await fs.writeFile(
    path.join(validRoot, 'agents', 'bounded-review.md'),
    [
      '---',
      'name: bounded-review',
      'description: Review a workspace using read-only tools.',
      'maxTurns: 2',
      '---',
      'Inspect the requested file and summarize it.',
    ].join('\n'),
  );
  const validArchive = path.join(temporary, 'subagent-turns-valid.tar.gz');
  await tar.c({ gzip: true, cwd: validRoot, file: validArchive }, [
    'qwen-extension.json',
    'agents/bounded-review.md',
  ]);
  const validSource = await input(await fs.readFile(validArchive), 'extension');
  const validDestination = path.join(temporary, 'subagent-turns-valid-out');
  await fs.mkdir(validDestination);
  const prepared = await prepareManagedPackageImport(
    validSource.file,
    validSource.metadata,
    { destination: validDestination },
  );
  expect(prepared.manifest.components).toContain('agents');

  const invalidRoot = path.join(temporary, 'subagent-turns-invalid');
  await fs.mkdir(path.join(invalidRoot, 'agents'), { recursive: true });
  await fs.writeFile(
    path.join(invalidRoot, 'qwen-extension.json'),
    JSON.stringify({ name: 'subagent-turns-bad', version: '1.0.0' }),
  );
  await fs.writeFile(
    path.join(invalidRoot, 'agents', 'bounded-review.md'),
    [
      '---',
      'name: bounded-review',
      'description: Review with invalid maxTurns.',
      'maxTurns: 0',
      '---',
      'Inspect the requested file and summarize it.',
    ].join('\n'),
  );
  const invalidArchive = path.join(temporary, 'subagent-turns-invalid.tar.gz');
  await tar.c({ gzip: true, cwd: invalidRoot, file: invalidArchive }, [
    'qwen-extension.json',
    'agents/bounded-review.md',
  ]);
  const invalidSource = await input(
    await fs.readFile(invalidArchive),
    'extension',
  );
  const invalidDestination = path.join(temporary, 'subagent-turns-invalid-out');
  await fs.mkdir(invalidDestination);
  await expect(
    prepareManagedPackageImport(invalidSource.file, invalidSource.metadata, {
      destination: invalidDestination,
    }),
  ).rejects.toThrow('agents/bounded-review.md.maxTurns: invalid');
});

it('filters default-off skills from prepared inspection and rejects invalid skillStates', async () => {
  const validRoot = path.join(temporary, 'skill-states-valid');
  await fs.mkdir(path.join(validRoot, 'skills', 'available'), {
    recursive: true,
  });
  await fs.mkdir(path.join(validRoot, 'skills', 'opt-in'), { recursive: true });
  await fs.mkdir(path.join(validRoot, 'skills', 'implicit'), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(validRoot, 'qwen-extension.json'),
    JSON.stringify({
      name: 'states-suite',
      version: '1.0.0',
      skillStates: { available: true, 'opt-in': false },
    }),
  );
  await fs.writeFile(
    path.join(validRoot, 'skills', 'available', 'SKILL.md'),
    '---\nname: available\ndescription: Enabled skill\n---\nAvailable body.',
  );
  await fs.writeFile(
    path.join(validRoot, 'skills', 'opt-in', 'SKILL.md'),
    [
      '---',
      'name: opt-in',
      'description: Disabled skill',
      'allowedTools:',
      '  - Bash(git status)',
      '---',
      'Opt-in body.',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(validRoot, 'skills', 'implicit', 'SKILL.md'),
    '---\nname: implicit\ndescription: Unlisted skill\n---\nImplicit body.',
  );
  const validArchive = path.join(temporary, 'skill-states-valid.tar.gz');
  await tar.c({ gzip: true, cwd: validRoot, file: validArchive }, [
    'qwen-extension.json',
    'skills/available/SKILL.md',
    'skills/opt-in/SKILL.md',
    'skills/implicit/SKILL.md',
  ]);
  const validSource = await input(await fs.readFile(validArchive), 'extension');
  const validDestination = path.join(temporary, 'skill-states-valid-out');
  await fs.mkdir(validDestination);
  const prepared = await prepareManagedPackageImport(
    validSource.file,
    validSource.metadata,
    { destination: validDestination },
  );
  expect(prepared.manifest.components).toContain('skills');
  expect(prepared.inspection.skills).toEqual([
    { name: 'states-suite:available', description: 'Enabled skill' },
    { name: 'states-suite:implicit', description: 'Unlisted skill' },
  ]);
  expect(prepared.inspection.files).toContain('skills/opt-in/SKILL.md');

  const invalidRoot = path.join(temporary, 'skill-states-invalid');
  await fs.mkdir(path.join(invalidRoot, 'skills', 'available'), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(invalidRoot, 'qwen-extension.json'),
    JSON.stringify({
      name: 'states-bad',
      version: '1.0.0',
      skillStates: { available: 'false' },
    }),
  );
  await fs.writeFile(
    path.join(invalidRoot, 'skills', 'available', 'SKILL.md'),
    '---\nname: available\ndescription: Enabled skill\n---\nAvailable body.',
  );
  const invalidArchive = path.join(temporary, 'skill-states-invalid.tar.gz');
  await tar.c({ gzip: true, cwd: invalidRoot, file: invalidArchive }, [
    'qwen-extension.json',
    'skills/available/SKILL.md',
  ]);
  const invalidSource = await input(
    await fs.readFile(invalidArchive),
    'extension',
  );
  const invalidDestination = path.join(temporary, 'skill-states-invalid-out');
  await fs.mkdir(invalidDestination);
  await expect(
    prepareManagedPackageImport(invalidSource.file, invalidSource.metadata, {
      destination: invalidDestination,
    }),
  ).rejects.toThrow('skillStates:');
});
