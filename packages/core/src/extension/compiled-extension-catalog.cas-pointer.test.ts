/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { HookEventName } from '../hooks/types.js';
import { SkillManager } from '../skills/skill-manager.js';
import {
  CompiledExtensionCatalogError,
  SharedCompiledExtensionCatalog,
  type CompiledExtensionCatalogErrorCode,
} from './compiled-extension-catalog.js';
import { ExtensionManager } from './extensionManager.js';

const [SHA_A, SHA_B, SHA_C] = ['a', 'b', 'c'].map((c) => c.repeat(64)) as [
  string,
  string,
  string,
];
const TS = '2026-12-28T00:00:00Z';

describe('SharedCompiledExtensionCatalog pure CAS-pointer hydration', () => {
  let [root, qwenHome, storeDir, casRoot, wsDir] = ['', '', '', '', ''];
  let prevHome: string | undefined;
  let prevBase = '';

  beforeEach(() => {
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'compiled-ext-cas-ptr-')),
    );
    qwenHome = path.join(root, 'qwen-home');
    storeDir = path.join(qwenHome, 'extension-store');
    casRoot = path.join(qwenHome, 'extensions-cas');
    wsDir = path.join(root, 'workspace');
    for (const d of [storeDir, casRoot, wsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    prevHome = process.env['QWEN_HOME'];
    prevBase = Storage.getRuntimeBaseDir();
    process.env['QWEN_HOME'] = qwenHome;
    Storage.setRuntimeBaseDir(qwenHome);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(prevBase);
    if (prevHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const writeSkill = (dir: string, slug: string, body = 'body text') => {
    const skillDir = path.join(dir, slug);
    fs.mkdirSync(skillDir, { recursive: true });
    const file = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(
      file,
      `---\nname: ${slug}\ndescription: ${slug} description\n---\n${body}\n`,
    );
    return file;
  };

  const writeIdx = (rev: string, exts: unknown[]) => {
    const filePath = path.join(storeDir, `compiled-index.${rev}.json`);
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        rev,
        generatedAt: TS,
        extensions: exts,
      }),
    );
    return filePath;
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

  it('parses skills (filtering install artifacts), hooks, and MCP servers directly from casPath when index omits them', async () => {
    const casA = path.join(casRoot, SHA_A);
    fs.mkdirSync(path.join(casA, 'hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(casA, 'qwen-extension.json'),
      JSON.stringify({
        name: 'alpha',
        version: '1.2.3',
        skills: ['skills', '${extensionPath}/extra-skills'],
        mcpServers: {
          liveOnly: { command: '${extensionPath}/bin/live' },
          withSchemas: {
            command: '${extensionPath}/bin/static',
            staticToolSchemas: [{ name: 'query_db', description: 'Run SQL' }],
          },
          withTools: {
            command: '${extensionPath}/bin/tools',
            tools: [{ name: 'ping' }],
          },
          withStringTools: {
            command: '${extensionPath}/bin/str',
            tools: ['not-a-schema-object'],
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(casA, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: '${extensionPath}/async.sh',
                  async: true,
                },
                { type: 'command', command: '${extensionPath}/sync.sh' },
              ],
            },
          ],
          PreToolUse: [
            {
              hooks: [{ type: 'http', url: 'https://example.invalid/hook' }],
            },
          ],
        },
      }),
    );

    const skillsDir = path.join(casA, 'skills');
    const alphaFile = writeSkill(skillsDir, 'alpha-skill', 'initial body');
    // Legitimate dir containing `.backup-` without `-<pid>-<ts>` suffix must load.
    writeSkill(skillsDir, 'db.backup-2024', 'legit backup skill');
    // Transient install artifacts must be skipped.
    writeSkill(skillsDir, 'alpha-skill.backup-12345-1753901234567', 'stale');
    writeSkill(skillsDir, 'new-skill.installing-12345-1753901234568', 'tmp');
    // Non-skill subdirectory without SKILL.md and plain file must be ignored cleanly.
    fs.mkdirSync(path.join(skillsDir, 'empty-dir'), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, 'README.md'), 'ignore');
    // Extra declared skills dir via `${extensionPath}` variable expansion.
    writeSkill(path.join(casA, 'extra-skills'), 'extra-skill', 'extra body');

    const idxPath = writeIdx('cas-ptr-1', [
      // Pure CAS pointer entry — omitted or null skills/mcpServers/hooks derive from CAS.
      {
        name: 'alpha',
        version: '1.2.3',
        sha256: SHA_A,
        casPath: casA,
        skills: null,
        mcpServers: null,
        hooks: null,
      },
    ]);

    const cat = new SharedCompiledExtensionCatalog();
    const snap = cat.reload(idxPath);
    const alpha = snap.extensionsByLowerName.get('alpha')!;

    expect(alpha.extension.skills?.map((s) => s.name)).toEqual([
      'alpha-skill',
      'db.backup-2024',
      'extra-skill',
    ]);
    for (const sk of alpha.extension.skills ?? []) {
      expect(sk.level).toBe('extension');
      expect(sk.extensionName).toBe('alpha');
      expect(typeof Object.getOwnPropertyDescriptor(sk, 'body')?.get).toBe(
        'function',
      );
    }
    // Verify lazy body reads from disk on demand.
    fs.writeFileSync(
      alphaFile,
      '---\nname: alpha-skill\ndescription: alpha-skill description\n---\nupdated body\n',
    );
    expect(alpha.extension.skills?.[0]?.body.trim()).toBe('updated body');

    // Hook summaries derived directly from loaded hooks/hooks.json.
    expect(cat.getHookSummaries('alpha')).toEqual([
      { event: HookEventName.SessionStart, async: true },
      { event: HookEventName.SessionStart, async: false },
      { event: HookEventName.PreToolUse, async: false },
    ]);

    // MCP server entries and optional static schemas derived from qwen-extension.json.
    expect(cat.getStaticToolSchemas('alpha', 'liveOnly')).toEqual([]);
    expect(cat.getStaticToolSchemas('alpha', 'withSchemas')).toEqual([
      { name: 'query_db', description: 'Run SQL' },
    ]);
    expect(cat.getStaticToolSchemas('alpha', 'withTools')).toEqual([
      { name: 'ping' },
    ]);
    expect(cat.getStaticToolSchemas('alpha', 'withStringTools')).toEqual([]);

    // End-to-end hydration into ExtensionManager + SkillManager works seamlessly.
    const cacheSnap = cat.buildExtensionCacheSnapshot({
      matched: cat.matchPins([
        { name: 'alpha', version: '1.2.3', sha256: SHA_A },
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

    const skillMgr = new SkillManager({
      getProjectRoot: () => wsDir,
      getActiveExtensions: () => mgr.getLoadedExtensions(),
      getDisabledSkills: () => [],
      getBareMode: () => false,
      isSafeMode: () => false,
    } as unknown as Config);
    const listed = await skillMgr.listSkills({ level: 'extension' });
    expect(listed.map((s) => s.name).sort()).toEqual([
      'alpha:alpha-skill',
      'alpha:db.backup-2024',
      'alpha:extra-skill',
    ]);
  });

  it('defaults to skills/ when config.skills is omitted, supports direct skill directory, and enforces CAS containment', () => {
    const casA = path.join(casRoot, SHA_A);
    fs.mkdirSync(casA, { recursive: true });
    fs.writeFileSync(
      path.join(casA, 'qwen-extension.json'),
      JSON.stringify({ name: 'default-skills', version: '1.0.0' }),
    );
    writeSkill(path.join(casA, 'skills'), 'auto-skill');

    const casB = path.join(casRoot, SHA_B);
    fs.mkdirSync(casB, { recursive: true });
    fs.writeFileSync(
      path.join(casB, 'qwen-extension.json'),
      JSON.stringify({
        name: 'direct-skill',
        version: '1.0.0',
        skills: '${extensionPath}/single-skill',
      }),
    );
    writeSkill(casB, 'single-skill');

    const cat = new SharedCompiledExtensionCatalog();
    const snap = cat.loadFromFile(
      writeIdx('default-and-direct', [
        {
          name: 'default-skills',
          version: '1.0.0',
          sha256: SHA_A,
          casPath: casA,
        },
        {
          name: 'direct-skill',
          version: '1.0.0',
          sha256: SHA_B,
          casPath: casB,
        },
      ]),
    );
    expect(
      snap.extensionsByLowerName
        .get('default-skills')
        ?.extension.skills?.map((s) => s.name),
    ).toEqual(['auto-skill']);
    expect(
      snap.extensionsByLowerName
        .get('direct-skill')
        ?.extension.skills?.map((s) => s.name),
    ).toEqual(['single-skill']);

    // Path escape in config.skills -> CAS_CONTAINMENT_VIOLATION.
    const casEsc = path.join(casRoot, SHA_C);
    fs.mkdirSync(casEsc, { recursive: true });
    fs.writeFileSync(
      path.join(casEsc, 'qwen-extension.json'),
      JSON.stringify({
        name: 'escape',
        version: '1.0.0',
        skills: '${extensionPath}/../outside',
      }),
    );
    expectCode(
      () =>
        cat.loadFromFile(
          writeIdx('esc', [
            {
              name: 'escape',
              version: '1.0.0',
              sha256: SHA_C,
              casPath: casEsc,
            },
          ]),
        ),
      'CAS_CONTAINMENT_VIOLATION',
    );

    // Symlinked skill directory inside skills/ -> CAS_CONTAINMENT_VIOLATION.
    const outsideSkill = path.join(root, 'outside-skill');
    writeSkill(root, 'outside-skill');
    fs.writeFileSync(
      path.join(casEsc, 'qwen-extension.json'),
      JSON.stringify({ name: 'symdir', version: '1.0.0' }),
    );
    fs.mkdirSync(path.join(casEsc, 'skills'), { recursive: true });
    fs.symlinkSync(outsideSkill, path.join(casEsc, 'skills', 'evil-link'));
    expectCode(
      () =>
        cat.loadFromFile(
          writeIdx('symdir', [
            {
              name: 'symdir',
              version: '1.0.0',
              sha256: SHA_C,
              casPath: casEsc,
            },
          ]),
        ),
      'CAS_CONTAINMENT_VIOLATION',
    );
  });
});
