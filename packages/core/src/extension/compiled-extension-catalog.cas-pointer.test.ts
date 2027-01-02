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

  it('scans <cas>/skills (filtering install artifacts) and derives hooks/MCP server keys when index omits or nulls them', async () => {
    const casA = path.join(casRoot, SHA_A);
    fs.mkdirSync(path.join(casA, 'hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(casA, 'qwen-extension.json'),
      JSON.stringify({
        name: 'alpha',
        version: '1.2.3',
        // Ignored to stay 1:1 with ExtensionManager (which always scans <ext>/skills).
        skills: '${extensionPath}/../ignored-custom-skills',
        mcpServers: {
          liveOnly: { command: '${extensionPath}/bin/live' },
          secondServer: { httpUrl: 'https://example.invalid/mcp' },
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
    ]);
    expect(alpha.extension.skillsDiscoveryHasErrors).toBeUndefined();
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

    // MCP server names derived from qwen-extension.json with empty static schema arrays.
    expect(cat.getStaticToolSchemas('alpha', 'liveOnly')).toEqual([]);
    expect(cat.getStaticToolSchemas('alpha', 'secondServer')).toEqual([]);
    expect(cat.getStaticToolSchemas('alpha', 'missing')).toBeUndefined();

    // End-to-end hydration into ExtensionManager + SkillManager matches disk load.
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
    ]);
  });

  it('skips malformed SKILL.md with skillsDiscoveryHasErrors parity while rejecting symlinked skills dir/subdir/file', () => {
    const casA = path.join(casRoot, SHA_A);
    fs.mkdirSync(path.join(casA, 'skills', 'broken-skill'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(casA, 'qwen-extension.json'),
      JSON.stringify({ name: 'partial-skills', version: '1.0.0' }),
    );
    writeSkill(path.join(casA, 'skills'), 'valid-skill');
    // Malformed SKILL.md (missing YAML frontmatter) must NOT fail the whole index reload.
    fs.writeFileSync(
      path.join(casA, 'skills', 'broken-skill', 'SKILL.md'),
      'no frontmatter here',
    );

    const cat = new SharedCompiledExtensionCatalog();
    const snap = cat.loadFromFile(
      writeIdx('partial-broken-skill', [
        {
          name: 'partial-skills',
          version: '1.0.0',
          sha256: SHA_A,
          casPath: casA,
        },
      ]),
    );
    const ext = snap.extensionsByLowerName.get('partial-skills')!.extension;
    expect(ext.skills?.map((s) => s.name)).toEqual(['valid-skill']);
    expect(ext.skillsDiscoveryHasErrors).toBe(true);

    // Symlinked skill directory inside <cas>/skills -> CAS_CONTAINMENT_VIOLATION.
    const outsideSkill = path.join(root, 'outside-skill');
    writeSkill(root, 'outside-skill');
    const casSymDir = path.join(casRoot, SHA_B);
    fs.mkdirSync(path.join(casSymDir, 'skills'), { recursive: true });
    fs.writeFileSync(
      path.join(casSymDir, 'qwen-extension.json'),
      JSON.stringify({ name: 'symdir', version: '1.0.0' }),
    );
    fs.symlinkSync(outsideSkill, path.join(casSymDir, 'skills', 'evil-link'));
    expectCode(
      () =>
        cat.loadFromFile(
          writeIdx('symdir', [
            {
              name: 'symdir',
              version: '1.0.0',
              sha256: SHA_B,
              casPath: casSymDir,
            },
          ]),
        ),
      'CAS_CONTAINMENT_VIOLATION',
    );

    // Symlinked SKILL.md inside <cas>/skills/sub -> CAS_CONTAINMENT_VIOLATION.
    const casSymFile = path.join(casRoot, SHA_C);
    fs.mkdirSync(path.join(casSymFile, 'skills', 'sub'), { recursive: true });
    fs.writeFileSync(
      path.join(casSymFile, 'qwen-extension.json'),
      JSON.stringify({ name: 'symfile', version: '1.0.0' }),
    );
    fs.symlinkSync(
      path.join(outsideSkill, 'SKILL.md'),
      path.join(casSymFile, 'skills', 'sub', 'SKILL.md'),
    );
    expectCode(
      () =>
        cat.loadFromFile(
          writeIdx('symfile', [
            {
              name: 'symfile',
              version: '1.0.0',
              sha256: SHA_C,
              casPath: casSymFile,
            },
          ]),
        ),
      'CAS_CONTAINMENT_VIOLATION',
    );
  });
});
