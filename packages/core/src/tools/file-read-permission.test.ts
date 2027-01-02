/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { evaluatePermissionFlow } from '../core/permissionFlow.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
} from '../memory/paths.js';
import { SkillManager } from '../skills/skill-manager.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  getFileReadDefaultPermission,
  getSearchDefaultPermission,
  resolveAuthorizedGlobSearchDir,
} from './file-read-permission.js';
import { GlobTool } from './glob.js';
import { GrepTool } from './grep.js';
import { LSTool } from './ls.js';
import { RipGrepTool } from './ripGrep.js';
import { ToolNames } from './tool-names.js';

const skipOnWindows = process.platform === 'win32';

/**
 * Layout built once for the whole suite. The temp base is realpath'd up front
 * so assertions do not depend on macOS resolving `/var` to `/private/var`
 * partway through a comparison.
 */
interface Layout {
  base: string;
  workspace: string;
  projectTempDir: string;
  projectDir: string;
  globalTempDir: string;
  userSkillsDir: string;
  userExtensionsDir: string;
  plansDir: string;
  userWorkflowsDir: string;
  workflowRunsDir: string;
  memoryBaseDir: string;
  /** Outside the workspace and outside every allow-listed root. */
  secretsDir: string;
  secretFile: string;
}

let layout: Layout;
let originalMemoryBaseDir: string | undefined;

interface CachedSkillEntry {
  level: string;
  name: string;
  skillRoot?: string;
  filePath: string;
}

function makeConfig(
  overrides: {
    plansDir?: string;
    validatedSkillRoots?: string[];
    cachedSkills?: CachedSkillEntry[];
    disabledSkillNames?: string[];
    skillManager?: 'throw' | 'null';
    onGetCachedSkills?: () => void;
  } = {},
): Config {
  const workspaceContext = new WorkspaceContext(layout.workspace);
  const cachedSkills: CachedSkillEntry[] =
    overrides.cachedSkills ??
    (overrides.validatedSkillRoots ?? []).map((skillRoot) => ({
      level: 'user',
      name: path.basename(skillRoot),
      skillRoot,
      filePath: path.join(skillRoot, 'SKILL.md'),
    }));
  return {
    getWorkspaceContext: () => workspaceContext,
    getTargetDir: () => layout.workspace,
    getFileService: () => new FileDiscoveryService(layout.workspace),
    getFileExclusions: () => ({ getGlobExcludes: () => [] }),
    getTruncateToolOutputLines: () => 100,
    getPlansDir: () => overrides.plansDir ?? layout.plansDir,
    isSkillEnabled: (skill: { name: string }) =>
      !(overrides.disabledSkillNames ?? []).includes(skill.name),
    getSkillManager: () => {
      if (overrides.skillManager === 'throw') {
        throw new Error('skill manager unavailable');
      }
      if (overrides.skillManager === 'null') return null;
      return {
        // Mirror SkillManager: a level argument returns that level
        // untouched, while the no-level call applies the
        // project > user > extension > bundled precedence dedupe, so a
        // shadowed user skill is absent from the invocable set.
        getCachedSkills: (level?: string) => {
          overrides.onGetCachedSkills?.();
          if (level !== undefined) {
            return cachedSkills.filter((skill) => skill.level === level);
          }
          const seen = new Set<string>();
          return ['project', 'user', 'extension', 'bundled'].flatMap((lvl) =>
            cachedSkills.filter((skill) => {
              if (skill.level !== lvl || seen.has(skill.name)) return false;
              seen.add(skill.name);
              return true;
            }),
          );
        },
      };
    },
    storage: {
      getProjectTempDir: () => layout.projectTempDir,
      getProjectDir: () => layout.projectDir,
      getWorkflowRunsDir: () => layout.workflowRunsDir,
      getUserSkillsDirs: () => [layout.userSkillsDir],
    },
  } as unknown as Config;
}

function permissionFor(requestedPath: string) {
  return getFileReadDefaultPermission(makeConfig(), requestedPath);
}

