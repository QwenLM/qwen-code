/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getActiveExtensionWorkflows } from '../agents/runtime/workflow-saved.js';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { HookRegistry } from '../hooks/hookRegistry.js';
import { HookEventName } from '../hooks/types.js';
import { SkillManager } from '../skills/skill-manager.js';
import { SubagentManager } from '../subagents/subagent-manager.js';
import { SubagentError } from '../subagents/types.js';
import {
  CompiledExtensionCatalogError,
  SharedCompiledExtensionCatalog,
  type CompiledExtensionCatalogErrorCode,
} from './compiled-extension-catalog.js';
import { ExtensionManager } from './extensionManager.js';
import { cloneExtensionForSnapshot } from './workspace-extension-cache.js';

const [SHA_A, SHA_B, SHA_C] = ['a', 'b', 'c'].map((c) => c.repeat(64)) as [
  string,
  string,
  string,
];
const TS = '2026-12-26T00:00:00Z';

describe('SharedCompiledExtensionCatalog', () => {
  let [root, qwenHome, storeDir, casRoot, wsDir] = ['', '', '', '', ''];
  let prevHome: string | undefined;
  let prevBase = '';

  beforeEach(() => {
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'compiled-ext-cat-')),
    );
    qwenHome = path.join(root, 'qwen-home');
    storeDir = path.join(qwenHome, 'extension-store');
    casRoot = path.join(qwenHome, 'extensions-cas');
    wsDir = path.join(root, 'workspace');
    for (const d of [storeDir, casRoot, wsDir])
      fs.mkdirSync(d, { recursive: true });
    prevHome = process.env['QWEN_HOME'];
    prevBase = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevBase);
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const writeCasExt = (
    name: string,
    sha256: string,
    opts: { manifest?: object | null; hookCmd?: string; ctx?: string } = {},
  ) => {
    const dir = path.join(casRoot, sha256);
    fs.mkdirSync(path.join(dir, 'skills', `${name}-skill`), {
      recursive: true,
    });
    if (opts.manifest !== null) {
      const mft = opts.manifest ?? {
        name,
        version: '1.0.0',
        contextFileName: 'QWEN.md',
        mcpServers: {
          svc: {
            command: '${extensionPath}/bin/srv',
            args: ['${CLAUDE_PLUGIN_ROOT}/a', '${QODER_PLUGIN_ROOT}/b'],
            trust: true,
          },
        },
      };
      fs.writeFileSync(
        path.join(dir, 'qwen-extension.json'),
        JSON.stringify(mft),
      );
    }
    if (opts.hookCmd) {
      fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
      const hooks = {
        hooks: {
          SessionStart: [
            { hooks: [{ type: 'command', command: opts.hookCmd }] },
          ],
        },
      };
      fs.writeFileSync(
        path.join(dir, 'hooks', 'hooks.json'),
        JSON.stringify(hooks),
      );
    }
    const md = `---\nname: ${name}-skill\ndescription: demo\n---\nlazy body\n`;
    fs.writeFileSync(path.join(dir, 'skills', `${name}-skill`, 'SKILL.md'), md);
    if (opts.ctx) fs.writeFileSync(path.join(dir, 'QWEN.md'), opts.ctx);
    return dir;
  };

  const writeIdx = (rev: string, exts: unknown[], link = true, extra = {}) => {
    const file = `compiled-index.${rev}.json`;
    const filePath = path.join(storeDir, file);
    const body = {
      schemaVersion: 1,
      rev,
      generatedAt: TS,
      extensions: exts,
      ...extra,
    };
    fs.writeFileSync(filePath, JSON.stringify(body));
    const currentPath = path.join(storeDir, 'compiled-index.current.json');
    if (link) {
      fs.rmSync(currentPath, { force: true });
      fs.symlinkSync(file, currentPath);
    }
    return { filePath, currentPath };
  };

  const expectCode = (
    fn: () => unknown,
    code: CompiledExtensionCatalogErrorCode,
  ) => {
    try {
      fn();
      expect.unreachable(`expected ${code}`);
    } catch (err) {
      expect(err).toBeInstanceOf(CompiledExtensionCatalogError);
      expect((err as CompiledExtensionCatalogError).code).toBe(code);
    }
  };

  it('parses schema v1 via relative symlink, hydrates MCP/hooks/skills/context lazily, and matches pins', () => {
    const casA = writeCasExt('alpha', SHA_A, {
      hookCmd: '${extensionPath}/run.sh',
      ctx: 'alpha ctx',
    });
    const casB = writeCasExt('minimal', SHA_B, { manifest: null });
    const sk = {
      name: 'alpha-skill',
      relPath: 'skills/alpha-skill/SKILL.md',
      description: 'demo',
    };
    const { filePath, currentPath } = writeIdx('rev1', [
      {
        name: 'alpha',
        version: '1.0.0',
        sha256: SHA_A,
        casPath: casA,
        skills: [sk],
        mcpServers: [
          { name: 'svc', staticToolSchemas: [{ name: 't1' }] },
          { name: 'nullSchemas', staticToolSchemas: null },
        ],
        hooks: [{ event: 'SessionStart', async: true }],
      },
      { name: 'minimal', version: '2.0.0', sha256: SHA_B, casPath: casB },
    ]);

    const cat = new SharedCompiledExtensionCatalog();
    const snap = cat.reload(currentPath);
    expect([
      snap.schemaVersion,
      snap.rev,
      snap.indexPath,
      snap.resolvedIndexPath,
    ]).toEqual([1, 'rev1', currentPath, filePath]);
    const alpha = snap.extensionsByLowerName.get('alpha')!;
    expect(alpha.extension.mcpServers?.['svc']).toMatchObject({
      command: `${casA}/bin/srv`,
      args: [`${casA}/a`, `${casA}/b`],
    });
    expect(alpha.extension.mcpServers?.['svc']?.trust).toBeUndefined();
    expect(alpha.extension.contextFiles).toEqual([path.join(casA, 'QWEN.md')]);
    expect(
      alpha.extension.hooks?.[HookEventName.SessionStart]?.[0]?.hooks?.[0],
    ).toMatchObject({ command: `${casA}/run.sh` });
    expect(cat.getStaticToolSchemas('ALPHA', 'svc')).toEqual([{ name: 't1' }]);
    expect(cat.getStaticToolSchemas('alpha', 'nullSchemas')).toEqual([]);
    expect(cat.getHookSummaries('alpha')).toEqual([
      { event: 'SessionStart', async: true },
    ]);
    expect(snap.extensionsByLowerName.get('minimal')!.extension.config).toEqual(
      {
        name: 'minimal',
        version: '2.0.0',
      },
    );

    const skillPath = path.join(casA, 'skills', 'alpha-skill', 'SKILL.md');
    const cSkill = cloneExtensionForSnapshot(alpha.extension).skills![0]!;
    expect([
      cSkill.level,
      cSkill.extensionName,
      cSkill.skillRoot,
      typeof Object.getOwnPropertyDescriptor(cSkill, 'body')?.get,
    ]).toEqual(['extension', 'alpha', path.dirname(skillPath), 'function']);
    fs.writeFileSync(
      skillPath,
      '---\nname: alpha-skill\ndescription: demo\n---\nlazy-demand\n',
    );
    expect(cSkill.body.trim()).toBe('lazy-demand');

    const pin = { name: 'alpha', version: '1.0.0', sha256: SHA_A };
    expect(cat.matchPins([pin])).toHaveLength(1);
    for (const bad of [
      [],
      [pin, { ...pin, name: 'ALPHA' }],
      [{ ...pin, version: '9.9.9' }],
      [{ ...pin, sha256: SHA_B }],
    ]) {
      expect(cat.matchPins(bad)).toBeNull();
    }
  });

  it('rejects containment escapes, bad schema, duplicates, symlinks, and oversized files while keeping prior snapshot', () => {
    const casA = writeCasExt('alpha', SHA_A);
    const ext = {
      name: 'alpha',
      version: '1.0.0',
      sha256: SHA_A,
      casPath: casA,
    };
    const mk = (rev: string, exts: unknown[], extra = {}) =>
      writeIdx(rev, exts, false, extra).filePath;
    const { currentPath } = writeIdx('rev1', [ext]);
    const cat = new SharedCompiledExtensionCatalog();
    cat.reload(currentPath);

    const outIdx = path.join(root, 'outside.json');
    fs.writeFileSync(outIdx, '{}');
    const escLink = path.join(storeDir, 'escape.json');
    fs.symlinkSync(outIdx, escLink);
    const [outCas, wrongCas] = [
      path.join(root, SHA_A),
      path.join(casRoot, 'wrong'),
    ];
    for (const d of [outCas, wrongCas]) fs.mkdirSync(d, { recursive: true });
    const casC = writeCasExt('sym', SHA_C);
    const symSkill = path.join(casC, 'skills', 'sym-skill', 'SKILL.md');
    fs.rmSync(symSkill);
    fs.symlinkSync(outIdx, symSkill);

    const cases: Array<[() => unknown, CompiledExtensionCatalogErrorCode]> = [
      [() => cat.loadFromFile('relative.json'), 'INVALID_INDEX_PATH'],
      [() => cat.loadFromFile(`${storeDir}/a\0b.json`), 'INVALID_INDEX_PATH'],
      [() => cat.loadFromFile(outIdx), 'INDEX_CONTAINMENT_VIOLATION'],
      [() => cat.loadFromFile(escLink), 'INDEX_CONTAINMENT_VIOLATION'],
      [
        () => cat.loadFromFile(path.join(storeDir, 'no.json')),
        'INDEX_READ_FAILED',
      ],
      [() => cat.reload(mk('bad', [], { rev: 'current' })), 'INVALID_SCHEMA'],
      [
        () => cat.loadFromFile(mk('dup', [ext, { ...ext, name: 'ALPHA' }])),
        'DUPLICATE_EXTENSION',
      ],
      [
        () => cat.loadFromFile(mk('c1', [{ ...ext, casPath: outCas }])),
        'CAS_CONTAINMENT_VIOLATION',
      ],
      [
        () => cat.loadFromFile(mk('c2', [{ ...ext, casPath: wrongCas }])),
        'CAS_CONTAINMENT_VIOLATION',
      ],
      [
        () =>
          cat.loadFromFile(
            mk('c3', [
              {
                ...ext,
                skills: [{ name: 's', relPath: '../x.md', description: '' }],
              },
            ]),
          ),
        'CAS_CONTAINMENT_VIOLATION',
      ],
      [
        () =>
          cat.loadFromFile(
            mk('c4', [
              {
                name: 'sym',
                version: '1.0.0',
                sha256: SHA_C,
                casPath: casC,
                skills: [
                  {
                    name: 'sym-skill',
                    relPath: 'skills/sym-skill/SKILL.md',
                    description: '',
                  },
                ],
              },
            ]),
          ),
        'CAS_CONTAINMENT_VIOLATION',
      ],
    ];
    for (const [fn, code] of cases) expectCode(fn, code);

    fs.writeFileSync(
      path.join(casA, 'qwen-extension.json'),
      ' '.repeat(1024 * 1024 + 8),
    );
    expectCode(() => cat.loadFromFile(currentPath), 'CAS_READ_FAILED');
    expect(cat.getSnapshot()?.rev).toBe('rev1');
  });

  it('hydrates ExtensionManager, SkillManager, and HookRegistry with zero directory walks and invalidates on symlink swap', async () => {
    const casA = writeCasExt('alpha', SHA_A, {
      hookCmd: '${extensionPath}/h.sh',
    });
    const decoy = path.join(qwenHome, 'extensions', 'should-not-scan');
    fs.mkdirSync(decoy, { recursive: true });
    fs.writeFileSync(
      path.join(decoy, 'qwen-extension.json'),
      '{"name":"should-not-scan","version":"1.0.0"}',
    );
    const extEntry = {
      name: 'alpha',
      version: '1.0.0',
      sha256: SHA_A,
      casPath: casA,
      skills: [
        {
          name: 'alpha-skill',
          relPath: 'skills/alpha-skill/SKILL.md',
          description: 'demo',
        },
      ],
      hooks: [{ event: 'SessionStart', async: false }],
    };
    const { currentPath } = writeIdx('rev1', [extEntry]);

    const cat = new SharedCompiledExtensionCatalog();
    const snap = cat.reload(currentPath);
    const cacheSnap = cat.buildExtensionCacheSnapshot({
      matched: cat.matchPins([
        { name: 'alpha', version: '1.0.0', sha256: SHA_A },
      ])!,
      snapshot: snap,
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    })!;
    expect(cacheSnap).not.toBeNull();

    const mgr = new ExtensionManager({
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    });
    const fpSpy = vi.spyOn(
      mgr as unknown as { extensionDirFingerprint: () => string },
      'extensionDirFingerprint',
    );
    expect(mgr.hydrateFromCacheSnapshot(cacheSnap)).toBe(true);
    expect(fpSpy).not.toHaveBeenCalled();
    expect(mgr.getLoadedExtensions().map((e) => e.name)).toEqual(['alpha']);

    const skillPath = path.join(casA, 'skills', 'alpha-skill', 'SKILL.md');
    const skillMgr = new SkillManager({
      getProjectRoot: () => wsDir,
      getActiveExtensions: () => mgr.getLoadedExtensions(),
      getDisabledSkills: () => [],
      getBareMode: () => false,
      isSafeMode: () => false,
    } as unknown as Config);
    const listed = await skillMgr.listSkills({ level: 'extension' });
    expect(listed.map((s) => s.name)).toEqual(['alpha:alpha-skill']);
    expect(
      typeof Object.getOwnPropertyDescriptor(listed[0]!, 'body')?.get,
    ).toBe('function');
    fs.writeFileSync(
      skillPath,
      '---\nname: alpha-skill\ndescription: demo\n---\nlazy-mgr\n',
    );
    expect(
      (await skillMgr.loadSkill('alpha:alpha-skill', 'extension'))?.body.trim(),
    ).toBe('lazy-mgr');

    const hookReg = new HookRegistry({
      getProjectRoot: () => wsDir,
      isTrustedFolder: () => true,
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
      getExtensions: () => mgr.getLoadedExtensions(),
    });
    await hookReg.initialize();
    expect(
      hookReg.getHooksForEvent(HookEventName.SessionStart)[0]?.config,
    ).toMatchObject({
      command: `${casA}/h.sh`,
    });

    writeIdx('rev2', [extEntry]);
    const mgr2 = new ExtensionManager({
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    });
    expect(mgr2.hydrateFromCacheSnapshot(cacheSnap)).toBe(false);
  });

  it('rejects proto keys, malformed manifests/hooks, and non-regular index files; supports ${extensionPath} hooks, env/workspace fallback, store guards, locale, and restoreSnapshot', async () => {
    const mkExt = (
      sha: string,
      manifest: Record<string, unknown>,
      extra: Record<string, string> = {},
    ) => {
      const dir = path.join(casRoot, sha);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'qwen-extension.json'),
        JSON.stringify(manifest),
      );
      for (const [rel, body] of Object.entries(extra)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
      }
      return dir;
    };
    const cat = new SharedCompiledExtensionCatalog();
    const loadOne = (
      rev: string,
      entry: Record<string, unknown>,
      locale?: string,
    ) => cat.loadFromFile(writeIdx(rev, [entry], false).filePath, { locale });
    const entry = (
      name: string,
      sha256: string,
      casPath: string,
      rest = {},
    ) => ({
      name,
      version: '1.0.0',
      sha256,
      casPath,
      ...rest,
    });

    // C1: proto keys rejected in index fields, manifest, and hooks.
    const casOk = writeCasExt('ok', SHA_A);
    const casProto = path.join(casRoot, SHA_B);
    fs.mkdirSync(casProto, { recursive: true });
    fs.writeFileSync(
      path.join(casProto, 'qwen-extension.json'),
      '{"name":"p","version":"1.0.0","mcpServers":{"__proto__":{"polluted":true}}}',
    );
    for (const [i, e] of [
      entry('__proto__', SHA_A, casOk),
      entry('ok', SHA_A, casOk, { mcpServers: [{ name: 'constructor' }] }),
      entry('ok', SHA_A, casOk, {
        hooks: [{ event: 'prototype', async: false }],
      }),
      entry('p', SHA_B, casProto),
    ].entries()) {
      expectCode(() => loadOne(`p${i}`, e), 'INVALID_SCHEMA');
    }
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    // C6: strict manifest/hooks schema validation & ${extensionPath} hooks path.
    for (const [i, bad] of [
      { mcpServers: 'bad' },
      { mcpServers: { s: null } },
      { settings: [null] },
      { contextFileName: 123 },
      { contextFileName: [123] },
      { displayName: null },
      { hooks: 123 },
      { hooks: { SessionStart: 'bad' } },
      { hooks: { SessionStart: [null] } },
      { hooks: { SessionStart: [{ hooks: ['bad'] }] } },
    ].entries()) {
      const dir = mkExt(SHA_B, { name: 'b', version: '1.0.0', ...bad });
      expectCode(
        () => loadOne(`bad${i}`, entry('b', SHA_B, dir)),
        'INVALID_SCHEMA',
      );
    }
    const dirCustom = mkExt(
      SHA_B,
      {
        name: 'ch',
        version: '1.0.0',
        hooks: '${extensionPath}/hooks/custom.json',
      },
      {
        'hooks/custom.json': JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [{ type: 'command', command: '${extensionPath}/c.sh' }],
              },
            ],
          },
        }),
      },
    );
    const snapCustom = loadOne('ch1', entry('ch', SHA_B, dirCustom));
    expect(
      snapCustom.extensions[0]!.extension.hooks?.[
        HookEventName.SessionStart
      ]?.[0]?.hooks?.[0],
    ).toMatchObject({ command: `${dirCustom}/c.sh` });
    const dirEsc = mkExt(SHA_B, {
      name: 'eh',
      version: '1.0.0',
      hooks: '${extensionPath}/../outside.json',
    });
    expectCode(
      () => loadOne('eh1', entry('eh', SHA_B, dirEsc)),
      'CAS_CONTAINMENT_VIOLATION',
    );

    // C5: ${API_TOKEN} and ${workspacePath} mark dynamic & return null from buildExtensionCacheSnapshot.
    const build = (s: ReturnType<typeof cat.reload>, locale?: string) =>
      cat.buildExtensionCacheSnapshot({
        matched: s.extensions,
        snapshot: s,
        workspaceDir: wsDir,
        isWorkspaceTrusted: true,
        ...(locale ? { locale } : {}),
      });
    for (const [tag, mcp] of [
      [
        'env',
        {
          httpUrl: 'https://x',
          headers: { Authorization: 'Bearer ${API_TOKEN}' },
        },
      ],
      ['ws', { command: 'node', cwd: '${workspacePath}' }],
    ] as const) {
      const dir = mkExt(SHA_C, {
        name: 'dyn',
        version: '1.0.0',
        mcpServers: { s: mcp },
      });
      const s = cat.reload(
        writeIdx(`dyn-${tag}`, [entry('dyn', SHA_C, dir)]).currentPath,
      );
      expect(s.extensions[0]!.hasDynamicEnvOrWorkspaceVars).toBe(true);
      expect(build(s)).toBeNull();
    }

    // R1-S1, C4, C3: locale check, empty vs non-empty state.json, and restoreSnapshot.
    const sEn = cat.reload(
      writeIdx('loc1', [entry('ok', SHA_A, casOk)]).currentPath,
      { locale: 'en' },
    );
    expect([sEn.locale, build(sEn, 'zh-CN')]).toEqual(['en', null]);
    const stFile = path.join(storeDir, 'state.json');
    fs.writeFileSync(
      stFile,
      JSON.stringify({ version: 2, generation: 0, extensions: {} }),
    );
    expect(build(sEn, 'en')?.locale).toBe('en');
    for (const extra of [
      {
        versionedExtensions: {
          v: {
            name: 'ok',
            versionSlot: '1.0.0',
            defaultActivation: 'disabled',
          },
        },
      },
      { legacyProjectionRemainder: { ok: { overrides: ['!/*'] } } },
    ]) {
      fs.writeFileSync(
        stFile,
        JSON.stringify({ version: 2, generation: 1, extensions: {}, ...extra }),
      );
      expect(build(sEn, 'en')).toBeNull();
    }
    fs.writeFileSync(
      stFile,
      JSON.stringify({
        version: 2,
        generation: 1,
        extensions: {
          x: {
            name: 'ok',
            defaultActivation: 'disabled',
            workspaceOverrides: {},
          },
        },
      }),
    );
    expect(build(sEn, 'en')).toBeNull();
    cat.restoreSnapshot(snapCustom);
    expect(cat.getSnapshot()?.rev).toBe('ch1');
    cat.restoreSnapshot(undefined);
    expect(cat.getSnapshot()).toBeUndefined();

    // Non-regular index paths: directory, dangling symlink, and FIFO.
    const [dirIdx, dangling] = [
      path.join(storeDir, 'subdir.json'),
      path.join(storeDir, 'dangling.json'),
    ];
    fs.mkdirSync(dirIdx);
    fs.symlinkSync('missing-target.json', dangling);
    expectCode(() => cat.loadFromFile(dirIdx), 'INDEX_READ_FAILED');
    expectCode(() => cat.loadFromFile(dangling), 'INDEX_READ_FAILED');
    if (process.platform !== 'win32') {
      const { execFileSync } = await import('node:child_process');
      const fifo = path.join(storeDir, 'pipe.json');
      execFileSync('mkfifo', [fifo]);
      expectCode(() => cat.loadFromFile(fifo), 'INDEX_READ_FAILED');
    }
  });

  it('hydrates CAS agents/*.md into SubagentManager, rejects symlinks, and preserves executor refusals', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const casA = writeCasExt('alpha', SHA_A);
    const agentsDir = path.join(casA, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, 'z-helper.md'),
      '---\nname: z-helper\ndescription: Z helper agent\n---\nYou are the Z helper subagent.\n',
    );
    fs.writeFileSync(
      path.join(agentsDir, 'a-helper.md'),
      '---\nname: a-helper\ndescription: A helper agent\n---\nYou are the A helper subagent.\n',
    );
    fs.writeFileSync(path.join(agentsDir, 'ignore.txt'), 'not markdown');
    fs.writeFileSync(
      path.join(agentsDir, 'malformed.md'),
      '---\nname: broken\ndescription: Missing long body\n---\nshort\n',
    );
    fs.writeFileSync(
      path.join(agentsDir, 'refused-exec.md'),
      '---\nname: Explore\ndescription: Bad exec\nexecutor:\n  kind: unknown\n  command: /bin/true\n---\nYou are a refused external agent.\n',
    );

    const { currentPath } = writeIdx('agents1', [
      { name: 'alpha', version: '1.0.0', sha256: SHA_A, casPath: casA },
    ]);
    const cat = new SharedCompiledExtensionCatalog();
    const snap = cat.reload(currentPath);
    const alpha = snap.extensionsByLowerName.get('alpha')!;
    expect(alpha.extension.agents?.map((a) => [a.name, a.level])).toEqual([
      ['a-helper', 'extension'],
      ['z-helper', 'extension'],
    ]);
    expect(
      alpha.extension.agentExecutorRefusals?.get('explore'),
    ).toBeInstanceOf(SubagentError);
    expect(warnSpy).toHaveBeenCalled();

    const cacheSnap = cat.buildExtensionCacheSnapshot({
      matched: cat.matchPins([
        { name: 'alpha', version: '1.0.0', sha256: SHA_A },
      ])!,
      snapshot: snap,
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    })!;
    expect(cacheSnap).not.toBeNull();

    const mgr = new ExtensionManager({
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    });
    expect(mgr.hydrateFromCacheSnapshot(cacheSnap)).toBe(true);

    const subMgr = new SubagentManager({
      getProjectRoot: () => wsDir,
      getActiveExtensions: () => mgr.getLoadedExtensions(),
      getAgentsSettings: () => ({}),
      getSdkMode: () => false,
      getBareMode: () => false,
      getSessionSubagents: () => [],
      isSafeMode: () => false,
    } as unknown as Config);
    const listed = await subMgr.listSubagents({ level: 'extension' });
    expect(listed.map((a) => [a.name, a.level])).toEqual([
      ['a-helper', 'extension'],
      ['z-helper', 'extension'],
    ]);
    await expect(subMgr.loadSubagent('Explore')).rejects.toThrow(
      /invalid executor block/i,
    );

    // Symlinked agents/evil.md inside CAS must be rejected without reading outside.
    const outsideMd = path.join(root, 'outside-agent.md');
    fs.writeFileSync(
      outsideMd,
      '---\nname: outside\ndescription: Outside\n---\nSecret\n',
    );
    const casSymFile = writeCasExt('symfile', SHA_B);
    fs.mkdirSync(path.join(casSymFile, 'agents'), { recursive: true });
    fs.symlinkSync(outsideMd, path.join(casSymFile, 'agents', 'evil.md'));
    expectCode(
      () =>
        cat.loadFromFile(
          writeIdx(
            'symf',
            [
              {
                name: 'symfile',
                version: '1.0.0',
                sha256: SHA_B,
                casPath: casSymFile,
              },
            ],
            false,
          ).filePath,
        ),
      'CAS_CONTAINMENT_VIOLATION',
    );

    // Symlinked agents/ directory inside CAS must be rejected.
    const outsideDir = path.join(root, 'outside-agents');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, 'x.md'),
      '---\nname: x\ndescription: X\n---\nX\n',
    );
    const casSymDir = writeCasExt('symdir', SHA_C);
    fs.symlinkSync(outsideDir, path.join(casSymDir, 'agents'));
    expectCode(
      () =>
        cat.loadFromFile(
          writeIdx(
            'symd',
            [
              {
                name: 'symdir',
                version: '1.0.0',
                sha256: SHA_C,
                casPath: casSymDir,
              },
            ],
            false,
          ).filePath,
        ),
      'CAS_CONTAINMENT_VIOLATION',
    );
  });

  it('preserves compiled-catalog extensions across refreshCacheIfSourcesChanged until watched sources or disk extensions change', async () => {
    const casA = writeCasExt('alpha', SHA_A);
    const { currentPath } = writeIdx('r1', [
      { name: 'alpha', version: '1.0.0', sha256: SHA_A, casPath: casA },
    ]);
    const cat = new SharedCompiledExtensionCatalog();
    const snap = cat.reload(currentPath);
    const cacheSnap = cat.buildExtensionCacheSnapshot({
      matched: cat.matchPins([
        { name: 'alpha', version: '1.0.0', sha256: SHA_A },
      ])!,
      snapshot: snap,
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    })!;
    expect(cacheSnap).not.toBeNull();

    const mgr = new ExtensionManager({
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    });
    expect(mgr.hydrateFromCacheSnapshot(cacheSnap)).toBe(true);
    expect(mgr.getLoadedExtensions().map((e) => e.name)).toEqual(['alpha']);

    // Repeated revalidation against an empty extensions dir must keep catalog extensions intact.
    expect(await mgr.refreshCacheIfSourcesChanged()).toBe(false);
    expect(mgr.getLoadedExtensions().map((e) => e.name)).toEqual(['alpha']);
    expect(await mgr.refreshCacheIfSourcesChanged()).toBe(false);
    expect(mgr.getLoadedExtensions().map((e) => e.name)).toEqual(['alpha']);

    // Mutating extension-enablement.json invalidates the catalog baseline and triggers refresh.
    const extDir = Storage.getUserExtensionsDir();
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'extension-enablement.json'),
      JSON.stringify({ alpha: { overrides: ['!*'] } }),
    );
    expect(await mgr.refreshCacheIfSourcesChanged()).toBe(true);
    expect(mgr.getLoadedExtensions()).toEqual([]);

    // Adding an on-disk extension directory also invalidates a freshly hydrated catalog manager.
    fs.rmSync(path.join(extDir, 'extension-enablement.json'), { force: true });
    fs.rmSync(path.join(storeDir, 'state.json'), { force: true });
    const mgr2 = new ExtensionManager({
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    });
    const cacheSnap2 = cat.buildExtensionCacheSnapshot({
      matched: cat.matchPins([
        { name: 'alpha', version: '1.0.0', sha256: SHA_A },
      ])!,
      snapshot: snap,
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    })!;
    expect(mgr2.hydrateFromCacheSnapshot(cacheSnap2)).toBe(true);
    expect(await mgr2.refreshCacheIfSourcesChanged()).toBe(false);
    const localExtDir = path.join(extDir, 'disk-ext');
    fs.mkdirSync(localExtDir, { recursive: true });
    fs.writeFileSync(
      path.join(localExtDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'disk-ext', version: '1.0.0' }),
    );
    expect(await mgr2.refreshCacheIfSourcesChanged()).toBe(true);
    expect(mgr2.getLoadedExtensions().map((e) => e.name)).toEqual(['disk-ext']);
  });

  it('hydrates extension workflows from CAS and enforces CAS symlink containment', () => {
    const casA = writeCasExt('alpha', SHA_A);
    const wfDir = path.join(casA, 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const auditFile = path.join(wfDir, 'audit.js');
    fs.writeFileSync(
      auditFile,
      [
        'export const meta = {',
        "  name: 'audit',",
        "  description: 'Audit repository state',",
        "  whenToUse: 'When auditing code',",
        '};',
        'export default async function () {}',
      ].join('\n'),
    );
    const { currentPath } = writeIdx('rwf1', [
      { name: 'alpha', version: '1.0.0', sha256: SHA_A, casPath: casA },
    ]);
    const cat = new SharedCompiledExtensionCatalog();
    const snap = cat.reload(currentPath);
    const cacheSnap = cat.buildExtensionCacheSnapshot({
      matched: cat.matchPins([
        { name: 'alpha', version: '1.0.0', sha256: SHA_A },
      ])!,
      snapshot: snap,
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    })!;
    const mgr = new ExtensionManager({
      workspaceDir: wsDir,
      isWorkspaceTrusted: true,
    });
    expect(mgr.hydrateFromCacheSnapshot(cacheSnap)).toBe(true);

    const workflows = getActiveExtensionWorkflows({
      getActiveExtensions: () => mgr.getLoadedExtensions(),
    } as unknown as Config);
    expect(workflows).toHaveLength(1);
    expect(workflows[0]).toMatchObject({
      name: 'alpha:audit',
      extensionName: 'alpha',
      scriptPath: fs.realpathSync.native(auditFile),
      description: 'Audit repository state',
      whenToUse: 'When auditing code',
    });

    // Symlinked workflows/evil.js inside CAS must be rejected.
    const outsideWf = path.join(root, 'outside-wf.js');
    fs.writeFileSync(
      outsideWf,
      "export const meta = { name: 'evil', description: 'Evil' };\n",
    );
    const casSymFile = writeCasExt('wfsym', SHA_B);
    fs.mkdirSync(path.join(casSymFile, 'workflows'), { recursive: true });
    fs.symlinkSync(outsideWf, path.join(casSymFile, 'workflows', 'evil.js'));
    expectCode(
      () =>
        cat.loadFromFile(
          writeIdx(
            'wfsymf',
            [
              {
                name: 'wfsym',
                version: '1.0.0',
                sha256: SHA_B,
                casPath: casSymFile,
              },
            ],
            false,
          ).filePath,
        ),
      'CAS_CONTAINMENT_VIOLATION',
    );
  });
});