beforeAll(() => {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-file-read-perm-')),
  );
  layout = {
    base,
    workspace: path.join(base, 'workspace'),
    projectTempDir: path.join(base, 'runtime', 'projects', 'p1', 'tmp'),
    projectDir: path.join(base, 'runtime', 'projects', 'p1'),
    globalTempDir: path.join(base, 'runtime', 'tmp'),
    userSkillsDir: path.join(base, 'runtime', 'skills'),
    userExtensionsDir: path.join(base, 'runtime', 'extensions'),
    plansDir: path.join(base, 'runtime', 'plans'),
    userWorkflowsDir: path.join(base, 'home', '.qwen', 'workflows'),
    workflowRunsDir: path.join(base, 'runtime', 'workflow-runs-sentinel'),
    memoryBaseDir: path.join(base, 'runtime', 'memory-base'),
    secretsDir: path.join(base, 'secrets'),
    secretFile: path.join(base, 'secrets', 'credentials'),
  };

  for (const dir of [
    layout.workspace,
    layout.projectTempDir,
    path.join(layout.projectDir, 'subagents'),
    layout.globalTempDir,
    layout.userSkillsDir,
    layout.userExtensionsDir,
    layout.plansDir,
    layout.userWorkflowsDir,
    layout.workflowRunsDir,
    layout.memoryBaseDir,
    layout.secretsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(layout.secretFile, 'SENTINEL-SECRET', 'utf8');

  // Keep the auto-memory branch hermetic: point it at an empty temp base so no
  // candidate below can accidentally land inside a real ~/.qwen/memories.
  originalMemoryBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  process.env['QWEN_CODE_MEMORY_BASE_DIR'] = layout.memoryBaseDir;
  clearAutoMemoryRootCache();
});

afterAll(() => {
  if (originalMemoryBaseDir === undefined) {
    delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  } else {
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBaseDir;
  }
  clearAutoMemoryRootCache();
  fs.rmSync(layout.base, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(Storage, 'getGlobalTempDir').mockReturnValue(layout.globalTempDir);
  vi.spyOn(Storage, 'getUserExtensionsDir').mockReturnValue(
    layout.userExtensionsDir,
  );
  vi.spyOn(Storage, 'getUserWorkflowsDir').mockReturnValue(
    layout.userWorkflowsDir,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('managed read root alignment across search and list tools', () => {
  it('aligns grep, ripgrep, glob (explicit & pathless), and ls on allowed managed roots while gating QWEN_HOME root and cross-project dirs', async () => {
    const config = makeConfig();
    const skillDir = path.join(layout.userSkillsDir, 'demo');
    const extSkillDir = path.join(layout.userExtensionsDir, 'ext', 'skills');
    const subagentsDir = path.join(layout.projectDir, 'subagents');
    const autoMemDir = getAutoMemoryRoot(layout.workspace);
    const qwenHome = path.join(layout.base, 'qwen-home');
    for (const d of [
      skillDir,
      extSkillDir,
      subagentsDir,
      autoMemDir,
      qwenHome,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# Skill\n', 'utf8');
    fs.writeFileSync(path.join(extSkillDir, 'ref.md'), '# Ext\n', 'utf8');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenHome);

    const grep = new GrepTool(config);
    const rg = new RipGrepTool(config);
    const glob = new GlobTool(config);
    const ls = new LSTool(config);

    for (const dir of [
      layout.workspace,
      skillDir,
      extSkillDir,
      layout.projectTempDir,
      subagentsDir,
      layout.userWorkflowsDir,
      layout.workflowRunsDir,
      autoMemDir,
    ]) {
      expect(getSearchDefaultPermission(config, dir)).toBe('allow');
      expect(
        await grep
          .build({ pattern: 'Skill', path: dir })
          .getDefaultPermission(),
      ).toBe('allow');
      expect(
        await rg.build({ pattern: 'Skill', path: dir }).getDefaultPermission(),
      ).toBe('allow');
      expect(
        await glob
          .build({ pattern: '**/*.md', path: dir })
          .getDefaultPermission(),
      ).toBe('allow');
      expect(await ls.build({ path: dir }).getDefaultPermission()).toBe(
        'allow',
      );
    }

    for (const gated of [
      qwenHome,
      path.join(qwenHome, 'settings.json'),
      layout.globalTempDir,
      layout.plansDir,
      layout.secretsDir,
    ]) {
      expect(getSearchDefaultPermission(config, gated)).toBe('ask');
    }
    expect(getFileReadDefaultPermission(config, layout.globalTempDir)).toBe(
      'allow',
    );
    expect(getFileReadDefaultPermission(config, layout.plansDir)).toBe('allow');

    // Explicit-path and path-less glob over Skill and Extension roots agree and contain planted symlinks.
    if (!skipOnWindows) {
      fs.symlinkSync(
        layout.secretsDir,
        path.join(skillDir, 'escape-link'),
        'dir',
      );
    }
    for (const dir of [skillDir, extSkillDir]) {
      const absPattern = `${dir.replaceAll(path.sep, '/')}/*.md`;
      const withPath = glob.build({ path: dir, pattern: '*.md' });
      const withoutPath = glob.build({ pattern: absPattern });
      expect(await withPath.getDefaultPermission()).toBe('allow');
      expect(await withoutPath.getDefaultPermission()).toBe('allow');

      const resWithPath = await withPath.execute(new AbortController().signal);
      const resWithoutPath = await withoutPath.execute(
        new AbortController().signal,
      );
      expect(resWithPath.collectedFilePaths).toEqual(
        resWithoutPath.collectedFilePaths,
      );
      expect(resWithoutPath.collectedFilePaths?.length).toBe(1);
      expect(String(resWithoutPath.llmContent)).not.toContain('secret.txt');
    }

    expect(
      await glob
        .build({ pattern: `${qwenHome.replaceAll(path.sep, '/')}/*` })
        .getDefaultPermission(),
    ).toBe('ask');
  });

  it('enforces PermissionManager deny/ask rules on path-less managed-root globs', async () => {
    const skillDir = path.join(layout.userSkillsDir, 'blocked-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    const base = makeConfig();
    const cfg = Object.assign(Object.create(base), {
      getPermissionsAllow: () => [] as string[],
      getPermissionsAsk: () => [] as string[],
      getPermissionsDeny: () => [
        `Read(/${skillDir.replaceAll(path.sep, '/')}/**)`,
      ],
      getProjectRoot: () => layout.workspace,
      getCwd: () => layout.workspace,
    }) as Config;
    const pm = new PermissionManager(cfg);
    pm.initialize();
    cfg.getPermissionManager = () => pm;

    const pattern = `${skillDir.replaceAll(path.sep, '/')}/*.md`;
    const inv = new GlobTool(cfg).build({ pattern });
    const res = await evaluatePermissionFlow(cfg, inv, ToolNames.GLOB, {
      pattern,
    });
    expect(res.finalPermission).toBe('deny');
  });

  it.skipIf(skipOnWindows)(
    'rejects repo-derived symlinked managed roots while keeping ~/.qwen symlinked outside a home workspace',
    () => {
      const escapedTemp = path.join(layout.workspace, '.qwen-escaped-tmp');
      fs.symlinkSync(layout.secretsDir, escapedTemp, 'dir');
      const escapedCfg = makeConfig();
      escapedCfg.storage.getProjectTempDir = () => escapedTemp;
      expect(
        getSearchDefaultPermission(
          escapedCfg,
          path.join(escapedTemp, 'secret.txt'),
        ),
      ).toBe('ask');

      const fakeHome = path.join(layout.base, 'fake-home');
      const externalQwen = path.join(layout.base, 'dotfile-repo-qwen');
      const extSkills = path.join(externalQwen, 'skills');
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.mkdirSync(extSkills, { recursive: true });
      fs.symlinkSync(externalQwen, path.join(fakeHome, '.qwen'), 'dir');
      vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
        path.join(fakeHome, '.qwen'),
      );
      const homeWs = new WorkspaceContext(fakeHome);
      const homeCfg = Object.assign(Object.create(makeConfig()), {
        getWorkspaceContext: () => homeWs,
        getTargetDir: () => fakeHome,
        storage: {
          ...makeConfig().storage,
          getUserSkillsDirs: () => [path.join(fakeHome, '.qwen', 'skills')],
        },
      }) as Config;
      expect(
        getSearchDefaultPermission(
          homeCfg,
          path.join(fakeHome, '.qwen', 'skills', 'my-skill'),
        ),
      ).toBe('allow');
    },
  );

  it.skipIf(skipOnWindows)(
    'gates a pathless glob reaching a repo-derived symlink that escapes the workspace',
    async () => {
      const linkRoot = path.join(layout.workspace, 'linked-skills');
      fs.symlinkSync(layout.secretsDir, linkRoot, 'dir');
      const cfg = Object.assign(Object.create(makeConfig()), {
        storage: {
          ...makeConfig().storage,
          getUserSkillsDirs: () => [linkRoot],
        },
      }) as Config;
      expect(getSearchDefaultPermission(cfg, linkRoot)).toBe('ask');

      const glob = new GlobTool(cfg);
      for (const pattern of [
        `${linkRoot.replaceAll(path.sep, '/')}/*`,
        'linked-skills/*',
      ]) {
        expect(await glob.build({ pattern }).getDefaultPermission()).toBe(
          'ask',
        );
      }
    },
  );

  it('enforces path-scoped rules on a pathless glob across every workspace directory', async () => {
    const secondary = path.join(layout.base, 'secondary-ws');
    fs.mkdirSync(path.join(secondary, 'private'), { recursive: true });
    const cfg = Object.assign(Object.create(makeConfig()), {
      getWorkspaceContext: () =>
        new WorkspaceContext(layout.workspace, [secondary]),
      getPermissionsAllow: () => [] as string[],
      getPermissionsAsk: () => [] as string[],
      getPermissionsDeny: () => [
        `Read(/${secondary.replaceAll(path.sep, '/')}/private/**)`,
      ],
      getProjectRoot: () => layout.workspace,
      getCwd: () => layout.workspace,
    }) as Config;
    const pm = new PermissionManager(cfg);
    pm.initialize();
    cfg.getPermissionManager = () => pm;

    const pattern = 'private/**';
    const inv = new GlobTool(cfg).build({ pattern });
    const res = await evaluatePermissionFlow(cfg, inv, ToolNames.GLOB, {
      pattern,
    });
    expect(res.finalPermission).toBe('deny');
  });
});

describe('getFileReadDefaultPermission', () => {
  describe('baseline containment', () => {
    it('allows a real file inside the workspace', () => {
      const file = path.join(layout.workspace, 'src.ts');
      fs.writeFileSync(file, 'x', 'utf8');
      expect(permissionFor(file)).toBe('allow');
    });

    it('allows a real file inside an allow-listed root', () => {
      const file = path.join(layout.projectTempDir, 'scratch.txt');
      fs.writeFileSync(file, 'x', 'utf8');
      expect(permissionFor(file)).toBe('allow');
    });

    it('allows project memory through the bound owner after a worktree move', () => {
      vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', undefined);
      const config = makeConfig();
      const owner = {
        cwd: path.join(layout.base, 'launch'),
        memoryBaseDir: path.join(layout.base, 'launch-memory'),
      };
      config.getProjectMemoryOwner = () => owner;
      const owned = path.join(
        getAutoMemoryRoot(layout.workspace, owner),
        'topic.md',
      );
      const unrelated = path.join(
        getAutoMemoryRoot(layout.workspace),
        'topic.md',
      );

      expect(getFileReadDefaultPermission(config, owned)).toBe('allow');
      expect(getFileReadDefaultPermission(config, unrelated)).toBe('ask');
    });

    it('allows a not-yet-created file under a real allow-listed root', () => {
      // The nearest-existing walk must not downgrade a legitimate root just
      // because the leaf is absent — write/edit pre-reads hit this constantly.
      expect(
        permissionFor(path.join(layout.projectTempDir, 'absent.txt')),
      ).toBe('allow');
    });

    // Every workflow result and completion notification names a path under
    // the run dir — the resume journal above all — so reading one back must
    // not stall on a confirmation prompt the model cannot answer.
    it('allows a workflow run journal', () => {
      const journal = path.join(
        layout.workflowRunsDir,
        'wf_1234abcd',
        'journal.jsonl',
      );
      fs.mkdirSync(path.dirname(journal), { recursive: true });
      fs.writeFileSync(journal, '{}\n', 'utf8');
      expect(permissionFor(journal)).toBe('allow');
    });

    it('allows a persisted inline workflow script', () => {
      const script = path.join(
        layout.workflowRunsDir,
        'generated',
        'inline',
        'wf_1234abcd.js',
      );
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, 'return 1;', 'utf8');
      expect(permissionFor(script)).toBe('allow');
    });

    it('allows a user-scope saved workflow script', () => {
      const script = path.join(layout.userWorkflowsDir, 'triage.js');
      fs.writeFileSync(script, 'return 1;', 'utf8');
      expect(permissionFor(script)).toBe('allow');
    });

    it('asks for a plain file outside every root', () => {
      expect(permissionFor(layout.secretFile)).toBe('ask');
    });

    it('asks for a missing file outside every root', () => {
      expect(permissionFor(path.join(layout.secretsDir, 'absent'))).toBe('ask');
    });
  });

  // The regression this suite exists for. A lexical `path.resolve` classifies
  // a symlink by where it SITS, and every root below is agent-writable — so
  // the old check handed out a silent `allow` for any file on the host, with
  // no confirmation prompt at all.
  describe.skipIf(skipOnWindows)(
    'symlinks planted inside an allow-listed root',
    () => {
      const roots: Array<[string, () => string]> = [
        ['project-temp-dir', () => layout.projectTempDir],
        ['subagents-dir', () => path.join(layout.projectDir, 'subagents')],
        ['global-temp-dir', () => layout.globalTempDir],
        ['user-skills-dir', () => layout.userSkillsDir],
        ['user-extensions-dir', () => layout.userExtensionsDir],
        ['plans-dir', () => layout.plansDir],
        ['user-workflows-dir', () => layout.userWorkflowsDir],
        ['workflow-runs-dir', () => layout.workflowRunsDir],
      ];

      it.each(roots)('asks for a file symlink under the %s', (name, root) => {
        const link = path.join(root(), `escape-${name}`);
        fs.symlinkSync(layout.secretFile, link);
        expect(permissionFor(link)).toBe('ask');
      });

      it('asks when a directory symlink is traversed', () => {
        const link = path.join(layout.globalTempDir, 'dirlink');
        fs.symlinkSync(layout.secretsDir, link, 'dir');
        expect(permissionFor(path.join(link, 'credentials'))).toBe('ask');
      });

      it('asks for a dangling symlink whose target is outside', () => {
        // fs.existsSync() follows links and reports a dangling one as missing,
        // so a naive nearest-existing walk would stop at the root and allow it.
        const link = path.join(layout.plansDir, 'dangling');
        fs.symlinkSync(path.join(layout.secretsDir, 'not-yet-created'), link);
        expect(permissionFor(link)).toBe('ask');
      });

      it('asks for a not-yet-created file behind an escaping dir symlink', () => {
        const realNested = path.join(layout.base, 'real-nested');
        fs.mkdirSync(realNested, { recursive: true });
        const link = path.join(layout.globalTempDir, 'nested');
        fs.symlinkSync(realNested, link, 'dir');
        expect(permissionFor(path.join(link, 'new.txt'))).toBe('ask');
      });
    },
  );

  describe.skipIf(skipOnWindows)(
    'symlinked roots still match, because both sides are canonicalized',
    () => {
      it('allows a file reached through a symlinked allow-listed root', () => {
        const realRoot = path.join(layout.base, 'real-plans');
        fs.mkdirSync(realRoot, { recursive: true });
        const file = path.join(realRoot, 'plan.md');
        fs.writeFileSync(file, 'x', 'utf8');

        const linkedPlans = path.join(layout.base, 'linked-plans');
        fs.symlinkSync(realRoot, linkedPlans, 'dir');
        const config = makeConfig({ plansDir: linkedPlans });

        // Requested by real path while the configured root is the symlink.
        expect(getFileReadDefaultPermission(config, file)).toBe('allow');
        // ...and by the symlink while the file resolves to the real path.
        expect(
          getFileReadDefaultPermission(
            config,
            path.join(linkedPlans, 'plan.md'),
          ),
        ).toBe('allow');
      });
    },
  );
  describe('symlinked user skills', () => {
    // Only the cases that actually create a symlink skip Windows; the
    // fixture-only manifest cases run everywhere, since Windows is the
    // weaker no-follow path and needs the coverage most.
    const itSymlink = it.skipIf(skipOnWindows);
    function makeSymlinkedSkill(name: string) {
      const realSkill = path.join(layout.base, 'dotfiles', name);
      fs.mkdirSync(path.join(realSkill, 'references'), { recursive: true });
      fs.writeFileSync(
        path.join(realSkill, 'SKILL.md'),
        `---\nname: ${name}\ndescription: demo\n---\nRead references/guide.md\n`,
        'utf8',
      );
      const guide = path.join(realSkill, 'references', 'guide.md');
      fs.writeFileSync(guide, 'hello\n', 'utf8');
      const link = path.join(layout.userSkillsDir, name);
      fs.symlinkSync(realSkill, link, 'dir');
      return { realSkill, guide, link };
    }

    itSymlink(
      'allows companion files of a discovery-validated symlinked skill',
      () => {
        const { guide, link } = makeSymlinkedSkill('demo-skill');
        const config = makeConfig({ validatedSkillRoots: [link] });
        expect(
          getFileReadDefaultPermission(
            config,
            path.join(link, 'references', 'guide.md'),
          ),
        ).toBe('allow');
        expect(getFileReadDefaultPermission(config, guide)).toBe('allow');
      },
    );

    itSymlink('asks for a symlinked skill discovery never validated', () => {
      const { link } = makeSymlinkedSkill('unvalidated-skill');
      expect(permissionFor(path.join(link, 'references', 'guide.md'))).toBe(
        'ask',
      );
    });

    itSymlink('asks for a planted link to a directory with no SKILL.md', () => {
      const link = path.join(layout.userSkillsDir, 'evil');
      fs.symlinkSync(layout.secretsDir, link, 'dir');
      const config = makeConfig({ validatedSkillRoots: [link] });
      expect(
        getFileReadDefaultPermission(config, path.join(link, 'credentials')),
      ).toBe('ask');
    });

    it('asks when the manifest has no valid frontmatter', () => {
      const notASkill = path.join(layout.base, 'dotfiles', 'not-a-skill');
      fs.mkdirSync(notASkill, { recursive: true });
      fs.writeFileSync(
        path.join(notASkill, 'SKILL.md'),
        'plain template, no frontmatter\n',
        'utf8',
      );
      fs.writeFileSync(path.join(notASkill, '.env'), 'x', 'utf8');
      const config = makeConfig({ validatedSkillRoots: [notASkill] });
      expect(
        getFileReadDefaultPermission(config, path.join(notASkill, '.env')),
      ).toBe('ask');
    });

    it('asks when the manifest names a different skill than the cache', () => {
      // A link retargeted to another valid skill must not inherit the
      // cached skill's trust: the parsed name has to match the cache entry.
      const other = path.join(layout.base, 'dotfiles', 'other-skill');
      fs.mkdirSync(path.join(other, 'references'), { recursive: true });
      fs.writeFileSync(
        path.join(other, 'SKILL.md'),
        '---\nname: other-skill\ndescription: demo\n---\nbody\n',
        'utf8',
      );
      const guide = path.join(other, 'references', 'guide.md');
      fs.writeFileSync(guide, 'hello\n', 'utf8');
      const config = makeConfig({
        cachedSkills: [
          {
            level: 'user',
            name: 'demo-skill',
            skillRoot: other,
            filePath: path.join(other, 'SKILL.md'),
          },
        ],
      });
      expect(getFileReadDefaultPermission(config, guide)).toBe('ask');
    });

    itSymlink(
      'does not read manifests for a candidate outside every skill root',
      () => {
        const { link } = makeSymlinkedSkill('unread-manifest-skill');
        const config = makeConfig({ validatedSkillRoots: [link] });
        const openSpy = vi.spyOn(fs, 'openSync');
        expect(getFileReadDefaultPermission(config, layout.secretFile)).toBe(
          'ask',
        );
        const manifestReads = openSpy.mock.calls.filter(([file]) =>
          String(file).endsWith('SKILL.md'),
        );
        expect(manifestReads).toEqual([]);
      },
    );

    itSymlink('asks when the manifest is a symlink', () => {
      const { realSkill, link } = makeSymlinkedSkill('linked-manifest');
      const manifest = path.join(realSkill, 'SKILL.md');
      const elsewhere = path.join(layout.base, 'elsewhere-SKILL.md');
      fs.renameSync(manifest, elsewhere);
      fs.symlinkSync(elsewhere, manifest);
      const config = makeConfig({ validatedSkillRoots: [link] });
      expect(
        getFileReadDefaultPermission(
          config,
          path.join(link, 'references', 'guide.md'),
        ),
      ).toBe('ask');
    });

    itSymlink('asks when the manifest exceeds the size bound', () => {
      const { realSkill, link } = makeSymlinkedSkill('oversized-manifest');
      // Valid frontmatter, padded past the 4 MiB ceiling the curator
      // applies to a managed SKILL.md: the re-check must refuse it
      // instead of reading and parsing an unbounded manifest.
      fs.appendFileSync(
        path.join(realSkill, 'SKILL.md'),
        'x'.repeat(4 * 1024 * 1024),
      );
      const config = makeConfig({ validatedSkillRoots: [link] });
      expect(
        getFileReadDefaultPermission(
          config,
          path.join(link, 'references', 'guide.md'),
        ),
      ).toBe('ask');
    });

    it('asks when SKILL.md is a directory', () => {
      const weird = path.join(layout.base, 'dotfiles', 'dir-manifest');
      fs.mkdirSync(path.join(weird, 'SKILL.md'), { recursive: true });
      fs.writeFileSync(path.join(weird, 'guide.md'), 'x', 'utf8');
      const config = makeConfig({ validatedSkillRoots: [weird] });
      expect(
        getFileReadDefaultPermission(config, path.join(weird, 'guide.md')),
      ).toBe('ask');
    });

    itSymlink('asks for a disabled validated skill', () => {
      const { guide, link } = makeSymlinkedSkill('disabled-skill');
      const config = makeConfig({
        validatedSkillRoots: [link],
        disabledSkillNames: ['disabled-skill'],
      });
      expect(getFileReadDefaultPermission(config, guide)).toBe('ask');
    });

    itSymlink('asks when a project skill shadows the user skill', () => {
      const { guide, link } = makeSymlinkedSkill('shadowed-skill');
      const config = makeConfig({
        cachedSkills: [
          {
            level: 'project',
            name: 'shadowed-skill',
            skillRoot: path.join(layout.workspace, '.qwen', 'skills', 'x'),
            filePath: path.join(
              layout.workspace,
              '.qwen',
              'skills',
              'x',
              'SKILL.md',
            ),
          },
          {
            level: 'user',
            name: 'shadowed-skill',
            skillRoot: link,
            filePath: path.join(link, 'SKILL.md'),
          },
        ],
      });
      expect(getFileReadDefaultPermission(config, guide)).toBe('ask');
    });

    itSymlink(
      'allows when skillRoot is omitted and only filePath is cached',
      () => {
        const { guide, link } = makeSymlinkedSkill('rootless-skill');
        const config = makeConfig({
          cachedSkills: [
            {
              level: 'user',
              name: 'rootless-skill',
              filePath: path.join(link, 'SKILL.md'),
            },
          ],
        });
        expect(getFileReadDefaultPermission(config, guide)).toBe('allow');
      },
    );

    itSymlink('asks when the skill manager throws or is absent', () => {
      const { guide } = makeSymlinkedSkill('managerless-skill');
      for (const skillManager of ['throw', 'null'] as const) {
        const config = makeConfig({ skillManager });
        expect(getFileReadDefaultPermission(config, guide)).toBe('ask');
      }
    });

    itSymlink('does not consult the skill cache for in-workspace reads', () => {
      const { link } = makeSymlinkedSkill('lazy-skill');
      let calls = 0;
      const config = makeConfig({
        validatedSkillRoots: [link],
        onGetCachedSkills: () => {
          calls += 1;
        },
      });
      const file = path.join(layout.workspace, 'lazy-check.ts');
      fs.writeFileSync(file, 'x', 'utf8');
      expect(getFileReadDefaultPermission(config, file)).toBe('allow');
      expect(calls).toBe(0);
    });

    itSymlink(
      'allows through a real SkillManager discovery cache',
      async () => {
        const { guide, link } = makeSymlinkedSkill('real-manager-skill');
        vi.stubEnv('HOME', path.join(layout.base, 'home'));
        vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
          path.join(layout.base, 'home', '.qwen'),
        );
        const config = makeConfig({
          cachedSkills: [],
        }) as unknown as Record<string, unknown>;
        Object.assign(config, {
          getBareMode: () => false,
          isSafeMode: () => false,
          getDisabledSkillLevels: () =>
            new Set(['project', 'extension', 'bundled']),
          getProjectRoot: () => layout.workspace,
          getActiveExtensions: () => [],
          getCustomSkillDirs: () => [layout.userSkillsDir],
          isSkillEnabled: () => true,
        });
        const manager = new SkillManager(config as unknown as Config);
        config['getSkillManager'] = () => manager;
        await manager.refreshCache();
        expect(
          manager
            .getCachedSkills('user')
            ?.some((skill) => skill.name === 'real-manager-skill'),
        ).toBe(true);
        expect(
          getFileReadDefaultPermission(
            config as unknown as Config,
            path.join(link, 'references', 'guide.md'),
          ),
        ).toBe('allow');
        expect(
          getFileReadDefaultPermission(config as unknown as Config, guide),
        ).toBe('allow');
      },
    );

    itSymlink('asks when a nested symlink escapes the validated skill', () => {
      const { realSkill, link } = makeSymlinkedSkill('nested-escape');
      fs.symlinkSync(
        layout.secretFile,
        path.join(realSkill, 'references', 'escape'),
      );
      const config = makeConfig({ validatedSkillRoots: [link] });
      expect(
        getFileReadDefaultPermission(
          config,
          path.join(link, 'references', 'escape'),
        ),
      ).toBe('ask');
    });

    itSymlink(
      'searches a validated skill canonical root on a pathless glob',
      async () => {
        // Permission alone is not enough: resolveAuthorizedGlobSearchDir
        // must also pick the canonical skill root as the search dir, or
        // the pathless glob is allowed but searches the workspace and
        // returns nothing. Target the canonical dir, not the link.
        const { realSkill, guide, link } = makeSymlinkedSkill('globbed-skill');
        const config = makeConfig({ validatedSkillRoots: [link] });
        const pattern = `${realSkill.replaceAll(path.sep, '/')}/references/*.md`;
        // The search-dir resolution itself is the discriminating pin:
        // without the validated-root arm this returns undefined and the
        // glob falls back to searching the workspace.
        expect(
          resolveAuthorizedGlobSearchDir(
            config,
            path.join(realSkill, 'references'),
          ),
        ).toBe(path.join(realSkill, 'references'));
        expect(
          resolveAuthorizedGlobSearchDir(config, layout.secretsDir),
        ).toBeUndefined();
        const inv = new GlobTool(config).build({ pattern });
        expect(await inv.getDefaultPermission()).toBe('allow');
        const res = await inv.execute(new AbortController().signal);
        expect(res.collectedFilePaths).toContain(guide);
      },
    );
  });
});
